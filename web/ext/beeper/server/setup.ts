import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  BEEPER_DATA_TOKEN,
  BEEPER_PENDING_TOKEN,
  checkNeedsLogin,
  clientIp,
  dataPath,
  isEmail,
  jsonObject,
  log,
  maskEmail,
  pick,
  RateLimiter,
  removePrivate,
  requestCode,
  requireStepUp,
  SignInError,
  startSignIn,
  submitCode,
  writeTokenRecord,
  type Env,
  type Payload,
} from '#core/sdk.js';
import { beeperStatusText } from '../locales/index.js';
import type { Health, LostBridgesReply, SetupView, SignedInReply, VerificationView } from '../shapes.js';
import { VERIFY_STATES as VERIFY_LIST } from '../shapes.js';
import { expectedIdentity, health, PUSH_URL, recordIdentity, setup } from './health.js';
import { currentToken, inAppSetup, notifyUnauthorized, readTokenRecord, reloadToken, tokenCandidates } from './upstream.js';
import { lostBridges } from './login.js';

// Settings → Beeper's server side (its module's routes, /api/beeper/…, behind the core's session and origin checks):
//
//   GET  /status                              what health.ts knows (the banner, the badge): StatusReply
//   GET  /setup                               checked now: the state, the account, end-to-end encryption, the
//                                             verifications under way, this session's sign-in step (SetupView)
//   POST /setup/start                         a sign-in (beeper-server must be signed out: needs-login)
//   POST /setup/email   {email}               Beeper e-mails a code
//   POST /setup/code    {code}                the code: beeper-server's token, kept in the data volume
//   POST /setup/verify                        asks the account's other devices to verify this one (purpose login)
//   POST /setup/verifications/:id/:action     accept | cancel | sas-start | sas-confirm (only what it offers now)
//   POST /setup/recovery-key {recoveryKey}    unlocks the secrets with the recovery key
//   GET  /setup/lost-bridges                  the local bridges that lost their account (login.ts), once ready
//
// Every POST needs a recent sign-in or step-up (403 step_up) and is limited (sign-in 3 per 15 minutes, 3 codes per
// sign-in, recovery key 5 per hour, verification actions 30 per minute); KLATCHLY_BEEPER_INAPP_SETUP=0 turns them all
// off (404). The sign-in request's id stays here, bound to the session that started it, 10 minutes. The browser gets
// the account and device ids and the state, never the token; the e-mail address is shown and logged masked
// (e***@domain); the code, the token and the recovery key are never logged, stored (but the token) nor echoed.
// Nothing here ever answers 401 or 403 for beeper-server: a refused token is 502 beeper_signed_out.
//
// SAME ACCOUNT: the token of a sign-in to ANOTHER account than the one last seen ready (data/beeper-identity.json) is
// never used by the app: it is kept aside (beeper-token.pending.json, 0600), every device is alerted, and only the
// terminal can take it (cli.js beeper accept-pending; docs/beeper-server.md). Every in-app sign-in alerts the other
// devices and is logged (account, device).

const FLOW_TTL_MS = 10 * 60_000;
const MAX_CODES = 3;
const MAX_EMAILS = 3;
/** The setup states where a device is verified (the section shows only then: never once ready). */
export const VERIFY_STATES = new Set(VERIFY_LIST);
const ACTIONS: Readonly<Record<string, { upstream: string; path: string }>> = {
  accept: { upstream: 'accept', path: 'accept' },
  cancel: { upstream: 'cancel', path: 'cancel' },
  'sas-start': { upstream: 'sas.start', path: 'sas/start' },
  'sas-confirm': { upstream: 'sas.confirm', path: 'sas/confirm' },
};
const VERIFICATION_ID = /^[A-Za-z0-9._:=+/$-]{1,255}$/;

interface Flow {
  requestID: string;
  expires: number;
  step: 'email' | 'code';
  email?: string;
  emails: number;
  codes: number;
}
const flows = new Map<string, Flow>();

let startLimiter = new RateLimiter(15 * 60_000, 3, 3);
let recoveryLimiter = new RateLimiter(3600_000, 5, 5);
let actionLimiter = new RateLimiter(60_000, 30, 30);

/** For the tests: no flow under way, the limiters empty. */
export function resetSetupForTests(): void {
  flows.clear();
  startLimiter = new RateLimiter(15 * 60_000, 3, 3);
  recoveryLimiter = new RateLimiter(3600_000, 5, 5);
  actionLimiter = new RateLimiter(60_000, 30, 30);
  versionCache = undefined;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const bool = (v: unknown): boolean => v === true;

// ── Pushes (set at start: the package's ctx.push) ──

type Push = (payload: (sub: { lang?: string; sessionHash: string }) => Payload | null) => Promise<unknown>;
let pushFn: Push | undefined;
export function setSetupPush(p: Push | undefined): void {
  pushFn = p;
}
function notify(text: (t: (typeof beeperStatusText)[string]['push']) => string, skipSession?: string): void {
  void pushFn?.((sub) => {
    if (skipSession && sub.sessionHash === skipSession) return null;
    const t = pick(beeperStatusText, sub.lang).push;
    return { title: t.title, body: text(t), tag: 'beeper-account', url: PUSH_URL };
  })?.catch(() => log('beeper', 'push failed'));
}

// ── The token kept aside (another account) ──

const pendingFile = () => dataPath(BEEPER_PENDING_TOKEN);

/** The account of the token kept aside, if any. */
export function pendingAccount(): string | undefined {
  const r = readTokenRecord(BEEPER_PENDING_TOKEN);
  return r ? r.userID || '?' : undefined;
}
health.otherAccount = pendingAccount;
// Working again (the terminal took care of it): nothing waits aside any more.
health.onChange((h) => {
  if (h === 'ready' && pendingAccount()) {
    removePrivate(BEEPER_PENDING_TOKEN);
    log('beeper', 'pending token dropped (ready again)');
  }
});

// ── Views ──

const short = (v: unknown, n: number): string => str(v).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n);

export function verificationView(v: Json): VerificationView | null {
  const id = str(v.id);
  if (!VERIFICATION_ID.test(id)) return null;
  const sas = obj(v.sas);
  const other = obj(v.otherDevice);
  const err = obj(v.error);
  return {
    id,
    direction: short(v.direction, 16),
    state: short(v.state, 32),
    availableActions: Array.isArray(v.availableActions) ? v.availableActions.filter((a): a is string => typeof a === 'string' && Object.values(ACTIONS).some((x) => x.upstream === a)) : [],
    ...(str(sas.emojis) ? { emojis: short(sas.emojis, 200) } : {}),
    ...(str(sas.decimals) ? { decimals: short(sas.decimals, 40) } : {}),
    ...(str(other.id) ? { otherDevice: { id: short(other.id, 100), ...(str(other.name) ? { name: short(other.name, 100) } : {}) } } : {}),
    ...(err.reason || err.code ? { error: short(err.reason || err.code, 300) } : {}),
  };
}

let versionCache: { at: number; version?: string } | undefined;
async function version(): Promise<string | undefined> {
  if (versionCache && Date.now() - versionCache.at < 10 * 60_000) return versionCache.version;
  try {
    const r = await setup().call('GET', '/v1/info');
    versionCache = { at: Date.now(), ...(r.status === 200 && str(obj(r.json.app).version) ? { version: short(obj(r.json.app).version, 40) } : {}) };
  } catch {
    versionCache = { at: Date.now() };
  }
  return versionCache.version;
}

function liveFlow(session: string): Flow | undefined {
  const f = flows.get(session);
  if (f && f.expires <= Date.now()) flows.delete(session);
  return flows.get(session);
}

/** A call to the setup routes with the token in use: a 401 is the token refused (health checks at once). */
async function withToken(method: 'GET' | 'POST', path: string, body?: Json): Promise<{ status: number; json: Json }> {
  const t = currentToken();
  if (!t) return { status: 401, json: {} };
  const r = await setup().call(method, path, body, t.token);
  if (r.status === 401) notifyUnauthorized();
  return r;
}

async function view(session: string): Promise<SetupView> {
  const h = await health.probe();
  const s = health.lastSetup;
  const state = s ? str(s.state) || null : null;
  const e = obj(s?.e2ee);
  let verifications: VerificationView[] = [];
  const tokenWorks = h !== 'signed-out' && h !== 'token-rejected' && h !== 'down';
  if (tokenWorks && state && VERIFY_STATES.has(state)) {
    const seen = new Map<string, VerificationView>();
    const current = s?.verification ? verificationView(obj(s.verification)) : null;
    if (current) seen.set(current.id, current);
    try {
      const r = await withToken('GET', '/v1/app/setup/verifications');
      if (r.status === 200 && Array.isArray(r.json.items)) for (const it of r.json.items) {
        const v = verificationView(obj(it));
        if (v) seen.set(v.id, v);
      }
    } catch {
      // The current one is enough.
    }
    verifications = [...seen.values()];
  }
  const flow = liveFlow(session);
  return {
    ...health.status(),
    setupState: state,
    ...(s?.e2ee
      ? {
          e2ee: {
            verified: bool(e.verified),
            crossSigning: bool(e.crossSigning),
            secretStorage: bool(e.secretStorage),
            keyBackup: bool(e.keyBackup),
            firstSyncDone: bool(e.firstSyncDone),
            secrets: Object.fromEntries(Object.entries(obj(e.secrets)).filter(([k]) => /^[A-Za-z]{1,40}$/.test(k)).map(([k, v]) => [k, bool(v)])),
          },
        }
      : {}),
    verifications,
    ...(flow ? { flow: { step: flow.step, ...(flow.email ? { email: flow.email } : {}), codesLeft: MAX_CODES - flow.codes } } : {}),
    ...((await version()) ? { version: versionCache!.version } : {}),
  };
}

// ── Routes ──

const small = bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });
const tiny = bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });
const limited = (get: () => RateLimiter): MiddlewareHandler<Env> => async (c, next) =>
  get().allow(clientIp(c)) ? next() : c.json({ error: 'rate_limited' }, 429);
const enabled: MiddlewareHandler<Env> = async (c, next) => (inAppSetup() ? next() : c.json({ error: 'not_found' }, 404));

/** The answer to a refused sign-in step (never 401/403). */
function refusal(c: Context<Env>, e: unknown, step: string) {
  if (!(e instanceof SignInError)) {
    log('beeper', 'setup error', { step });
    return c.json({ error: 'failed' }, 502);
  }
  const status = e.code === 'rate_limited' ? 429 : e.code === 'bad_email' ? 400 : ['already_signed_in', 'not_signed_out', 'no_email_method', 'registration_required'].includes(e.code) ? 409 : 502;
  log('beeper', 'setup refused', { step, code: e.code });
  return c.json({ error: e.code }, status);
}

const session = (c: Context<Env>): string => c.get('session') ?? '';

export const setupRoutes = new Hono<Env>();

setupRoutes.get('/status', async (c) => {
  // Opening Settings → Beeper (or the banner asking) is fresh enough when checked in the last 15 s.
  if (Date.now() - health.lastProbe > 15_000) await health.probe();
  return c.json(health.status());
});

setupRoutes.get('/setup', async (c) => c.json(await view(session(c))));

// The local bridges that lost their account (the ready screen offers to reconnect them in Settings → Networks). A read
// of beeper-server's bridges only (GET /v1/bridges); nothing is started. Empty while it is not ready.
setupRoutes.get('/setup/lost-bridges', async (c) => {
  if (health.health !== 'ready') return c.json({ bridges: [] } satisfies LostBridgesReply);
  try {
    return c.json({ bridges: await lostBridges() } satisfies LostBridgesReply);
  } catch {
    return c.json({ bridges: [] } satisfies LostBridgesReply);
  }
});

/**
 * Whom a sign-in here may be for. The expected account (recorded, or the data token's); none on a first install (no
 * token at all: the first sign-in becomes the expected account); none known while a token exists (an install from
 * before the guard, signed out): refused, the terminal signs in then (fail closed, never open).
 */
function expectation(): { userID: string } | 'first' | 'unknown' {
  const e = expectedIdentity();
  if (e) return e;
  return tokenCandidates().length ? 'unknown' : 'first';
}

setupRoutes.post('/setup/start', enabled, requireStepUp, limited(() => startLimiter), async (c) => {
  try {
    await checkNeedsLogin(setup());
    if (expectation() === 'unknown') {
      log('beeper', 'setup refused', { step: 'start', code: 'no_expected_account' });
      return c.json({ error: 'no_expected_account' }, 409);
    }
    const { requestID } = await startSignIn(setup());
    flows.set(session(c), { requestID, expires: Date.now() + FLOW_TTL_MS, step: 'email', emails: 0, codes: 0 });
    log('beeper', 'in-app sign-in started');
    const e = expectedIdentity();
    return c.json({ step: 'email', ...(e ? { expectedUserID: e.userID } : {}) });
  } catch (e) {
    return refusal(c, e, 'start');
  }
});

setupRoutes.post('/setup/email', enabled, requireStepUp, small, async (c) => {
  const f = liveFlow(session(c));
  if (!f) return c.json({ error: 'no_sign_in' }, 409);
  const b = await jsonObject(c);
  const email = typeof b?.email === 'string' ? b.email.trim() : '';
  if (!b || Object.keys(b).some((k) => k !== 'email') || !isEmail(email)) return c.json({ error: 'bad_email' }, 400);
  if (f.emails >= MAX_EMAILS) return c.json({ error: 'rate_limited' }, 429);
  f.emails++;
  try {
    await requestCode(setup(), f.requestID, email);
    f.step = 'code';
    f.email = maskEmail(email);
    log('beeper', 'in-app sign-in code sent', { to: f.email });
    return c.json({ step: 'code', email: f.email });
  } catch (e) {
    return refusal(c, e, 'email');
  }
});

setupRoutes.post('/setup/code', enabled, requireStepUp, small, async (c) => {
  const sid = session(c);
  const f = liveFlow(sid);
  if (!f || f.step !== 'code') return c.json({ error: 'no_sign_in' }, 409);
  const b = await jsonObject(c);
  const code = typeof b?.code === 'string' ? b.code.trim() : '';
  if (!b || Object.keys(b).some((k) => k !== 'code') || !code || code.length > 64 || /\s/.test(code)) return c.json({ error: 'bad_code' }, 400);
  if (f.codes >= MAX_CODES) {
    flows.delete(sid);
    return c.json({ error: 'code_rejected', codesLeft: 0 }, 400);
  }
  f.codes++;
  let r;
  try {
    r = await submitCode(setup(), f.requestID, code);
  } catch (e) {
    flows.delete(sid);
    return refusal(c, e, 'code');
  }
  if (r.kind === 'rejected') {
    const left = r.retry ? MAX_CODES - f.codes : 0;
    if (!left) flows.delete(sid);
    log('beeper', 'in-app sign-in code refused', { left });
    return c.json({ error: 'code_rejected', codesLeft: left }, 400);
  }
  flows.delete(sid);
  return c.json(signedIn(sid, r));
});

/** A token from the code step: used when it is the expected account's, kept aside otherwise. */
function signedIn(sid: string, r: { token: string; userID: string; deviceID: string; state: string }): SignedInReply {
  const exp = expectation();
  const record = { token: r.token, userID: r.userID, deviceID: r.deviceID };
  const expected = typeof exp === 'object' ? exp : undefined;
  // Unknown (a token appeared since the start): kept aside like another account's.
  if (exp === 'unknown' || (expected && r.userID !== expected.userID)) {
    writeTokenRecord(pendingFile(), record);
    log('beeper', 'in-app sign-in to ANOTHER account: token kept aside, not used', { user: r.userID || '?', device: r.deviceID || '?', expected: expected?.userID ?? 'unknown' });
    notify((t) => t.otherAccount(r.userID || '?'));
    void health.probe(true);
    return { userID: r.userID, deviceID: r.deviceID, state: r.state, activated: false };
  }
  // A first install: this account is the expected one from now on, recorded before any check reads it.
  if (exp === 'first' && r.userID) recordIdentity({ userID: r.userID, deviceID: r.deviceID }, 'first-sign-in');
  writeTokenRecord(dataPath(BEEPER_DATA_TOKEN), record);
  removePrivate(BEEPER_PENDING_TOKEN);
  reloadToken({ source: 'data', token: r.token });
  log('beeper', 'in-app sign-in', { user: r.userID || '?', device: r.deviceID || '?' });
  notify((t) => t.signedIn(r.userID || '?', r.deviceID || '?'), sid);
  void health.probe(true);
  return { userID: r.userID, deviceID: r.deviceID, state: r.state, activated: true };
}

/** The setup state now must be one where a device is verified (never once ready). */
async function mustVerify(c: Context<Env>): Promise<Response | null> {
  const h: Health = await health.probe();
  const state = str(health.lastSetup?.state);
  if (h === 'signed-out' || h === 'token-rejected') return c.json({ error: 'beeper_signed_out' }, 502);
  if (h === 'down') return c.json({ error: 'unreachable' }, 502);
  if (!VERIFY_STATES.has(state)) return c.json({ error: 'not_verifying' }, 409);
  return null;
}

/** An upstream refusal of a verification step, as the browser may get it. */
function upstreamRefusal(c: Context<Env>, r: { status: number; json: Json }, step: string) {
  log('beeper', 'verification refused', { step, status: r.status });
  if (r.status === 401) return c.json({ error: 'beeper_signed_out' }, 502);
  if (r.status === 404) return c.json({ error: 'not_found' }, 404);
  if (r.status === 429) return c.json({ error: 'rate_limited' }, 429);
  if (r.status >= 400 && r.status < 500) return c.json({ error: 'refused' }, 409);
  return c.json({ error: 'failed' }, 502);
}

setupRoutes.post('/setup/verify', enabled, requireStepUp, limited(() => actionLimiter), async (c) => {
  const no = await mustVerify(c);
  if (no) return no;
  try {
    const r = await withToken('POST', '/v1/app/setup/verifications', { purpose: 'login' });
    if (r.status !== 200 && r.status !== 201) return upstreamRefusal(c, r, 'start');
    log('beeper', 'verification requested');
    const v = verificationView(obj(r.json.verification));
    return c.json({ ...(v ? { verification: v } : {}) });
  } catch {
    return c.json({ error: 'unreachable' }, 502);
  }
});

setupRoutes.post('/setup/verifications/:id/:action', enabled, requireStepUp, limited(() => actionLimiter), async (c) => {
  const id = c.req.param('id');
  const action = Object.hasOwn(ACTIONS, c.req.param('action')) ? ACTIONS[c.req.param('action')]! : undefined;
  if (!VERIFICATION_ID.test(id) || !action) return c.json({ error: 'bad_request' }, 400);
  const no = await mustVerify(c);
  if (no) return no;
  try {
    // Only what it offers now (its availableActions): a stale page cannot confirm what is not on offer.
    const got = await withToken('GET', `/v1/app/setup/verifications/${encodeURIComponent(id)}`);
    if (got.status !== 200) return upstreamRefusal(c, got, 'read');
    const v = verificationView(obj(got.json.verification));
    if (!v || !v.availableActions.includes(action.upstream)) return c.json({ error: 'not_available' }, 409);
    const r = await withToken('POST', `/v1/app/setup/verifications/${encodeURIComponent(id)}/${action.path}`);
    if (r.status < 200 || r.status >= 300) return upstreamRefusal(c, r, action.upstream);
    log('beeper', 'verification step', { action: action.upstream });
    // Accepted or confirmed: beeper-server's state moves; read it again now (the page may be closed already).
    if (action.upstream === 'accept' || action.upstream === 'sas.confirm') void health.probe(true);
    const after = verificationView(obj(r.json.verification));
    return c.json({ ...(after ? { verification: after } : {}) });
  } catch {
    return c.json({ error: 'unreachable' }, 502);
  }
});

setupRoutes.post('/setup/recovery-key', enabled, requireStepUp, limited(() => recoveryLimiter), tiny, async (c) => {
  const b = await jsonObject(c);
  const key = typeof b?.recoveryKey === 'string' ? b.recoveryKey.trim() : '';
  if (!b || Object.keys(b).some((k) => k !== 'recoveryKey') || !key || key.length > 512) return c.json({ error: 'bad_request' }, 400);
  const no = await mustVerify(c);
  if (no) return no;
  try {
    // Forwarded, then dropped: never logged, stored nor echoed.
    const r = await withToken('POST', '/v1/app/setup/verification/recovery-key', { recoveryKey: key });
    if (r.status < 200 || r.status >= 300) {
      log('beeper', 'recovery key refused', { status: r.status });
      if (r.status === 401) return c.json({ error: 'beeper_signed_out' }, 502);
      if (r.status === 429) return c.json({ error: 'rate_limited' }, 429);
      return c.json({ error: r.status >= 400 && r.status < 500 ? 'recovery_key_rejected' : 'failed' }, r.status >= 400 && r.status < 500 ? 400 : 502);
    }
    log('beeper', 'recovery key accepted');
    void health.probe(true);
    return c.json({ state: str(obj(r.json.session).state) || null });
  } catch {
    return c.json({ error: 'unreachable' }, 502);
  }
});
