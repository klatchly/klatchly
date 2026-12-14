import { statSync } from 'node:fs';
import BeeperDesktop, { APIError } from '@beeper/desktop-api';
import { BEEPER_DATA_TOKEN, ConnectorError, dataPath, log, parseTokenRecord, readPrivateJson, readSecretFile, type Failure, type TokenRecord } from '#core/sdk.js';

// The Desktop API (beeper-server): where it is (KLATCHLY_UPSTREAM, never published) and its token. The token is the
// account's: it goes in the Authorization header of calls made here, never anywhere else (no response, log or
// browser frame carries it).
//
// Two places may hold a token, read by path whenever they change (reloadToken), never cached for good:
// - 'data': the data token of Klatchly's data volume (beeper-token.json: written by the in-app sign-in, setup.ts, or
//   by cli.js beeper signin --data; mode 0600);
// - 'secret': the mounted token file (KLATCHLY_TOKEN_FILE, default the beeper_token Docker secret).
// The one used is the first beeper-server accepts, the data token first (health.ts tries them in that order when the
// one in use is refused). Changing it resets the API client and tells the listeners (onTokenChange: the sockets
// reconnect with it). While beeper-server is known to be signed out (health.ts), or no token exists, a call answers
// 502 beeper_signed_out at once instead of reaching it (never 401/403 to the browser).

const DEFAULT_UPSTREAM = 'http://beeper-server:23373';
const DEFAULT_TOKEN_FILE = '/run/secrets/beeper_token';

let base: string | undefined;
/** Base URL of the Desktop API, without a trailing slash. */
export const upstreamUrl = (): string => (base ??= (process.env.KLATCHLY_UPSTREAM || DEFAULT_UPSTREAM).replace(/\/+$/, ''));
/** Its WebSocket (live events). */
export const upstreamWs = (): string => upstreamUrl().replace(/^http/, 'ws') + '/v1/ws';

export type TokenSource = 'data' | 'secret';
export interface TokenCandidate {
  source: TokenSource;
  token: string;
}

/** Whether the in-app sign-in and verification routes are on (KLATCHLY_BEEPER_INAPP_SETUP, default on; 0 turns them off). */
export const inAppSetup = (): boolean => process.env.KLATCHLY_BEEPER_INAPP_SETUP !== '0';

const secretFile = (): string => process.env.KLATCHLY_TOKEN_FILE || DEFAULT_TOKEN_FILE;
const dataFile = (): string => dataPath(BEEPER_DATA_TOKEN);

function readSecret(): string | null {
  try {
    const t = readSecretFile(secretFile());
    return t && !/\s/.test(t) ? t : null;
  } catch {
    return null;
  }
}

/** A record file of the data volume, read through the sdk's private files (null: absent, unreadable, malformed). */
export function readTokenRecord(name: string): TokenRecord | null {
  try {
    return readPrivateJson(name, (v) => parseTokenRecord(JSON.stringify(v)) ?? undefined) ?? null;
  } catch {
    return null;
  }
}

/** The data token's record (its token and the account it is for), or null. */
export const dataRecord = (): TokenRecord | null => readTokenRecord(BEEPER_DATA_TOKEN);
const readData = (): string | null => dataRecord()?.token ?? null;

/** The tokens there are now, in the order to try them (the data token first; one token found twice, once). */
export function tokenCandidates(): TokenCandidate[] {
  const out: TokenCandidate[] = [];
  const data = readData();
  const secret = readSecret();
  if (data) out.push({ source: 'data', token: data });
  if (secret && secret !== data) out.push({ source: 'secret', token: secret });
  return out;
}

const stamp = (f: string): string => {
  try {
    const s = statSync(f);
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch {
    return '-';
  }
};
/** What the token files look like now: a change means they are read again. */
export const filesStamp = (): string => `${stamp(dataFile())}|${stamp(secretFile())}`;

let current: TokenCandidate | null | undefined;
let currentStamp = '';
const tokenListeners = new Set<() => void>();

/** Called after the token in use changed (another value or source; null: none left). */
export function onTokenChange(f: () => void): () => void {
  tokenListeners.add(f);
  return () => tokenListeners.delete(f);
}

/**
 * Uses this token (health.ts, once beeper-server accepted it, or the in-app sign-in), or the first candidate when none
 * is given: the API client is rebuilt and the listeners told when it changed.
 */
export function reloadToken(use?: TokenCandidate | null): TokenCandidate | null {
  const before = current;
  const next = use === undefined ? (tokenCandidates()[0] ?? null) : use;
  current = next;
  currentStamp = filesStamp();
  if (before !== undefined && before?.token === next?.token && before?.source === next?.source) return next;
  client = undefined;
  if (before !== undefined) {
    log('beeper', 'token in use', { source: next?.source ?? 'none' });
    for (const f of tokenListeners) {
      try {
        f();
      } catch {
        log('beeper', 'token listener failed');
      }
    }
  }
  return next;
}

/** The token in use and where it is from (read at first use; null: none). */
export function currentToken(): TokenCandidate | null {
  if (current === undefined) reloadToken();
  return current ?? null;
}

/** Whether the token files changed since the token in use was chosen. */
export const tokenFilesChanged = (): boolean => current === undefined || filesStamp() !== currentStamp;

// health.ts says whether beeper-server is signed out (no token works): calls then answer at once.
let blocked = (): boolean => false;
export function setBlocked(f: () => boolean): void {
  blocked = f;
}

/** The refusal of a call while signed out: 502, code beeper_signed_out (never 401/403 to the browser). */
export const signedOut = (): ConnectorError => new ConnectorError(502, 'beeper_signed_out');

/** The token for a call (Authorization header), or the beeper_signed_out refusal. */
export function upstreamToken(): string {
  const t = currentToken();
  if (!t || blocked()) throw signedOut();
  return t.token;
}

/**
 * Why the connector cannot run (the package's check): only with the in-app setup turned off AND no token at all. With
 * the setup on, it runs signed out (502 beeper_signed_out) until it is signed in from Settings → Beeper.
 */
export function tokenProblem(): string | null {
  if (inAppSetup() || tokenCandidates().length) return null;
  return 'token file missing or empty (KLATCHLY_TOKEN_FILE), and the in-app sign-in is off (KLATCHLY_BEEPER_INAPP_SETUP=0)';
}

// A 401 from beeper-server on any call (the token was refused: signed out, device removed): health.ts checks at once.
const unauthorized = new Set<() => void>();
export function onUnauthorized(f: () => void): () => void {
  unauthorized.add(f);
  return () => unauthorized.delete(f);
}
export function notifyUnauthorized(): void {
  for (const f of unauthorized) f();
}

/** fetch for the API client: a 401 is reported (notifyUnauthorized), the response passed on as it is. */
const watchedFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  if (res.status === 401) notifyUnauthorized();
  return res;
};

let client: BeeperDesktop | undefined;

/** Typed JSON client for beeper-server. No retries: a retried POST could send a message twice. */
export function api(): BeeperDesktop {
  const token = upstreamToken();
  client ??= new BeeperDesktop({
    baseURL: upstreamUrl(),
    accessToken: token,
    maxRetries: 0,
    timeout: 30_000,
    logLevel: 'off',
    fetch: watchedFetch,
  });
  return client;
}

/** Maps upstream errors to a status safe to return (never 401/403 to the browser). */
export function upstreamStatus(e: unknown): 400 | 404 | 409 | 422 | 429 | 502 | 504 {
  if (e instanceof APIError && typeof e.status === 'number') {
    if ([400, 404, 409, 422, 429].includes(e.status)) return e.status as 400 | 404 | 409 | 422 | 429;
    return 502;
  }
  if (e instanceof Error && e.name === 'APIConnectionTimeoutError') return 504;
  return 502;
}

/**
 * The connector's `failure`: an upstream error's status, plus the API's machine-readable code when it has one
 * (never its message); a 401 is beeper_signed_out. Undefined for errors that are not the Desktop API client's (the
 * core answers 502).
 */
export function upstreamFailure(e: unknown): Failure | undefined {
  if (!(e instanceof APIError) && !(e instanceof Error && e.name === 'APIConnectionTimeoutError')) return undefined;
  if (e instanceof APIError && e.status === 401) return { status: 502, code: 'beeper_signed_out' };
  const raw = e instanceof APIError && e.error && typeof e.error === 'object' ? (e.error as { code?: unknown }).code : undefined;
  const code = typeof raw === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(raw) ? raw : undefined;
  return { status: upstreamStatus(e), ...(code ? { code } : {}) };
}
