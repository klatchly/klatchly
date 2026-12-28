import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { stepUpLeft, stepUpMethods } from './auth.js';
import { config } from './config.js';
import { clientIp, netKey, store, type Env } from './context.js';
import { messages } from './i18n.js';
import { log } from './log.js';
import { pushAll } from './push.js';
import { RateLimiter } from './ratelimit.js';
import { liveSession, sha256 } from './sessions.js';
import type { StoredSession } from './store.js';
import { assertionOptions, checkPasskey, rpIDFor } from './webauthn.js';

// A paired mobile app's step-up (2026-12): the app cannot run a passkey ceremony itself (an app signed without
// Associated Domains for this server's domain), so it opens a page of this server in a browser sheet (ASWebAuthenticationSession, ephemeral: no
// cookie of the owner's Safari), where the owner confirms with a passkey; the app then redeems the confirmation for a
// step-up window of its own session (auth.ts STEP_UP_MS, `appStepUpAt`). The only way a paired session gets one
// (auth.ts stepUpLeft ignores its `authAt`).
//
// 1. The app, with its session: POST /api/auth/app-step-up { challenge } (base64url SHA-256 of a verifier of its
//    own, PKCE S256). A ticket: 256 random bits, kept hashed in memory, bound to that session and that challenge,
//    APP_STEP_UP_TTL_MS to be confirmed, one per session (a new one voids the one before). The answer: the page's
//    address, the ticket in its fragment (never sent to the server by the GET, never in an access log).
// 2. The page (/step-up/app, the public boot entry: client/src/Auth.tsx AppStepUp), no session: POST
//    /api/app-step-up/options { ticket } (assertion options bound to the ticket, and what to show: the app's device
//    name, how long ago and from which address it asked, a warning when that is not the page's network),
//    then POST /api/app-step-up/confirm { ticket, response } (the assertion, verified like any: webauthn.ts
//    checkPasskey, user verification required). Confirmed, the ticket waits APP_STEP_UP_REDEEM_MS for the app; the
//    page goes to the fixed address klatchly://step-up?ok=1 (never one from a parameter).
// 3. The app, with the same session: POST /api/auth/app-step-up/redeem { verifier }: its ticket, confirmed, and the
//    verifier whose hash is the ticket's challenge (constant time). The ticket is gone; the session may make
//    sensitive changes for STEP_UP_MS; the other devices are alerted (a push, as for a pairing).
//
// What a leaked page address gives: nothing without the owner's passkey; and a confirmation made on it opens nothing
// without the session and the verifier, which never leave the app (the callback address carries no secret).
// Nothing of the ticket, verifier, session id or assertion is ever logged (the session's hash prefix, as elsewhere).

/**
 * How long a ticket waits for the owner's passkey: short, the app opens the sheet at once (a ticket made with a stolen
 * session and sent to the owner to tap has little time to land).
 */
export const APP_STEP_UP_TTL_MS = 90 * 1000;
/** How long a confirmed ticket waits for the app to redeem it. */
export const APP_STEP_UP_REDEEM_MS = 60 * 1000;
/** The page the app opens (served by the public boot entry, signed in or not). */
export const APP_STEP_UP_PAGE = '/step-up/app';
/** Where the page sends the sheet back, always this fixed address (the app's scheme), with ok=1 or error=<code>. */
export const APP_STEP_UP_CALLBACK = 'klatchly://step-up';
/** Wrong assertions a ticket survives (the page lets the owner try again after a cancelled Face ID). */
const MAX_FAILS = 3;
/** Assertion options a ticket gives at most (each a new challenge). */
const MAX_ASKS = 6;
/** Tickets waiting at most, all sessions together (one per session). */
const MAX_TICKETS = 20;

const TICKET = /^[A-Za-z0-9_-]{43}$/;
/** PKCE (RFC 7636): base64url(SHA-256(verifier)), and the verifier's grammar. */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

interface Ticket {
  /** The hash of the session that asked (a paired app's). */
  session: string;
  /** When, and from which address, it asked: shown on the page (the owner sees a request that is not theirs). */
  createdAt: number;
  ip: string;
  /** That address's network key (context.ts netKey: IPv6 per /64), compared with the page's. */
  net: string;
  /** base64url(SHA-256(verifier)). */
  challenge: string;
  expires: number;
  confirmed: boolean;
  asks: number;
  fails: number;
}

/** Waiting tickets, by the SHA-256 (hex) of the ticket. In memory: a restart voids them (the app starts over). */
const tickets = new Map<string, Ticket>();

function prune(now: number): void {
  for (const [k, t] of tickets) if (t.expires <= now) tickets.delete(k);
}

/** A new ticket for this session (its ticket before is void). Returns the raw ticket. */
export function newTicket(session: string, challenge: string, now = Date.now(), ip = '?'): string {
  prune(now);
  for (const [k, t] of tickets) if (t.session === session) tickets.delete(k);
  while (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value!);
  const raw = randomBytes(32).toString('base64url');
  tickets.set(sha256(raw), { session, challenge, createdAt: now, ip, net: netKey(ip), expires: now + APP_STEP_UP_TTL_MS, confirmed: false, asks: 0, fails: 0 });
  return raw;
}

/** Forgets every ticket (tests). */
export const clearTickets = (): void => tickets.clear();

/** The session a ticket is bound to, when still a live paired app. */
function appSession(session: string, now: number): StoredSession | null {
  const s = store.read().sessions.find((x) => x.hash === session);
  return s && s.method === 'pairing' && liveSession(s, now) ? s : null;
}

/** A ticket the page may still confirm: well-formed, known, not expired nor confirmed, its session a live app. */
function waitingTicket(raw: unknown, now: number): { hash: string; t: Ticket; device: string } | null {
  if (typeof raw !== 'string' || !TICKET.test(raw)) return null;
  prune(now);
  const hash = sha256(raw);
  const t = tickets.get(hash);
  if (!t || t.confirmed) return null;
  const s = appSession(t.session, now);
  if (!s) {
    tickets.delete(hash);
    return null;
  }
  return { hash, t, device: s.device ?? 'Klatchly · app' };
}

const s256 = (verifier: string) => createHash('sha256').update(verifier, 'ascii').digest('base64url');

function sameChallenge(verifier: string, challenge: string): boolean {
  const a = Buffer.from(s256(verifier));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The other devices told the app may now make sensitive changes, and from which address (a push, as for a pairing). */
function alertAppStepUp(device: string, ip: string, except: string): void {
  void pushAll((sub) => {
    if (sub.sessionHash === except) return null;
    const t = messages(sub.lang).push;
    return { title: t.appStepUpTitle, body: t.appStepUpBody(device, ip), tag: 'app-step-up', url: '/settings/general' };
  })
    .then((r) => log('auth', 'app step-up: devices alerted', { sent: r.sent, failed: r.failed }))
    .catch(() => {});
}

async function jsonOf(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const b = (await c.req.json()) as unknown;
    return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
const only = (b: Record<string, unknown>, keys: string[]) => Object.keys(b).every((k) => keys.includes(k));

const small = bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });
// An assertion: a signature, the authenticator's data and the client data (as /auth/stepup/passkey).
const assertion = bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: 'too_large' }, 413) });
// New tickets and redemptions, per session: a few, as the browser's step-up.
const appLimiter = new RateLimiter(10 * 60 * 1000, 10, 10_000);
// The page's calls with a ticket that is not a waiting one (malformed, unknown, expired, used), per address (IPv6: per
// /64) and in all. A waiting ticket (256 bits: no one finds one by trying) is looked up first and limited by its own
// counters (MAX_ASKS, MAX_FAILS): strangers filling these buckets with junk cannot keep the owner's page from working.
const pageLimiter = new RateLimiter(5 * 60 * 1000, 30, 600);
/** A page's call on no waiting ticket: 429 when the address (or everyone) is over its share, else 400 invalid. */
const notWaiting = (c: Context) => (pageLimiter.allow(netKey(clientIp(c))) ? invalid(c) : limited(c));

const invalid = (c: Context) => c.json({ error: 'invalid' }, 400);
const limited = (c: Context) => c.json({ error: 'rate_limited' }, 429);

/** The app's two calls (session required: mounted after the session check). */
export const appStepUpSessionRoutes = new Hono<Env>();

appStepUpSessionRoutes.post('/auth/app-step-up', small, async (c) => {
  c.header('Cache-Control', 'no-store');
  const me = c.get('session')!;
  const now = Date.now();
  // A paired app only: a browser confirms on its own page (/auth/stepup/passkey), without a ticket that could travel.
  if (!appSession(me, now)) return c.json({ error: 'not_app' }, 400);
  if (!appLimiter.allow(`t:${me}`)) return limited(c);
  const b = await jsonOf(c);
  if (!b || !only(b, ['challenge']) || typeof b.challenge !== 'string' || !CHALLENGE.test(b.challenge)) return invalid(c);
  if (!stepUpMethods(store.read()).includes('passkey')) return c.json({ error: 'no_passkey' }, 400);
  const ticket = newTicket(me, b.challenge, now, clientIp(c));
  log('auth', 'app step-up asked', { session: me.slice(0, 12), ip: clientIp(c) });
  return c.json({ url: `${config().origin}${APP_STEP_UP_PAGE}#ticket=${ticket}`, expiresAt: now + APP_STEP_UP_TTL_MS });
});

appStepUpSessionRoutes.post('/auth/app-step-up/redeem', small, async (c) => {
  c.header('Cache-Control', 'no-store');
  const me = c.get('session')!;
  const now = Date.now();
  const s = appSession(me, now);
  if (!s) return c.json({ error: 'not_app' }, 400);
  if (!appLimiter.allow(`r:${me}`)) return limited(c);
  const b = await jsonOf(c);
  if (!b || !only(b, ['verifier']) || typeof b.verifier !== 'string' || !VERIFIER.test(b.verifier)) return invalid(c);
  prune(now);
  const found = [...tickets].find(([, t]) => t.session === me);
  if (!found) return invalid(c);
  const [hash, t] = found;
  // A wrong verifier voids the ticket (no second guess); a right one before the passkey leaves it waiting.
  if (!sameChallenge(b.verifier, t.challenge)) {
    tickets.delete(hash);
    log('auth', 'app step-up refused (verifier)', { session: me.slice(0, 12), ip: clientIp(c) });
    return invalid(c);
  }
  if (!t.confirmed) return c.json({ error: 'pending' }, 400);
  tickets.delete(hash);
  const ok = store.mutate((st) => {
    const cur = st.sessions.find((x) => x.hash === me && x.method === 'pairing');
    if (cur) cur.appStepUpAt = now;
    return !!cur;
  });
  if (!ok) return invalid(c);
  log('auth', 'app step-up ok', { session: me.slice(0, 12), ip: clientIp(c) });
  alertAppStepUp(s.device ?? 'Klatchly · app', clientIp(c), me);
  return c.json({ ok: true, leftMs: stepUpLeft(store.read(), me) });
});

/** The page's two calls (no session: mounted before the session check, after the origin check). */
export const appStepUpRoutes = new Hono<Env>();

appStepUpRoutes.post('/app-step-up/options', small, async (c) => {
  c.header('Cache-Control', 'no-store');
  const b = await jsonOf(c);
  const now = Date.now();
  const w = b && only(b, ['ticket']) ? waitingTicket(b.ticket, now) : null;
  if (!w) return notWaiting(c);
  if (w.t.asks >= MAX_ASKS) return invalid(c);
  w.t.asks++;
  // What the page shows: the app that asks, when and from where, and whether that is this page's network (a warning
  // only: iCloud Private Relay may give the sheet another address than the app).
  return c.json({
    options: await assertionOptions({ kind: 'appstepup', ticket: w.hash }, rpIDFor(c)),
    device: w.device,
    askedAgoS: Math.max(0, Math.round((now - w.t.createdAt) / 1000)),
    from: w.t.ip,
    sameNetwork: netKey(clientIp(c)) === w.t.net,
  });
});

appStepUpRoutes.post('/app-step-up/confirm', assertion, async (c) => {
  c.header('Cache-Control', 'no-store');
  const b = await jsonOf(c);
  const w = b && only(b, ['ticket', 'response']) ? waitingTicket(b.ticket, Date.now()) : null;
  if (!w) return notWaiting(c);
  // Counted before the await: a burst of parallel tries cannot pass the limit.
  w.t.fails++;
  const ok = await checkPasskey(b!.response, { kind: 'appstepup', ticket: w.hash });
  const now = Date.now();
  // Still the same ticket, still waiting (not confirmed in parallel, its session not signed out meanwhile).
  const live = tickets.get(w.hash) === w.t && !w.t.confirmed && w.t.expires > now && !!appSession(w.t.session, now);
  if (!ok || !live) {
    if (w.t.fails >= MAX_FAILS) tickets.delete(w.hash);
    log('auth', 'app step-up (passkey) rejected', { session: w.t.session.slice(0, 12), ip: clientIp(c) });
    return invalid(c);
  }
  w.t.fails--;
  w.t.confirmed = true;
  w.t.expires = now + APP_STEP_UP_REDEEM_MS;
  log('auth', 'app step-up confirmed', { session: w.t.session.slice(0, 12), ip: clientIp(c) });
  return c.json({ ok: true });
});
