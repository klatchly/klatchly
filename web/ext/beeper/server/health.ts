import { BEEPER_IDENTITY, dataPath, log, pick, readPrivateJson, setupClient, writeIdentity, writePrivateJson, type BrowserFrame, type Payload, type SetupReply } from '#core/sdk.js';
import { beeperStatusText } from '../locales/index.js';
import type { Health, StatusReply } from '../shapes.js';
import { currentToken, dataRecord, inAppSetup, onUnauthorized, reloadToken, setBlocked, tokenCandidates, tokenFilesChanged, upstreamUrl, type TokenCandidate } from './upstream.js';

// Is beeper-server signed in, with a token we hold? Checked with GET /v1/app/setup (public before a sign-in, with the
// token after): every 5 minutes while all is well, every 45 s otherwise, and at once when a call or the socket's
// handshake is refused with 401 (upstream.ts onUnauthorized). What it finds:
//   ready, syncing (initializing / needs-first-sync), needs-verification (also needs-cross-signing-setup),
//   needs-secrets: the token is accepted, the state says what is left;
//   signed-out: no token is accepted and beeper-server waits for a sign-in (needs-login): anyone on the Compose
//     network could sign it in now, to any account, which is why it is shouted about;
//   token-rejected: beeper-server is signed in, but not with a token we hold;
//   down: not reachable.
// The token in use follows: the first one beeper-server accepts, the data token first (upstream.ts). While signed out
// or rejected, calls answer 502 beeper_signed_out at once and the persistent socket waits for the next change instead
// of reconnecting blindly (events.ts follows onHealthChange).
//
// While ready, the account and device are kept in data/beeper-identity.json (0600): the in-app sign-in refuses to use
// a token of another account (setup.ts). Being unwell for ~3 minutes pushes one alert to every device, a reminder
// every 24 h while it lasts, one "back to normal" when it is ready again (data/beeper-health.json: a restart does not
// alert again). The browsers get a 'beeper.status' frame at each change.

export type { Health, StatusReply } from '../shapes.js';

/** States where the token works but beeper-server is not ready yet, by its setup state. */
const SETUP_HEALTH: Readonly<Record<string, Health>> = {
  ready: 'ready',
  initializing: 'syncing',
  'needs-first-sync': 'syncing',
  'needs-cross-signing-setup': 'needs-verification',
  'needs-verification': 'needs-verification',
  'needs-secrets': 'needs-secrets',
  'needs-login': 'signed-out',
};

/** States calls are refused in (no token works). */
export const isBlocked = (h: Health): boolean => h === 'signed-out' || h === 'token-rejected';
/** States that alert the devices once they last (syncing is on its way; unknown says nothing). */
export const isUnwell = (h: Health): boolean => h === 'signed-out' || h === 'token-rejected' || h === 'needs-verification' || h === 'needs-secrets' || h === 'down';

export interface Identity {
  userID: string;
  deviceID: string;
  homeserver: string;
  since: string;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** What one check found: the health, the setup reply it read (null: none), and the token that was accepted. */
export interface Classified {
  health: Health;
  setup: Json | null;
  accepted: TokenCandidate | null;
}

export const setup = () => setupClient(upstreamUrl(), { timeoutMs: 10_000 });

const fromSetup = (r: SetupReply): Health => SETUP_HEALTH[str(r.json.state)] ?? 'syncing';

/**
 * One check: the token in use first, then the others in order (data first) when it is refused; without any token
 * accepted, the public setup state says signed-out (needs-login) or token-rejected (it wants a token: 401).
 */
export async function classify(candidates: readonly TokenCandidate[]): Promise<Classified> {
  const c = setup();
  try {
    for (const t of candidates) {
      const r = await c.call('GET', '/v1/app/setup', undefined, t.token);
      if (r.status === 200) return { health: fromSetup(r), setup: r.json, accepted: t };
      if (r.status !== 401 && r.status !== 403) return { health: 'down', setup: null, accepted: null };
    }
    const anon = await c.call('GET', '/v1/app/setup');
    if (anon.status === 200) return { health: str(anon.json.state) === 'needs-login' ? 'signed-out' : 'token-rejected', setup: anon.json, accepted: null };
    if (anon.status === 401 || anon.status === 403) return { health: 'token-rejected', setup: null, accepted: null };
    return { health: 'down', setup: null, accepted: null };
  } catch {
    return { health: 'down', setup: null, accepted: null };
  }
}

// ── Kept in the data volume ──

const identityFile = () => dataPath(BEEPER_IDENTITY);
const HEALTH_FILE = 'beeper-health.json';

function readJson(name: string): Json | null {
  try {
    const v = readPrivateJson(name);
    return v === undefined ? null : obj(v);
  } catch {
    return null;
  }
}
function writeJson(name: string, v: unknown): void {
  try {
    writePrivateJson(name, v);
  } catch {
    log('beeper', 'state not saved', { file: name });
  }
}

/** The account and device beeper-server was last seen ready with (null: never). */
export function readIdentity(): Identity | null {
  const v = readJson(BEEPER_IDENTITY);
  if (!v || !str(v.userID)) return null;
  return { userID: str(v.userID), deviceID: str(v.deviceID), homeserver: str(v.homeserver), since: str(v.since) };
}

/** Records the expected account (the in-app sign-in's first one on a new install, or seeded below). */
export function recordIdentity(id: { userID: string; deviceID?: string; homeserver?: string }, why: string): void {
  try {
    writeIdentity(identityFile(), id);
    log('beeper', 'identity saved', { user: id.userID, device: id.deviceID || '?', from: why });
  } catch {
    log('beeper', 'state not saved', { file: BEEPER_IDENTITY });
  }
}

/**
 * The account a sign-in must be for: the one recorded, or else the data token's (written with its account by the
 * in-app sign-in or cli.js beeper signin --data), recorded then. Null: none known.
 */
export function expectedIdentity(): Identity | null {
  const known = readIdentity();
  if (known) return known;
  const rec = dataRecord();
  if (!rec?.userID) return null;
  recordIdentity({ userID: rec.userID, deviceID: rec.deviceID }, 'data-record');
  return readIdentity();
}

// Accounts already alerted as unexpected (this process): one alert each.
const unexpectedAlerted = new Set<string>();

/**
 * What a check read WITH a token beeper-server accepted says of the account: none recorded yet, it is recorded (in any
 * state: matrix.userID is there before ready); the same, its device and homeserver follow; ANOTHER one never replaces
 * it here (only the terminal does: signin --data, accept-pending, forget-token, reset-identity): logged and alerted.
 */
function noteIdentity(setupJson: Json, onUnexpected: (user: string, expected: string) => void): void {
  const m = obj(setupJson.matrix);
  const userID = str(m.userID);
  if (!userID) return;
  const before = expectedIdentity();
  if (!before) return recordIdentity({ userID, deviceID: str(m.deviceID), homeserver: str(m.homeserver) }, 'token-in-use');
  if (before.userID !== userID) {
    if (unexpectedAlerted.has(userID)) return;
    unexpectedAlerted.add(userID);
    log('beeper', 'token in use is ANOTHER account: expected account kept', { user: userID, expected: before.userID });
    onUnexpected(userID, before.userID);
    return;
  }
  if (str(setupJson.state) !== 'ready' || (before.deviceID === str(m.deviceID) && before.homeserver === str(m.homeserver))) return;
  recordIdentity({ userID, deviceID: str(m.deviceID), homeserver: str(m.homeserver) }, 'ready');
}

// ── Alerts ──

/** What the alerts remember (beeper-health.json). */
export interface AlertState {
  state: Health;
  /** Since when it is in this state (ms). */
  since: number;
  /** This state was alerted. */
  stateAlerted?: boolean;
  /** An alert went out since it was last ready (kept through other unwell states and 'syncing'): "back to normal" is due. */
  spellAlerted?: boolean;
  /** The last alert or reminder (ms), kept across a short 'ready' (ALERT_GAP_MS). */
  lastSentAt?: number;
}

export const ALERT_AFTER_MS = 3 * 60_000;
export const REMIND_EVERY_MS = 24 * 3600_000;
/** A new spell (after a 'ready') alerts only this long after the last alert or reminder. */
export const ALERT_GAP_MS = 15 * 60_000;

export type AlertKind = 'alert' | 'reminder' | 'recovered';

/** The next alert state, and the push to send if any (pure: the tests drive it). */
export function nextAlert(prev: AlertState | undefined, h: Health, now: number): { next: AlertState; push?: AlertKind } {
  if (h === 'unknown') return { next: prev ?? { state: h, since: now } };
  const same = prev?.state === h;
  const since = same ? prev!.since : now;
  const kept = prev?.lastSentAt !== undefined ? { lastSentAt: prev.lastSentAt } : {};
  if (h === 'ready') return { next: { state: h, since, ...kept }, ...(prev?.spellAlerted ? { push: 'recovered' as const } : {}) };
  const next: AlertState = { state: h, since, ...kept };
  if (prev?.spellAlerted) next.spellAlerted = true;
  if (h === 'syncing') return { next };
  // A spell already alerted stays quiet whatever its states (signed out, beeper-server restarting: down, verifying…),
  // but for a reminder every 24 h.
  if (prev?.spellAlerted) {
    if (same && prev.stateAlerted) next.stateAlerted = true;
    if (now - (prev.lastSentAt ?? 0) >= REMIND_EVERY_MS) {
      next.lastSentAt = now;
      return { next, push: 'reminder' };
    }
    return { next };
  }
  if (now - since >= ALERT_AFTER_MS && (next.lastSentAt === undefined || now - next.lastSentAt >= ALERT_GAP_MS)) {
    next.stateAlerted = true;
    next.spellAlerted = true;
    next.lastSentAt = now;
    return { next, push: 'alert' };
  }
  return { next };
}

function readAlert(): AlertState | undefined {
  const v = readJson(HEALTH_FILE);
  if (!v || typeof v.state !== 'string' || typeof v.since !== 'number') return undefined;
  return {
    state: v.state as Health,
    since: v.since,
    ...(v.stateAlerted === true ? { stateAlerted: true } : {}),
    ...(v.spellAlerted === true ? { spellAlerted: true } : {}),
    ...(typeof v.lastSentAt === 'number' ? { lastSentAt: v.lastSentAt } : {}),
  };
}

// ── The monitor ──

export const PROBE_HEALTHY_MS = 5 * 60_000;
export const PROBE_UNWELL_MS = 45_000;
/** While it is on its way (syncing, a device to verify, secrets): recovery shows within seconds, page open or not. */
export const PROBE_SETUP_MS = 10_000;
/** The token files are looked at (a stat, nothing sent) this often: a token changed from the terminal is used soon. */
export const FILES_CHECK_MS = 30_000;
const SETUP_STATES: ReadonlySet<Health> = new Set(['syncing', 'needs-verification', 'needs-secrets']);
/** A 401 asks for a check at once, but not more often than this. */
const KICK_GAP_MS = 3000;

type Push = (payload: (sub: { lang?: string; sessionHash: string }) => Payload | null) => Promise<unknown>;

class Monitor {
  health: Health = 'unknown';
  since = Date.now();
  lastSetup: Json | null = null;
  lastProbe = 0;
  private timer?: NodeJS.Timeout;
  private files?: NodeJS.Timeout;
  private running = false;
  private inflight?: Promise<Health>;
  private again?: Promise<Health>;
  private lastKick = 0;
  private listeners = new Set<(h: Health, before: Health) => void>();
  private push?: Push;
  private toBrowsers?: (f: BrowserFrame) => void;
  private offUnauthorized?: () => void;
  otherAccount: (() => string | undefined) = () => undefined;

  start(push: Push, toBrowsers: (f: BrowserFrame) => void): void {
    this.running = true;
    this.push = push;
    this.toBrowsers = toBrowsers;
    this.offUnauthorized ??= onUnauthorized(() => this.kick());
    clearInterval(this.files);
    this.files = setInterval(() => this.checkFiles(), FILES_CHECK_MS).unref();
    void this.probe();
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    clearInterval(this.files);
    this.offUnauthorized?.();
    this.offUnauthorized = undefined;
    this.push = undefined;
    this.toBrowsers = undefined;
  }

  /** The token files changed (from the terminal): a check now, with them. A stat only otherwise. */
  checkFiles(): Promise<Health> | undefined {
    return tokenFilesChanged() ? this.probe(true) : undefined;
  }

  onChange(f: (h: Health, before: Health) => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  /** A check soon (a 401 was seen): at once, unless one ran a moment ago. */
  kick(): void {
    if (!this.running) return;
    const now = Date.now();
    if (now - this.lastKick < KICK_GAP_MS) return;
    this.lastKick = now;
    void this.probe();
  }

  /**
   * One check now (one at a time: a second caller waits for the one running). `fresh`: what changed since the one
   * running started (a new token) must be seen: another check after it.
   */
  probe(fresh = false): Promise<Health> {
    if (fresh && this.inflight) return (this.again ??= this.inflight.then(() => ((this.again = undefined), this.probe())));
    this.inflight ??= this.run().finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  private async run(): Promise<Health> {
    // The token in use first, then the others: read again when the files changed, or when it was refused.
    const inUse = currentToken();
    const all = tokenCandidates();
    const order = tokenFilesChanged() || !inUse ? all : [inUse, ...all.filter((t) => t.token !== inUse.token)];
    const r = await classify(order);
    this.lastProbe = Date.now();
    if (r.accepted) reloadToken(r.accepted);
    else if (tokenFilesChanged()) reloadToken();
    this.apply(r.health, r.setup, !!r.accepted);
    return r.health;
  }

  /** What a check found (or a setup reply read by setup.ts with the token in use). */
  apply(h: Health, setupJson: Json | null, accepted = false): void {
    this.lastSetup = setupJson;
    // Only what a token we hold reads tells the account (the public reply of a server signed in elsewhere does not).
    if (accepted && setupJson) noteIdentity(setupJson, (user, expected) => this.notify((t) => t.unexpectedAccount(user, expected), 'beeper-account'));
    const before = this.health;
    if (h !== before) {
      this.health = h;
      this.since = Date.now();
      log('beeper', 'health', { state: h, was: before });
      this.toBrowsers?.({ type: 'beeper.status', state: h });
      for (const f of this.listeners) {
        try {
          f(h, before);
        } catch {
          log('beeper', 'health listener failed');
        }
      }
    }
    this.alerts(h);
    this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.running) return;
    const ms = this.health === 'ready' ? PROBE_HEALTHY_MS : SETUP_STATES.has(this.health) ? PROBE_SETUP_MS : PROBE_UNWELL_MS;
    this.timer = setTimeout(() => void this.probe(), ms).unref();
  }

  private alerts(h: Health): void {
    if (!this.push) return;
    const prev = readAlert();
    const { next, push } = nextAlert(prev, h, Date.now());
    if (!prev || JSON.stringify(prev) !== JSON.stringify(next)) writeJson(HEALTH_FILE, next);
    if (!push) return;
    log('beeper', 'health push', { kind: push, state: h });
    this.notify((t) => (push === 'recovered' ? t.recovered : (push === 'reminder' ? t.reminderPrefix : '') + t.unwell[h as keyof typeof t.unwell]), 'beeper-health');
  }

  /** A push to every device, in each one's language. */
  private notify(text: (t: (typeof beeperStatusText)[string]['push']) => string, tag: string): void {
    void this.push?.((sub) => {
      const t = pick(beeperStatusText, sub.lang).push;
      return { title: t.title, body: text(t), tag, url: PUSH_URL };
    })?.catch(() => log('beeper', 'health push failed'));
  }

  status(): StatusReply {
    const tok = currentToken();
    const m = obj(this.lastSetup?.matrix);
    const other = this.otherAccount();
    const ident = expectedIdentity();
    const action: StatusReply['action'] =
      this.health === 'signed-out'
        ? inAppSetup()
          ? 'sign-in'
          : 'terminal'
        : this.health === 'token-rejected'
          ? 'terminal'
          : this.health === 'needs-verification' || this.health === 'needs-secrets'
            ? inAppSetup()
              ? 'verify'
              : 'terminal'
            : this.health === 'syncing'
              ? 'wait'
              : this.health === 'down'
                ? 'check-server'
                : null;
    return {
      state: this.health,
      since: new Date(this.since).toISOString(),
      ...(str(m.userID) ? { userID: str(m.userID) } : {}),
      ...(str(m.deviceID) ? { deviceID: str(m.deviceID) } : {}),
      tokenSource: tok?.source ?? null,
      action: other ? 'terminal' : action,
      ...(ident ? { expectedUserID: ident.userID } : {}),
      ...(other ? { otherAccount: other } : {}),
      inAppSetup: inAppSetup(),
    };
  }
}

/**
 * Where the notifications lead: the chat list, whose banner leads on to Settings → Beeper (the service worker opens
 * chats and spaces only, never a Settings page: client/public/push-sw.js).
 */
export const PUSH_URL = '/';

export const health = new Monitor();
setBlocked(() => isBlocked(health.health));

/** For the tests: the monitor's state as it was at start. */
export function resetHealthForTests(): void {
  health.stop();
  health.health = 'unknown';
  health.lastSetup = null;
  health.lastProbe = 0;
  unexpectedAlerted.clear();
}
