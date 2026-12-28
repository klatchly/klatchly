import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import sharp from 'sharp';
import { encode } from 'uqr';
import { passkeyLabel } from './auth.js';
import { config } from './config.js';
import { clientIp, COOKIE, netKey, sessions, store, type Env } from './context.js';
import { messages } from './i18n.js';
import { log } from './log.js';
import { pushAll } from './push.js';
import { RateLimiter } from './ratelimit.js';
import { liveSession, sessionExpiry, sha256 } from './sessions.js';
import { stepUpState } from './stepup.js';
import type { State } from './store.js';

// Pairing a mobile app (the native Klatchly app, 2026-12): Settings → Sign-in shows a QR code (after a step-up), the
// app scans it and trades the one-time code in it for a session of its own. That session is like any other: the
// cookie routes, /api/ws and push take it as they are (the app sends the cookie and an Origin header of this site);
// it is listed among the connected devices and signed out the same way. It gets no step-up window from its sign-in nor
// from the browser's step-up routes (auth.ts stepUpLeft, oidcStepUp): only through the app's own flow, a passkey
// confirmed in a browser sheet and redeemed by the app (appstepup.ts).
// The other devices are alerted when one is paired (a push, as for a new passkey): a code seen by someone else (a
// screen share, a photo) shows.
//
// The code: 256 random bits (base64url), kept hashed, valid PAIR_CODE_TTL_MS, used once; one per session (a new one,
// or Cancel, voids the one before), void once that session is gone. The exchange (POST /api/pair) is before the
// session check, behind the origin check like every change, and limited per address. Nothing of the code is ever
// logged; the QR picture is drawn here (uqr, sharp) and sent with no-store; the page never shows the code as text.

export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
/** Codes waiting at most, all sessions together (one per session). */
const MAX_PAIR_CODES = 5;
const PAIR_CODE = /^[A-Za-z0-9_-]{43}$/;
/** The address the app opens (a scheme of its own): this server's origin and the code. */
export const PAIR_SCHEME = 'klatchly://pair';

/** The codes still waiting (in a mutate): the expired ones and those of a session that is gone dropped. */
function livePairCodes(state: State, now: number): NonNullable<State['pairCodes']> {
  const live = new Set(state.sessions.filter((s) => liveSession(s, now)).map((s) => s.hash));
  state.pairCodes = (state.pairCodes ?? []).filter((p) => p.expiresAt > now && live.has(p.session));
  return state.pairCodes;
}

/** A new code for this session (in a mutate): its code before is void. Returns the raw code. */
export function addPairCode(state: State, session: string, now = Date.now()): string {
  const codes = livePairCodes(state, now).filter((p) => p.session !== session);
  const code = randomBytes(32).toString('base64url');
  codes.push({ hash: sha256(code), expiresAt: now + PAIR_CODE_TTL_MS, session });
  state.pairCodes = codes.slice(-MAX_PAIR_CODES);
  return code;
}

/** This session's code void (Cancel, in a mutate). */
export function dropPairCode(state: State, session: string): void {
  state.pairCodes = (state.pairCodes ?? []).filter((p) => p.session !== session);
}

/** Takes a waiting code (in a mutate: it is gone after this): whether it was one. Constant-time compare. */
export function takePairCode(state: State, code: string, now = Date.now()): boolean {
  const codes = livePairCodes(state, now);
  const h = Buffer.from(sha256(code), 'hex');
  let at = -1;
  codes.forEach((p, i) => {
    if (timingSafeEqual(h, Buffer.from(p.hash, 'hex'))) at = i;
  });
  if (at < 0) return false;
  codes.splice(at, 1);
  return true;
}

/** The other devices told a mobile app was paired (a push, as for a new passkey). */
function alertPaired(device: string, except: string): void {
  void pushAll((sub) => {
    if (sub.sessionHash === except) return null;
    const t = messages(sub.lang).push;
    return { title: t.devicePairedTitle, body: t.devicePairedBody(device), tag: 'device-paired', url: '/settings/general' };
  })
    .then((r) => log('auth', 'device paired: devices alerted', { sent: r.sent, failed: r.failed }))
    .catch(() => {});
}

/** How the device shows among the connected devices: its name (sanitized) and that it is the app. */
export function pairedDevice(name: unknown, platform: unknown): string {
  const os = platform === 'ios' ? 'iOS' : platform === 'android' ? 'Android' : null;
  return [passkeyLabel(name) ?? 'Klatchly', `app${os ? ` · ${os}` : ''}`].join(' · ');
}

/** The QR code of an address as a PNG (base64), black on white, a quiet zone of 4 modules. */
async function qrPng(data: string): Promise<string> {
  const qr = encode(data, { ecc: 'M', border: 4 });
  const scale = Math.max(2, Math.floor(360 / qr.size));
  const px = qr.size * scale;
  const buf = Buffer.alloc(px * px, 255);
  for (let y = 0; y < qr.size; y++) {
    const row = qr.data[y]!;
    for (let x = 0; x < qr.size; x++) {
      if (!row[x]) continue;
      for (let dy = 0; dy < scale; dy++) buf.fill(0, (y * scale + dy) * px + x * scale, (y * scale + dy) * px + (x + 1) * scale);
    }
  }
  const png = await sharp(buf, { raw: { width: px, height: px, channels: 1 } }).png({ compressionLevel: 9, palette: true, colours: 2 }).toBuffer();
  return png.toString('base64');
}

const small = bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });
// Exchanges, per address: a few tries (a code is 256 bits: this only keeps the log and the state file quiet).
const pairLimiter = new RateLimiter(10 * 60 * 1000, 10, 200);
// New codes, per session: a few a minute.
const codeLimiter = new RateLimiter(60 * 1000, 5, 1000);

async function jsonOf(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const b = (await c.req.json()) as unknown;
    return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Settings → Sign-in (session required, mounted after the session check): a new code and its QR, after a step-up. */
export const pairSettingsRoutes = new Hono<Env>();

pairSettingsRoutes.post('/auth/pair', async (c) => {
  if (stepUpState(c).leftMs <= 0) return c.json({ error: 'step_up' }, 403);
  const me = c.get('session')!;
  if (!codeLimiter.allow(me)) return c.json({ error: 'rate_limited' }, 429);
  const code = store.mutate((st) => addPairCode(st, me));
  const origin = config().origin;
  const link = `${PAIR_SCHEME}?server=${encodeURIComponent(origin)}&code=${code}`;
  log('auth', 'pairing code created', { session: me.slice(0, 12), ip: clientIp(c) });
  c.header('Cache-Control', 'no-store');
  return c.json({ qr: await qrPng(link), link, expiresAt: Date.now() + PAIR_CODE_TTL_MS });
});

// Cancel (or the page closed): this session's code void at once.
pairSettingsRoutes.delete('/auth/pair', (c) => {
  store.mutate((st) => dropPairCode(st, c.get('session')!));
  return c.json({ ok: true });
});

/** The app's exchange (no session: mounted before the session check, after the origin check). */
export const pairRoutes = new Hono<Env>();

pairRoutes.post('/pair', small, async (c) => {
  c.header('Cache-Control', 'no-store');
  if (!pairLimiter.allow(netKey(clientIp(c)))) return c.json({ error: 'rate_limited' }, 429);
  const b = await jsonOf(c);
  if (!b || Object.keys(b).some((k) => !['code', 'name', 'platform'].includes(k)) || typeof b.code !== 'string' || !PAIR_CODE.test(b.code)) {
    return c.json({ error: 'invalid' }, 400);
  }
  if (b.name !== undefined && typeof b.name !== 'string') return c.json({ error: 'invalid' }, 400);
  if (b.platform !== undefined && b.platform !== 'ios' && b.platform !== 'android') return c.json({ error: 'invalid' }, 400);
  const code = b.code;
  const now = Date.now();
  const opened = store.mutate((st) => {
    if (!takePairCode(st, code, now)) return null;
    const id = sessions.create(st, now, pairedDevice(b.name, b.platform), 'pairing');
    // No step-up window from the pairing: only a passkey confirmed in a browser sheet opens one (appstepup.ts).
    const s = st.sessions.find((x) => x.hash === sha256(id));
    if (s) delete s.authAt;
    return s ? { id, expiresAt: sessionExpiry(s), device: s.device ?? 'Klatchly · app' } : null;
  });
  if (!opened) {
    log('auth', 'pairing refused', { ip: clientIp(c) });
    return c.json({ error: 'invalid' }, 400);
  }
  log('auth', 'device paired', { session: sha256(opened.id).slice(0, 12), ip: clientIp(c) });
  alertPaired(opened.device, sha256(opened.id));
  // What the app sends from now on: this cookie (its name as browsers get it) and an Origin header of this site.
  return c.json({ session: opened.id, expiresAt: opened.expiresAt, origin: config().origin, cookie: COOKIE.prefix === 'host' ? '__Host-sid' : 'sid' });
});
