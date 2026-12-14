import { randomUUID } from 'node:crypto';
import { APIConnectionError, APIConnectionTimeoutError, APIError } from '@beeper/desktop-api';
import { ConnectorError, log, type Account, type LoginSession, type LoginSupport, type LoginTarget } from '#core/sdk.js';
import { bridgeHint } from './bridgehints.js';
import { knownAccountIDs, noteAccounts } from './accounts.js';
import { api } from './upstream.js';

// Signing accounts in from Klatchly (the connector's `login`, extension API 2.7), on the Desktop API's bridges:
//   GET    /v1/bridges                                         what can be (re)connected (targets), cached a moment
//   POST   /v1/bridges/{id}/login-sessions                     a session (with the account to reconnect when listed)
//   POST   /v1/bridges/{id}/login-sessions/{sid}/steps/{step}  a form's values; for a QR code or a code to type, the
//                                                              long call that returns once the phone acted
//   DELETE /v1/bridges/{id}/login-sessions/{sid}               cancelled
//   GET    /v1/bridges/{id}/logins                             (read) a local bridge's logins that need a sign-in
// Never GET …/login-flows: it is not a plain read (it may provision and start a bridge on beeper-server). Without a
// flow given, beeper-server picks the bridge's default one. Only on the user's action (the accounts page's
// Reconnect, behind its passkey confirmation and rate limit): nothing here starts a session on its own.
//
// The long wait of a display_and_wait step is held here, not by the browser: started in the background, its answer
// (the next step, a new code, complete, failed) is what `state` gives the page, which asks every few seconds. One
// session per bridge (a new one cancels the old), dropped and cancelled upstream after SESSION_TTL_MS or on stop.
// What is shown (a QR code's payload) is never logged; the logs name the bridge, the status and the step type.
//
// A wait or a form's submit that meets a lost connection (reset, refused, a 502/503/504) is not a failure at once:
// beeper-server may have restarted right after the sign-in went through (4.3.284 does, after a local bridge's login:
// docs/beeper-server.md). The session is then `verifying` (still under way for the page) for up to 90 s:
// beeper-server asked again with a backoff, the session first (it may have survived: its state is taken, a wait
// resumed), else the bridge's accounts against those read when the session started (a new one, or the one being
// reconnected back to connected: complete). Nothing found: failed, 'upstream_restarted_unknown', and no cancel sent
// for a session beeper-server no longer knows.

const BRIDGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_TTL_MS = 10 * 60_000;
/** A display_and_wait call returns when the other side acted or the code expired (about a minute for Signal). */
const WAIT_TIMEOUT_MS = 180_000;
/** Successive codes shown on one session (a bridge that refreshes its QR code) before it gives up (failed, 'expired'). */
const MAX_WAITS = 20;
const SUBMIT_TIMEOUT_MS = 60_000;
const BRIDGES_TTL_MS = 15_000;
const LOGINS_TTL_MS = 60_000;
/**
 * A failed read of the bridges or of a bridge's logins falls back on the last good one this long: a passing failure
 * does not turn an account it made reconnect_required back into connected (a false "back", then a new alert).
 */
const STALE_MS = 10 * 60_000;
/** Local bridges whose logins are read (GET …/logins) for the accounts page. */
const LOGINS_MAX = 8;
/** A lost connection: how long beeper-server is asked again, with a backoff from backoffMs to maxBackoffMs. */
const TIMING = { verifyMs: 90_000, backoffMs: 1000, maxBackoffMs: 8000 };
const timing = { ...TIMING };
/** Waits a session resumes after a lost connection that left it live on beeper-server; then failed as before. */
const MAX_RESUMES = 2;

const enc = encodeURIComponent;
type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** A bridge as GET /v1/bridges lists it (the fields read here). */
export interface Bridge {
  id: string;
  type?: string;
  provider?: string;
  displayName?: string;
  network?: string;
  status?: string;
  activeAccountCount?: number;
  accounts: Account[];
}

// ── The bridges ──

let bridgesCache: { at: number; v: Promise<Bridge[]> } | undefined;
/** The last bridges read (withLogins' fallback, STALE_MS). */
let bridgesGood: { at: number; v: Bridge[] } | undefined;

/** GET /v1/bridges, kept BRIDGES_TTL_MS (a failure is not kept). */
export function bridges(): Promise<Bridge[]> {
  if (bridgesCache && Date.now() - bridgesCache.at < BRIDGES_TTL_MS) return bridgesCache.v;
  const v = (api().get('/v1/bridges') as Promise<unknown>).then((r) =>
    (Array.isArray(obj(r).items) ? (obj(r).items as unknown[]) : []).flatMap((x): Bridge[] => {
      const b = obj(x);
      const id = str(b.id);
      if (!id || !BRIDGE_ID.test(id)) return [];
      return [
        {
          id,
          type: str(b.type),
          provider: str(b.provider),
          displayName: str(b.displayName),
          network: str(b.network),
          status: str(b.status),
          activeAccountCount: typeof b.activeAccountCount === 'number' ? b.activeAccountCount : undefined,
          accounts: Array.isArray(b.accounts) ? (b.accounts as Account[]).filter((a) => typeof obj(a).accountID === 'string') : [],
        },
      ];
    }),
  );
  bridgesCache = { at: Date.now(), v };
  v.then(
    (list) => void (bridgesGood = { at: Date.now(), v: list }),
    () => {
      if (bridgesCache?.v === v) bridgesCache = undefined;
    },
  );
  return v;
}

/** The bridges as login targets: available unless turned off, unavailable, or a browser sign-in (bridgehints.ts). */
export function targetOf(b: Bridge): LoginTarget {
  const h = bridgeHint(b.type);
  return {
    id: b.id,
    name: b.displayName ?? b.type ?? b.id,
    ...(b.network && b.network !== b.displayName ? { network: b.network } : b.type ? { network: b.type } : {}),
    ...(b.provider ? { provider: b.provider } : {}),
    accountIDs: b.accounts.map((a) => a.accountID),
    available: !h.cookies && b.status !== 'disabled' && b.status !== 'temporarily_unavailable',
    ...(h.hint ? { hint: h.hint } : {}),
    ...(h.codeLifetime ? { codeLifetime: h.codeLifetime } : {}),
  };
}

/**
 * The bridge of an account id beeper-server no longer lists: a local bridge's accounts are `<bridge>_ba_<…>`
 * (local-signal_ba_…). Undefined otherwise (a cloud account's bridge comes from the listing).
 */
export function bridgeOfAccount(accountID: string): string | undefined {
  const m = /^(local-[A-Za-z0-9-]{1,50})_ba_/.exec(accountID);
  return m?.[1];
}

/**
 * Local bridges that lost their account (beeper-server signed in again as a new device keeps none of them): none
 * listed now, and an account of theirs known before (accounts.ts). Settings → Beeper's ready screen offers to
 * reconnect them.
 */
export async function lostBridges(): Promise<{ id: string; name: string; type?: string }[]> {
  const known = knownAccountIDs();
  return (await bridges())
    .filter((b) => isLost(b, known).length > 0)
    .map((b) => ({ id: b.id, name: b.displayName ?? b.type ?? b.id, ...(b.type ? { type: b.type } : {}) }));
}

/**
 * A local bridge's account known before while it lists none now: the latest one only (a bridge carries one account at
 * a time here; older ids are accounts it replaced, not more accounts lost: one missing card per bridge).
 */
function isLost(b: Bridge, known: readonly string[]): string[] {
  if ((b.provider !== 'local' && b.provider !== 'self-hosted') || b.accounts.length || b.activeAccountCount) return [];
  return known.filter((id) => id.startsWith(`${b.id}_ba_`)).slice(-1);
}

// ── Logins that need a sign-in (read only) ──

interface BridgeLogin {
  bridge: Bridge;
  status: string;
  statusText?: string;
  accountIDs: string[];
}
const loginsCache = new Map<string, { at: number; v: BridgeLogin[] }>();

async function loginsOf(b: Bridge): Promise<BridgeLogin[]> {
  const c = loginsCache.get(b.id);
  if (c && Date.now() - c.at < LOGINS_TTL_MS) return c.v;
  let r: Json;
  try {
    r = obj(await api().get(`/v1/bridges/${enc(b.id)}/logins`));
  } catch (e) {
    // The last good answer a while (STALE_MS), kept as it was (its time too).
    if (c && Date.now() - c.at < STALE_MS) return c.v;
    throw e;
  }
  const v = (Array.isArray(r.items) ? r.items : []).map((x) => {
    const l = obj(x);
    return { bridge: b, status: str(l.status) ?? 'unknown', statusText: str(l.statusText), accountIDs: Array.isArray(l.accountIDs) ? l.accountIDs.filter((i): i is string => typeof i === 'string') : [] };
  });
  loginsCache.set(b.id, { at: Date.now(), v });
  return v;
}

/**
 * The accounts with what the local bridges' logins say (the connector's accountStatus): a login that needs a sign-in
 * (needs_login, logged_out) makes its accounts reconnect_required, and lists those beeper-server no longer does.
 * Best effort: a failed read uses the last good one for STALE_MS; without any, the accounts as listed.
 */
export async function withLogins(list: Account[]): Promise<Account[]> {
  let logins: BridgeLogin[];
  try {
    const all = await bridges().catch((e: unknown) => {
      if (bridgesGood && Date.now() - bridgesGood.at < STALE_MS) return bridgesGood.v;
      throw e;
    });
    const local = all.filter((b) => b.provider === 'local' || b.provider === 'self-hosted').slice(0, LOGINS_MAX);
    logins = (await Promise.allSettled(local.map(loginsOf))).flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  } catch {
    return list;
  }
  const out = list.map((a) => ({ ...a }));
  for (const l of logins) {
    if (l.status !== 'needs_login' && l.status !== 'logged_out') continue;
    for (const id of l.accountIDs) {
      const a = out.find((x) => x.accountID === id);
      if (a) {
        if (!a.status || a.status === 'connected' || a.status === 'connecting') Object.assign(a, { status: 'reconnect_required', ...(l.statusText ? { statusText: l.statusText } : {}) });
      } else {
        const b = l.bridge;
        out.push({
          accountID: id,
          network: b.displayName ?? b.type,
          bridge: { id: b.id, ...(b.type ? { type: b.type } : {}), ...(b.provider ? { provider: b.provider } : {}) },
          status: 'reconnect_required',
          ...(l.statusText ? { statusText: l.statusText } : {}),
          user: {},
        });
      }
    }
  }
  return out;
}

// ── Sessions ──

interface Session {
  id: string;
  bridgeID: string;
  upstreamID: string;
  state: LoginSession;
  expires: number;
  waiting: boolean;
  closed: boolean;
  /**
   * Failed here only (a wait that ran out, a connection lost, a server error): the session may still be live on
   * beeper-server, so it is cancelled there until a cancel went through.
   */
  dangling?: boolean;
  /** The bridge's accounts (id → status) when it started: what a lost connection's check compares (undefined: unread). */
  before?: Map<string, string | undefined>;
  /** The account being reconnected, when there is one. */
  accountID?: string;
  /** Waits resumed after a lost connection. */
  resumes: number;
  /** Unknown to beeper-server (after its restart): nothing to cancel there. */
  gone?: boolean;
}
const sessions = new Map<string, Session>();
let sweeper: NodeJS.Timeout | undefined;

const STATUSES = new Set(['waiting_for_input', 'waiting_for_cookies', 'waiting_for_display', 'complete', 'cancelled', 'failed']);
const terminal = (s: LoginSession) => s.status === 'complete' || s.status === 'cancelled' || s.status === 'failed';
const sessionPath = (s: Session) => `/v1/bridges/${enc(s.bridgeID)}/login-sessions/${enc(s.upstreamID)}`;

/** A Desktop API LoginSession as the core's LoginSession (the core checks every field again). */
function stateOf(s: Session, raw: unknown): LoginSession {
  const up = obj(raw);
  const status = (STATUSES.has(up.status as string) ? up.status : 'failed') as LoginSession['status'];
  const step = obj(up.currentStep);
  const accountID = str(obj(up.account).accountID) ?? str(obj(step.account).accountID) ?? str(up.accountID);
  const err = obj(up.error);
  return {
    id: s.id,
    target: s.bridgeID,
    status,
    ...(step.type ? { step: step as unknown as LoginSession['step'] } : status === 'complete' ? { step: { type: 'complete' } } : {}),
    ...(status === 'complete' && accountID ? { accountID } : {}),
    ...(status === 'failed' ? { error: { code: str(err.code) ?? 'failed', ...(str(err.message) ? { message: str(err.message) } : {}) } } : {}),
  };
}

/** An upstream error as a session's failure: its code (never its body), 'timeout' for a wait that ran out. */
function failureOf(e: unknown): { code: string; message?: string } {
  if (e instanceof Error && e.name === 'APIConnectionTimeoutError') return { code: 'timeout' };
  if (e instanceof APIError) {
    const raw = obj(e.error);
    const code = typeof raw.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(raw.code) ? raw.code : `http_${e.status ?? 'error'}`;
    return { code, ...(typeof raw.message === 'string' ? { message: raw.message.slice(0, 300) } : {}) };
  }
  return { code: 'failed' };
}

/**
 * A lost connection rather than an answer from beeper-server: reset, refused, a socket hung up, or a gateway's
 * 502/503/504. A wait that ran out (timeout) is not one.
 */
function lostConnection(e: unknown): boolean {
  if (e instanceof APIConnectionTimeoutError) return false;
  if (e instanceof APIConnectionError) return true;
  return e instanceof APIError && (e.status === 502 || e.status === 503 || e.status === 504);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Whether an account is on a bridge (listed with it, or a local bridge's id). */
const onBridge = (a: Account, bridgeID: string) => str(obj(a?.bridge).id) === bridgeID || (typeof a?.accountID === 'string' && bridgeOfAccount(a.accountID) === bridgeID);

/** The bridge's accounts in a listing, with their status. */
const accountsOn = (list: unknown, bridgeID: string): Map<string, string | undefined> =>
  new Map((Array.isArray(list) ? (list as Account[]) : []).filter((a) => typeof a?.accountID === 'string' && onBridge(a, bridgeID)).map((a) => [a.accountID, str(a.status)] as const));

/**
 * The account a login signed in, judged from the bridge's accounts now against those when it started: the one being
 * reconnected connected, an account that was not connected and is now, or a new one connected (or connecting).
 * Undefined: none (yet). An account the bridge's logins say needs a sign-in does not count.
 */
async function signedIn(s: Session, now: Map<string, string | undefined>): Promise<{ accountID: string; how: 'reconnected' | 'new' } | undefined> {
  const before = s.before;
  if (!before) return undefined;
  let needs = new Set<string>();
  try {
    const r = obj(await api().get(`/v1/bridges/${enc(s.bridgeID)}/logins`));
    needs = new Set(
      (Array.isArray(r.items) ? r.items : [])
        .map(obj)
        .filter((l) => l.status === 'needs_login' || l.status === 'logged_out')
        .flatMap((l) => (Array.isArray(l.accountIDs) ? l.accountIDs.filter((i): i is string => typeof i === 'string') : [])),
    );
  } catch {
    // Best effort: the accounts alone.
  }
  if (s.accountID && now.get(s.accountID) === 'connected' && !needs.has(s.accountID)) return { accountID: s.accountID, how: 'reconnected' };
  for (const [id, st] of now) {
    if (needs.has(id)) continue;
    if (before.has(id) ? st === 'connected' && before.get(id) !== 'connected' : st === undefined || st === 'connected' || st === 'connecting') {
      return { accountID: id, how: before.has(id) ? 'reconnected' : 'new' };
    }
  }
  return undefined;
}

const stepIDOf = (x: LoginSession) => (x.step && 'stepID' in x.step ? x.step.stepID : undefined);

/**
 * A lost connection on a step's call: beeper-server asked again (with a backoff, timing.verifyMs at most) whether the
 * sign-in went through. 'resume': the session survived at a wait, to be waited on again (`resumable`, MAX_RESUMES).
 * Otherwise the session's state is set: what beeper-server says of it, complete (an account found), or failed.
 * `was`: the state when the call was made; `failure`: the call's own error (a session that survived as it was fails
 * with it, cancelled as before).
 */
async function verify(s: Session, was: LoginSession, failure: { code: string; message?: string }, resumable: boolean): Promise<'resume' | 'settled'> {
  s.state = { id: s.id, target: s.bridgeID, status: 'waiting_for_display', verifying: true };
  log('beeper', 'login verifying', { bridge: s.bridgeID, code: failure.code });
  const deadline = Date.now() + timing.verifyMs;
  let delay = timing.backoffMs;
  while (!s.closed && Date.now() < deadline) {
    await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
    delay = Math.min(delay * 2, timing.maxBackoffMs);
    if (s.closed) return 'settled';
    if (!s.gone) {
      try {
        const up = stateOf(s, await api().get(sessionPath(s)));
        if (s.closed) return 'settled';
        // It survived: what it says now. Still at a wait: waited on again; as it was (the same form): the call's own
        // failure.
        if (up.status === 'waiting_for_display' && up.step?.type === 'display_and_wait' && resumable && s.resumes < MAX_RESUMES) {
          s.resumes++;
          s.state = up;
          log('beeper', 'login verified', { bridge: s.bridgeID, outcome: 'resumed' });
          return 'resume';
        }
        const same = !terminal(up) && up.status === was.status && up.step?.type === was.step?.type && stepIDOf(up) === stepIDOf(was);
        if (same) failHere(s, failure);
        else s.state = up;
        log('beeper', 'login verified', { bridge: s.bridgeID, outcome: same ? 'failed' : 'session' });
        return 'settled';
      } catch (e) {
        if (s.closed) return 'settled';
        if (lostConnection(e) || (e instanceof APIError && (e.status ?? 0) >= 500)) continue;
        // Not found: beeper-server no longer knows it (it restarted). Its accounts tell.
        s.gone = true;
        s.dangling = false;
      }
    }
    let now: Map<string, string | undefined>;
    try {
      now = accountsOn(await api().get('/v1/accounts'), s.bridgeID);
    } catch {
      continue;
    }
    const found = await signedIn(s, now);
    if (s.closed) return 'settled';
    if (found) {
      s.state = { id: s.id, target: s.bridgeID, status: 'complete', step: { type: 'complete' }, accountID: found.accountID };
      s.dangling = false;
      log('beeper', 'login verified', { bridge: s.bridgeID, outcome: 'complete', account: found.how });
      return 'settled';
    }
  }
  if (s.closed) return 'settled';
  // Nothing found in time. A session beeper-server no longer knows (or never answered for again) is not cancelled.
  s.state = {
    id: s.id,
    target: s.bridgeID,
    status: 'failed',
    error: { code: 'upstream_restarted_unknown', message: 'beeper-server restarted during the sign-in; check the networks list, or try again' },
  };
  s.dangling = false;
  s.gone = true;
  log('beeper', 'login verified', { bridge: s.bridgeID, outcome: 'unknown' });
  return 'settled';
}

function sweep(): void {
  const now = Date.now();
  for (const s of sessions.values()) if (s.expires < now) void drop(s);
}

/** DELETE …/login-sessions/{sid}: best effort (a session already gone there answers an error, logged). */
async function cancelUpstream(s: Session): Promise<void> {
  log('beeper', 'login cancelled', { bridge: s.bridgeID });
  try {
    await api().delete(sessionPath(s));
    s.dangling = false;
  } catch {
    log('beeper', 'login cancel failed', { bridge: s.bridgeID });
  }
}

/** Forgets a session, cancelled upstream unless it ended there. */
async function drop(s: Session): Promise<void> {
  s.closed = true;
  sessions.delete(s.id);
  if ((terminal(s.state) && !s.dangling) || s.gone) return;
  await cancelUpstream(s);
}

/**
 * A failure seen here only (beeper-server did not say the session ended): the session's state, and its upstream
 * session cancelled at once, so that nothing is left waiting on the bridge (a new code would open a second session).
 */
function failHere(s: Session, error: { code: string; message?: string }): void {
  s.state = { id: s.id, target: s.bridgeID, status: 'failed', error };
  s.dangling = true;
  void cancelUpstream(s);
}

function ended(s: Session): void {
  log('beeper', 'login ended', { bridge: s.bridgeID, status: s.state.status, ...(s.state.error ? { code: s.state.error.code } : {}) });
  if (s.state.status !== 'complete') return;
  if (s.state.accountID) noteAccounts([s.state.accountID]);
  // The bridges and their logins changed: read again (a bridge no longer lost).
  bridgesCache = undefined;
  loginsCache.clear();
}

/** The long wait of a display_and_wait step, in the background: its answers become the session's state. */
async function waitOn(s: Session): Promise<void> {
  if (s.waiting) return;
  s.waiting = true;
  try {
    for (let i = 0; i < MAX_WAITS && !s.closed; i++) {
      const step = s.state.step;
      if (s.state.status !== 'waiting_for_display' || step?.type !== 'display_and_wait') break;
      const was = s.state;
      try {
        const up = await api().post(`${sessionPath(s)}/steps/${enc(step.stepID)}`, { body: { type: 'display_and_wait' }, timeout: WAIT_TIMEOUT_MS });
        if (s.closed) return;
        s.state = stateOf(s, up);
      } catch (e) {
        if (s.closed) return;
        if (!lostConnection(e)) failHere(s, failureOf(e));
        // A lost connection: beeper-server may have restarted, the sign-in done or not; asked again.
        else if ((await verify(s, was, failureOf(e), true)) === 'resume') continue;
        if (s.closed) return;
      }
      // A refreshed code keeps waiting; anything else (a form, done, failed) is the page's.
      if (terminal(s.state)) ended(s);
    }
    // MAX_WAITS codes shown and still one to show: given up (expired, the page offers a new code), not left waiting
    // with no call on beeper-server to hear of a scan.
    if (!s.closed && s.state.status === 'waiting_for_display' && s.state.step?.type === 'display_and_wait') {
      failHere(s, { code: 'expired' });
      ended(s);
    }
  } finally {
    s.waiting = false;
  }
}

function follow(s: Session): void {
  if (terminal(s.state)) return ended(s);
  if (s.state.status === 'waiting_for_display' && s.state.step?.type === 'display_and_wait') void waitOn(s);
}

function live(id: string): Session {
  const s = sessions.get(id);
  if (!s) throw new ConnectorError(404, 'no_login');
  if (s.expires < Date.now()) {
    void drop(s);
    throw new ConnectorError(404, 'no_login');
  }
  return s;
}

export const login: LoginSupport = {
  async targets() {
    // A local bridge listing no account: the accounts of it beeper-server listed before are lost (lostBridges).
    const known = knownAccountIDs();
    return (await bridges()).map((b) => {
      const t = targetOf(b);
      const lost = isLost(b, known);
      return lost.length ? { ...t, lostAccountIDs: lost } : t;
    });
  },

  async start({ target, accountID, flowID }) {
    // The account is reconnected in place only while beeper-server still lists it; one it lost gets a new login on
    // the same bridge.
    const all: unknown = accountID ? await api().get('/v1/accounts') : undefined;
    const listed = Array.isArray(all) ? (all as Account[]).find((a) => a?.accountID === accountID) : undefined;
    const bridgeID = target ?? str(obj(listed?.bridge).id) ?? (accountID ? bridgeOfAccount(accountID) : undefined);
    if (!bridgeID || !BRIDGE_ID.test(bridgeID)) throw new ConnectorError(404, 'no_target');
    for (const s of sessions.values()) if (s.bridgeID === bridgeID) await drop(s);
    // The bridge's accounts now: what a lost connection's check compares with (best effort).
    const before = all !== undefined ? accountsOn(all, bridgeID) : await api().get('/v1/accounts').then((l) => accountsOn(l, bridgeID), () => undefined);
    const up = obj(
      await api().post(`/v1/bridges/${enc(bridgeID)}/login-sessions`, {
        body: { ...(flowID ? { flowID } : {}), ...(listed ? { accountID } : {}) },
        timeout: SUBMIT_TIMEOUT_MS,
      }),
    );
    const upstreamID = str(up.loginSessionID);
    if (!upstreamID) throw new ConnectorError(502, 'bad_login');
    const s: Session = { id: randomUUID(), bridgeID, upstreamID, state: { id: '', target: bridgeID, status: 'failed' }, expires: Date.now() + SESSION_TTL_MS, waiting: false, closed: false, resumes: 0, ...(before ? { before } : {}), ...(accountID ? { accountID } : {}) };
    s.state = stateOf(s, up);
    sessions.set(s.id, s);
    sweeper ??= setInterval(sweep, 60_000).unref();
    log('beeper', 'login started', { bridge: bridgeID, reconnect: !!listed, status: s.state.status, step: s.state.step?.type ?? 'none' });
    follow(s);
    return s.state;
  },

  async state(id) {
    return live(id).state;
  },

  async submit(id, stepID, fields) {
    const s = live(id);
    if (s.state.step?.type !== 'user_input' || s.state.step.stepID !== stepID || s.waiting) throw new ConnectorError(409, 'bad_step');
    const was = s.state;
    try {
      s.state = stateOf(s, await api().post(`${sessionPath(s)}/steps/${enc(stepID)}`, { body: { type: 'user_input', fields }, timeout: SUBMIT_TIMEOUT_MS }));
    } catch (e) {
      // A refused value (400/422) leaves the form as it was, for another try; a lost connection is checked in the
      // background (the page sees `verifying` meanwhile); anything else ends the session.
      if (e instanceof APIError && (e.status === 400 || e.status === 422)) throw new ConnectorError(422, failureOf(e).code);
      if (!lostConnection(e)) failHere(s, failureOf(e));
      else {
        void verify(s, was, failureOf(e), false).then(() => !s.closed && follow(s));
        log('beeper', 'login step', { bridge: s.bridgeID, status: s.state.status, step: 'none', verifying: true });
        return s.state;
      }
    }
    log('beeper', 'login step', { bridge: s.bridgeID, status: s.state.status, step: s.state.step?.type ?? 'none' });
    follow(s);
    return s.state;
  },

  async cancel(id) {
    const s = sessions.get(id);
    if (s) await drop(s);
  },
};

/** Stop: every session under way cancelled upstream (best effort), the caches dropped. */
export async function stopLogins(): Promise<void> {
  clearInterval(sweeper);
  sweeper = undefined;
  await Promise.allSettled([...sessions.values()].map(drop));
  bridgesCache = undefined;
  bridgesGood = undefined;
  loginsCache.clear();
}

/** Tests: forgets everything without calling upstream. */
export function resetLoginsForTests(): void {
  clearInterval(sweeper);
  sweeper = undefined;
  for (const s of sessions.values()) s.closed = true;
  sessions.clear();
  bridgesCache = undefined;
  bridgesGood = undefined;
  loginsCache.clear();
}

/** Tests: how long a lost connection is checked, and its backoff (all back to their defaults first). */
export function setLoginTimingForTests(t: Partial<typeof TIMING> = {}): void {
  Object.assign(timing, TIMING, t);
}

/** Tests: the bridges and logins read `ms` ago (a TTL run out, the fallback still within STALE_MS or not). */
export function ageLoginCachesForTests(ms: number): void {
  bridgesCache = undefined;
  if (bridgesGood) bridgesGood.at -= ms;
  for (const c of loginsCache.values()) c.at -= ms;
}
