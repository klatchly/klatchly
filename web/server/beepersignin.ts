import { accessSync, constants, existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { writePrivateFileAt } from './private.js';

// Signing beeper-server in to a Beeper account: the public setup routes of the Desktop API (start a request, have
// Beeper e-mail a code, send the code back; the last answer carries the account's access token ONCE). The steps are
// shared by the server's CLI (cli.js beeper signin; the guided wrapper is scripts/beeper-signin.sh, the steps
// docs/beeper-server.md § 4) and the beeper package's in-app sign-in (ext/beeper/server/setup.ts, through the sdk).
// The token is never printed nor logged: only the user id, the device id and the setup state are shown. Those routes
// need no token, which is why beeper-server is never published: only the Compose network reaches it.
//
// Where the token goes: the CLI writes either a new file (mode 0400, never overwritten: the Docker secret mounted at
// KLATCHLY_TOKEN_FILE) or, with --data, the data token of Klatchly's data volume (BEEPER_DATA_TOKEN: a JSON record,
// mode 0600, replaced atomically), which the beeper package prefers and picks up without a restart.

/** The data token's file in Klatchly's data volume (a JSON TokenRecord, mode 0600). */
export const BEEPER_DATA_TOKEN = 'beeper-token.json';
/** A token the in-app sign-in got for ANOTHER account than the expected one: kept, never used by the app. */
export const BEEPER_PENDING_TOKEN = 'beeper-token.pending.json';
/**
 * The account Klatchly expects beeper-server to be signed in to (the same-account guard of the in-app sign-in). The
 * app records it once and never replaces it with another account; the terminal does (writeIdentity: signin --data,
 * accept-pending; forget-token and reset-identity remove it).
 */
export const BEEPER_IDENTITY = 'beeper-identity.json';

/** Writes the expected account (0600, replaced atomically: server/private.ts). */
export function writeIdentity(path: string, id: { userID: string; deviceID?: string; homeserver?: string }): void {
  writePrivateFileAt(path, JSON.stringify({ userID: id.userID, deviceID: id.deviceID ?? '', homeserver: id.homeserver ?? '', since: new Date().toISOString() }));
}

/** What the data token file holds. */
export interface TokenRecord {
  token: string;
  userID: string;
  deviceID: string;
  savedAt: string;
}

/** What the sign-in asks and tells; hidden questions (the code) are read without echo. */
export interface SignInIO {
  ask(question: string, hidden?: boolean): Promise<string>;
  say(line: string): void;
}

export interface SignInOptions {
  /** beeper-server, e.g. http://beeper-server:23373. */
  upstream: string;
  /** The token file to create: it must not exist yet (unless `record`). */
  out: string;
  /** Write a TokenRecord (JSON, 0600, replacing the file atomically) instead of a new bare 0400 file: --data. */
  record?: boolean;
  io: SignInIO;
  fetch?: typeof fetch;
  /** Per request (default 30 s; the code step waits on Beeper's servers). */
  timeoutMs?: number;
  /** How many codes may be typed before giving up (default 3). */
  attempts?: number;
}

export interface SignedIn {
  userID: string;
  deviceID: string;
  state: string;
}

/** A refusal with what to do about it; nothing secret in either. */
export class SignInError extends Error {
  constructor(
    message: string,
    readonly hint: string,
    /** Machine-readable, for the in-app routes. */
    readonly code = 'sign_in_failed',
  ) {
    super(message);
  }
}

const NOT_REACHED =
  'Start beeper-server first (docker compose up -d beeper-server; docker compose ps shows it healthy), and run this ' +
  'on its Compose network (scripts/beeper-signin.sh does).';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export interface SetupReply {
  status: number;
  json: Json;
}

/** The setup routes of one beeper-server: one call (JSON in and out), errors as SignInError (not reachable). */
export interface SetupClient {
  readonly base: string;
  call(method: 'GET' | 'POST', path: string, body?: Json, token?: string): Promise<SetupReply>;
}

export function setupClient(upstream: string, opts: { fetch?: typeof fetch; timeoutMs?: number } = {}): SetupClient {
  const doFetch = opts.fetch ?? fetch;
  const base = upstream.replace(/\/+$/, '');
  const timeoutMs = opts.timeoutMs ?? 30_000;
  return {
    base,
    async call(method, path, body, token) {
      let res: Response;
      try {
        res = await doFetch(base + path, {
          method,
          headers: {
            ...(body ? { 'content-type': 'application/json' } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        const cause = obj((e as { cause?: unknown }).cause);
        const why = str(cause.code) || (e instanceof Error ? e.name : 'error');
        throw new SignInError(`beeper-server is not reachable at ${base} (${why})`, NOT_REACHED, 'unreachable');
      }
      const text = await res.text();
      let json: Json = {};
      try {
        json = obj(text ? JSON.parse(text) : {});
      } catch {
        // Not JSON: the status says enough.
      }
      return { status: res.status, json };
    },
  };
}

/** A refusal's own words (its code and message: never a token, the setup routes return none on failure). */
export function said(r: SetupReply): string {
  const code = str(r.json.code);
  const message = str(r.json.message).slice(0, 200).replace(/[\u0000-\u001f\u007f]/g, ' ');
  return `HTTP ${r.status}${code ? ` ${code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64)}` : ''}${message ? `: ${message}` : ''}`;
}

/** 1. Is it waiting for a sign-in? Before one, GET /v1/app/setup is public; after, it wants the token (401). */
export async function checkNeedsLogin(c: SetupClient): Promise<void> {
  const setup = await c.call('GET', '/v1/app/setup');
  if (setup.status === 401 || setup.status === 403) {
    throw new SignInError(
      'beeper-server is already signed in to an account',
      'Its token was returned once, at that sign-in. If it is lost, sign in again from an empty data volume ' +
        '(docs/beeper-server.md § 4: a new device; remove the old one in Beeper → Settings → Devices).',
      'already_signed_in',
    );
  }
  if (setup.status !== 200) throw new SignInError(`beeper-server answered ${said(setup)}`, NOT_REACHED, 'unreachable');
  const state = str(setup.json.state);
  if (state !== 'needs-login') {
    throw new SignInError(
      `beeper-server is not waiting for a sign-in (state ${state || 'unknown'})`,
      'Only a beeper-server that is signed out (state needs-login: never signed in, or its session was lost) can be signed in here.',
      'not_signed_out',
    );
  }
}

/** 2a. A setup request; refused when Beeper offers no sign-in by e-mail code. */
export async function startSignIn(c: SetupClient): Promise<{ requestID: string }> {
  const start = await c.call('POST', '/v1/app/setup/start');
  const requestID = str(start.json.setupRequestID);
  if (start.status !== 200 || !requestID) {
    throw new SignInError(`could not start the sign-in: ${said(start)}`, 'Try again in a minute; Beeper may be rate-limiting.', start.status === 429 ? 'rate_limited' : 'start_failed');
  }
  const methods = Array.isArray(start.json.signInMethods) ? start.json.signInMethods.filter((m): m is string => typeof m === 'string') : [];
  if (methods.length && !methods.includes('email')) {
    throw new SignInError(
      `Beeper offers no sign-in by e-mail code here (methods: ${methods.map((m) => m.replace(/[^a-z0-9_-]/gi, '').slice(0, 32)).join(', ')})`,
      'Sign in with the official Beeper CLI or app instead (docs/beeper-server.md § 4).',
      'no_email_method',
    );
  }
  return { requestID };
}

export const isEmail = (v: string): boolean => v.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(v);

/** An address as it may be shown or logged: its first letter and its domain (e***@example.com). */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***@${email.slice(at + 1)}`;
}

/** 2b. Beeper e-mails a code. */
export async function requestCode(c: SetupClient, requestID: string, email: string): Promise<void> {
  if (!isEmail(email)) throw new SignInError('that is not an e-mail address', 'Run the command again.', 'bad_email');
  const sent = await c.call('POST', '/v1/app/setup/email', { setupRequestID: requestID, email });
  if (sent.status !== 204 && sent.status !== 200) {
    throw new SignInError(`Beeper did not send a code: ${said(sent)}`, 'Check the address and run the command again.', sent.status === 429 ? 'rate_limited' : 'email_failed');
  }
}

/** What a code gets: the token (once), or a refusal (the code may be typed again). */
export type CodeOutcome = { kind: 'token'; token: string; userID: string; deviceID: string; state: string } | { kind: 'rejected'; said: string; retry: boolean };

/** 3. The code; the answer holds the token, once. Throws when there is no account for the address. */
export async function submitCode(c: SetupClient, requestID: string, code: string): Promise<CodeOutcome> {
  const r = await c.call('POST', '/v1/app/setup/response', { setupRequestID: requestID, response: code });
  if (r.status === 200 && r.json.registrationRequired === true) {
    throw new SignInError(
      'there is no Beeper account for this address',
      'Create the account in the official Beeper app (it asks you to accept Beeper’s terms), then run this command again. Nothing was written.',
      'registration_required',
    );
  }
  const matrix = obj(r.json.matrix);
  const token = str(matrix.accessToken);
  if (r.status === 200 && token) {
    if (/\s/.test(token) || token.length > 4096) throw new SignInError('beeper-server returned a malformed token; nothing was written', 'Report it; sign in again.', 'bad_token');
    return { kind: 'token', token, userID: str(matrix.userID), deviceID: str(matrix.deviceID), state: str(obj(r.json.session).state) };
  }
  return { kind: 'rejected', said: said(r), retry: r.status < 500 };
}

/** The setup state read with a token (after a sign-in), or '' when it is not accepted. */
export async function stateWith(c: SetupClient, token: string): Promise<{ state: string; said?: string }> {
  const check = await c.call('GET', '/v1/app/setup', undefined, token);
  return check.status === 200 && str(check.json.state) ? { state: str(check.json.state) } : { state: '', said: said(check) };
}

/** Writes a TokenRecord: 0600, replaced atomically (server/private.ts), the same JSON as ever (no line end). */
export function writeTokenRecord(path: string, record: Omit<TokenRecord, 'savedAt'>): void {
  const full: TokenRecord = { ...record, savedAt: new Date().toISOString() };
  writePrivateFileAt(path, JSON.stringify(full));
}

/** Reads a TokenRecord (null: absent, unreadable or malformed). */
export function parseTokenRecord(raw: string): TokenRecord | null {
  try {
    const v = obj(JSON.parse(raw));
    const token = str(v.token).trim();
    if (!token || /\s/.test(token)) return null;
    return { token, userID: str(v.userID), deviceID: str(v.deviceID), savedAt: str(v.savedAt) };
  } catch {
    return null;
  }
}

/** The CLI's sign-in: the steps above, asked in a terminal, the token written to `out`. */
export async function beeperSignIn(o: SignInOptions): Promise<SignedIn> {
  const { io } = o;
  const c = setupClient(o.upstream, { fetch: o.fetch, timeoutMs: o.timeoutMs });

  // The file first: refuse before anything reaches Beeper, rather than lose a token returned only once.
  if (!o.record && existsSync(o.out)) {
    throw new SignInError(
      `${o.out} already exists: it is never overwritten`,
      'Move the old token file away first if you really mean to sign in again (scripts/beeper-signin.sh asks, then keeps it as a .replaced copy).',
    );
  }
  try {
    accessSync(dirname(o.out), constants.W_OK);
  } catch {
    throw new SignInError(`cannot write in ${dirname(o.out)}`, 'The directory of the token file must exist and be writable by the uid running this command.');
  }

  await checkNeedsLogin(c);
  const { requestID } = await startSignIn(c);
  const email = (await io.ask('E-mail address of your Beeper account: ')).trim();
  await requestCode(c, requestID, email);
  io.say(`Beeper sent a sign-in code to ${email}.`);

  // The code (typed without echo); the answer holds the token, once.
  const attempts = o.attempts ?? 3;
  for (let attempt = 1; ; attempt++) {
    const code = (await io.ask('Code from the e-mail (not shown): ', true)).trim();
    if (!code) throw new SignInError('no code typed', 'Run the command again when you have the e-mail.');
    const r = await submitCode(c, requestID, code);
    if (r.kind === 'token') {
      try {
        if (o.record) writeTokenRecord(o.out, { token: r.token, userID: r.userID, deviceID: r.deviceID });
        else writeFileSync(o.out, r.token, { flag: 'wx', mode: 0o400 });
      } catch (e) {
        throw new SignInError(
          `could not write ${o.out} (${(e as NodeJS.ErrnoException).code ?? 'error'})`,
          'beeper-server is now signed in, but its token is lost: it is signed out again only if its session is lost; sign in again from an empty data volume (docs/beeper-server.md § 4).',
        );
      }
      const signed: SignedIn = { userID: r.userID, deviceID: r.deviceID, state: r.state };
      // The token works: the setup state now wants it.
      const check = await stateWith(c, r.token);
      if (check.state) signed.state = check.state;
      else io.say(`Note: the token was written, but checking it returned ${check.said}.`);
      return signed;
    }
    if (!r.retry || attempt >= attempts) {
      throw new SignInError(`the code was not accepted: ${r.said}`, 'Run the command again to get a new code. Nothing was written.');
    }
    io.say(`Not accepted (${r.said}). Check the code and type it again.`);
  }
}

/** The terminal: questions on stdout, the code read without echo. */
export function terminalIO(): SignInIO & { close(): void } {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY === true });
  // readline echoes what is typed through _writeToOutput: muted while a hidden answer is typed.
  const out = rl as unknown as { _writeToOutput: (s: string) => void };
  const write = out._writeToOutput.bind(rl);
  let muted = false;
  out._writeToOutput = (s: string) => {
    if (!muted || s.includes('\n')) write(muted ? '\n' : s);
  };
  return {
    ask: (question, hidden = false) =>
      new Promise((ok) => {
        rl.question(question, (answer) => {
          muted = false;
          ok(answer);
        });
        muted = hidden;
      }),
    say: (line) => process.stdout.write(`${line}\n`),
    close: () => rl.close(),
  };
}
