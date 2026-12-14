import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';

// A stateful fake beeper-server for the tests of signing in and verifying (test/beepersignin.test.ts, the beeper
// package's setup and health tests): the setup state machine (needs-login → initializing → needs-verification →
// needs-secrets → needs-first-sync → ready), the public setup routes (start, e-mail, code: the token returned once),
// the token checked on every other route (401 otherwise, as beeper-server does), verifications with an emoji
// comparison (SAS), the recovery key, /v1/info, and the WebSocket (/v1/ws) refusing a handshake without the token
// with an HTTP 401. Everything is made up; nothing real is reached.
// Bridges and their logins (ext/beeper's login.ts, the accounts page's Reconnect): the accounts listed
// (/v1/accounts, which an account can disappear from: loseAccount, as the local Signal bridge's on 2026-11-27), the
// bridges (/v1/bridges: a cloud and a local Signal, a WhatsApp with a phone-number form, an Instagram with cookies),
// their logins (/v1/bridges/<id>/logins), login flows (counted: never to be asked), and login sessions: a QR code
// whose wait (POST …/steps/<id> {type: display_and_wait}) ends as `qrOutcome` says (the phone scans: complete, a new
// account listed; expire; fail; refresh: a new code; error: a 503 that leaves the session live), at once or when
// the test says (hold, then finishWait). Any authenticated path can be made to answer 503 for a while (failPaths).
// beeper-server restarting (4.3.284 panics right after a local bridge's login): `restart` completes the login, then
// drops the connection of the wait, forgets every login session and drops every request for `restartMs`; `crash`
// does the same without completing anything.

export type SetupState = 'needs-login' | 'initializing' | 'needs-cross-signing-setup' | 'needs-verification' | 'needs-secrets' | 'needs-first-sync' | 'ready';

export interface FakeVerification {
  id: string;
  purpose: 'login' | 'device';
  direction: 'incoming' | 'outgoing';
  state: 'requested' | 'ready' | 'sas_ready' | 'qr_scanned' | 'done' | 'cancelled' | 'error';
  methods: string[];
  availableActions: string[];
  otherDevice?: { id: string; name?: string };
  sas?: { emojis: string; decimals?: string };
  error?: { code: string; reason: string };
}

export interface FakeAccount {
  accountID: string;
  network?: string;
  status?: string;
  bridge?: { id: string; type: string; provider: string };
  user?: Record<string, string>;
}

export interface FakeBridge {
  id: string;
  type: string;
  provider: 'cloud' | 'local' | 'self-hosted';
  displayName: string;
  status: 'available' | 'connected' | 'limit_reached' | 'temporarily_unavailable' | 'disabled';
  /** How its sign-in goes: a QR code, a phone-number form then a code to type, a browser's cookies. */
  kind: 'qr' | 'form' | 'cookies';
}

export interface FakeLoginSession {
  loginSessionID: string;
  bridgeID: string;
  accountID?: string;
  status: 'waiting_for_input' | 'waiting_for_cookies' | 'waiting_for_display' | 'complete' | 'cancelled' | 'failed';
  currentStep?: Record<string, unknown>;
  account?: FakeAccount;
  error?: { code: string; message: string };
  /** What POST login-sessions was sent. */
  created: Record<string, unknown>;
}

/**
 * `error`: a server error that leaves the session live (a proxy's 5xx, beeper-server busy). `restart`: complete, then
 * beeper-server restarts (the connection dropped, the sessions forgotten); `crash`: it restarts without completing.
 */
export type QrOutcome = 'complete' | 'expire' | 'fail' | 'refresh' | 'error' | 'restart' | 'crash';

export interface FakeState {
  setup: SetupState;
  /** Tokens accepted now. */
  tokens: Set<string>;
  userID: string;
  deviceID: string;
  homeserver: string;
  /** What the next sign-in gives: its token, account and device. */
  next: { token: string; userID: string; deviceID: string };
  /** The code Beeper "sends". */
  code: string;
  /** The answer to a code: an account, or none for that address. */
  registrationRequired: boolean;
  signInMethods: string[];
  requestID?: string;
  email?: string;
  verifications: Map<string, FakeVerification>;
  recoveryKey: string;
  /** GETs of the setup state left before needs-first-sync turns ready (0: at once). */
  syncAfter: number;
  accounts: FakeAccount[];
  bridges: FakeBridge[];
  /** Logins by bridge id (GET /v1/bridges/<id>/logins). */
  logins: Record<string, { loginID: string; bridgeID: string; status: string; statusText?: string; accountIDs?: string[]; removeScopes: string[] }[]>;
  loginSessions: Map<string, FakeLoginSession>;
  /** How the next QR or code wait ends; with `holdWaits`, only when the test calls finishWait. */
  qrOutcome: QrOutcome;
  holdWaits: boolean;
  /** Paths (authenticated routes) that answer 503 for now, whatever the method. */
  failPaths: Set<string>;
  /** GET …/login-flows asked (it may provision a bridge on a real server: never). */
  loginFlowsAsked: number;
  /** How long a restart (qrOutcome restart, crash) drops every request (ms). */
  restartMs: number;
  /** Until when requests are dropped (a restart under way; epoch ms). */
  restartingUntil: number;
}

export interface FakeCall {
  method: string;
  path: string;
  auth?: string;
  body: string;
}

export interface FakeBeeper {
  readonly url: string;
  readonly state: FakeState;
  readonly calls: FakeCall[];
  /** Sockets open on /v1/ws, with the Authorization header they came with. */
  readonly sockets: { ws: WebSocket; auth?: string }[];
  /** Handshakes refused (no or a wrong token). */
  refusedSockets: number;
  /** beeper-server loses its session: no token works any more, it waits for a sign-in, its sockets close. */
  signOut(): void;
  /** The other device accepts an outgoing request: the emojis are ready (the flow seen on 2026-11-27). */
  phoneAccepts(id: string): void;
  /** Another device asks to verify this one. */
  incoming(): FakeVerification;
  /** The other device confirmed too. */
  otherConfirms(id: string): void;
  /** Back to a signed-in, ready server with these tokens. */
  reset(tokens?: string[]): void;
  /** beeper-server stops listing an account (its bridge lost it). */
  loseAccount(accountID: string): void;
  /** Ends the waits held (holdWaits) with this outcome; how many there were. */
  finishWait(outcome?: QrOutcome): number;
  close(): Promise<void>;
}

/** A route's answer that drops the connection instead (a restart). */
const DROP = -1;
const EMOJIS = '🐶🐱🦁🐎🦄🐷🐘';
const DECIMALS = '1234 5678 9012';

function defaults(tokens: string[]): FakeState {
  return {
    setup: 'ready',
    tokens: new Set(tokens),
    userID: '@me:beeper.com',
    deviceID: 'DEVICE1',
    homeserver: 'https://matrix.beeper.com',
    next: { token: 'syt_fresh_token_value', userID: '@me:beeper.com', deviceID: 'DEVICE2' },
    code: '123456',
    registrationRequired: false,
    signInMethods: ['email'],
    verifications: new Map(),
    recoveryKey: 'EsTc 1234 abcd',
    syncAfter: 0,
    accounts: [],
    bridges: [
      { id: 'signal', type: 'signal', provider: 'cloud', displayName: 'Signal', status: 'available', kind: 'qr' },
      { id: 'local-signal', type: 'signal', provider: 'local', displayName: 'Signal', status: 'available', kind: 'qr' },
      { id: 'local-whatsapp', type: 'whatsapp', provider: 'local', displayName: 'WhatsApp', status: 'available', kind: 'form' },
      { id: 'instagramgo', type: 'instagramgo', provider: 'cloud', displayName: 'Instagram', status: 'available', kind: 'cookies' },
    ],
    logins: {},
    loginSessions: new Map(),
    qrOutcome: 'complete',
    holdWaits: false,
    failPaths: new Set(),
    loginFlowsAsked: 0,
    restartMs: 300,
    restartingUntil: 0,
  };
}

export async function startFakeBeeper(opts: { port?: number; tokens?: string[] } = {}): Promise<FakeBeeper> {
  const initial = opts.tokens ?? ['test-token'];
  let state = defaults(initial);
  const calls: FakeCall[] = [];
  const sockets: { ws: WebSocket; auth?: string }[] = [];
  let ids = 0;

  const bearer = (req: IncomingMessage): string | undefined => {
    const h = req.headers.authorization;
    return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
  };
  const authed = (req: IncomingMessage) => {
    const t = bearer(req);
    return !!t && state.tokens.has(t);
  };
  const setupJson = () => ({
    state: state.setup,
    ...(state.setup === 'needs-login' ? {} : { matrix: { userID: state.userID, deviceID: state.deviceID, homeserver: state.homeserver } }),
    e2ee: {
      initialized: state.setup !== 'needs-login',
      secretStorage: true,
      crossSigning: state.setup !== 'needs-cross-signing-setup',
      verified: ['needs-first-sync', 'ready'].includes(state.setup),
      secrets: { masterKey: true, selfSigningKey: true, userSigningKey: true, megolmBackupKey: state.setup === 'ready', recoveryKey: true },
      keyBackup: true,
      firstSyncDone: state.setup === 'ready',
      hasBackedUpRecoveryKey: true,
    },
    ...([...state.verifications.values()].at(-1) ? { verification: [...state.verifications.values()].at(-1) } : {}),
  });
  const verified = () => {
    state.setup = state.syncAfter > 0 ? 'needs-first-sync' : 'ready';
  };

  // The waits held (holdWaits) until finishWait.
  const held: ((o: QrOutcome) => void)[] = [];
  const qrStep = (n: number) => ({ type: 'display_and_wait', stepID: 'fi.mau.qr', instructions: 'Scan the QR code with your phone', display: { type: 'qr', data: `sgnl://linkdevice?uuid=fake-${n}&pub_key=fake-key` } });
  const bridgeView = (b: FakeBridge) => {
    const accounts = state.accounts.filter((a) => a.bridge?.id === b.id);
    return { id: b.id, type: b.type, provider: b.provider, displayName: b.displayName, network: b.displayName, activeAccountCount: accounts.length, supportsMultipleAccounts: false, status: b.status, accounts };
  };
  /** beeper-server restarts: its login sessions forgotten, every request dropped a while; the caller's connection too. */
  const restart = (): [number, unknown?] => {
    state.loginSessions.clear();
    state.restartingUntil = Date.now() + state.restartMs;
    return [DROP];
  };
  /** Ends a session's wait: what the phone did. */
  const ended = (ls: FakeLoginSession, o: QrOutcome): [number, unknown?] => {
    if (ls.status === 'cancelled') return [200, ls];
    if (o === 'crash') return restart();
    if (o === 'error') return [503, { code: 'UNAVAILABLE', message: 'Try again later' }];
    if (o === 'fail') {
      ls.status = 'failed';
      ls.error = { code: 'BRIDGE_ERROR', message: 'The bridge failed' };
      return [500, { code: 'BRIDGE_ERROR', message: 'The bridge failed' }];
    }
    if (o === 'expire') {
      ls.status = 'failed';
      ls.currentStep = undefined;
      ls.error = { code: 'LOGIN_TIMEOUT', message: 'The QR code expired' };
      return [200, ls];
    }
    if (o === 'refresh') {
      ls.currentStep = qrStep(++ids);
      return [200, ls];
    }
    const b = state.bridges.find((x) => x.id === ls.bridgeID)!;
    const id = ls.accountID ?? (b.provider === 'local' ? `${b.id}_ba_new${++ids}` : b.id);
    const account: FakeAccount = { accountID: id, network: b.displayName, status: 'connected', bridge: { id: b.id, type: b.type, provider: b.provider }, user: { fullName: 'Fake User' } };
    state.accounts = [...state.accounts.filter((a) => a.accountID !== id), account];
    Object.assign(ls, { status: 'complete', currentStep: { type: 'complete', account }, account });
    return o === 'restart' ? restart() : [200, ls];
  };

  const route = (req: IncomingMessage, path: string, body: Record<string, unknown>): [number, unknown?] | Promise<[number, unknown?]> => {
    const m = req.method;
    if (m === 'GET' && path === '/v1/info') return [200, { app: { name: 'beeper-server (fake)', version: '4.3.400' } }];
    if (m === 'GET' && path === '/v1/app/setup') {
      if (bearer(req)) {
        if (!authed(req)) return [401, { code: 'UNAUTHORIZED', message: 'Invalid token' }];
      } else if (state.setup !== 'needs-login') return [401, { code: 'UNAUTHORIZED', message: 'Authentication required' }];
      if (state.setup === 'needs-first-sync' && state.syncAfter-- <= 1) state.setup = 'ready';
      return [200, setupJson()];
    }
    // The public sign-in routes.
    if (m === 'POST' && path === '/v1/app/setup/start') {
      if (state.setup !== 'needs-login') return [409, { code: 'ALREADY_SIGNED_IN' }];
      state.requestID = `req-${++ids}`;
      return [200, { setupRequestID: state.requestID, signInMethods: state.signInMethods }];
    }
    if (m === 'POST' && path === '/v1/app/setup/email') {
      if (body.setupRequestID !== state.requestID || typeof body.email !== 'string') return [400, { code: 'VALIDATION_ERROR' }];
      state.email = body.email;
      return [204];
    }
    if (m === 'POST' && path === '/v1/app/setup/response') {
      if (body.setupRequestID !== state.requestID || body.response !== state.code) return [400, { code: 'INVALID_CODE', message: 'Invalid code' }];
      if (state.registrationRequired) return [200, { registrationRequired: true, leadToken: 'lead', usernameSuggestions: ['me'] }];
      state.tokens.add(state.next.token);
      state.userID = state.next.userID;
      state.deviceID = state.next.deviceID;
      state.setup = 'needs-verification';
      state.requestID = undefined;
      return [200, { matrix: { userID: state.userID, deviceID: state.deviceID, homeserver: state.homeserver, accessToken: state.next.token }, session: { state: 'initializing' } }];
    }
    // Everything else wants the token.
    if (!authed(req)) return [401, { code: 'UNAUTHORIZED', message: 'Invalid token' }];
    if (state.failPaths.has(path)) return [503, { code: 'UNAVAILABLE', message: 'Try again later' }];
    if (m === 'GET' && path === '/v1/app/setup/verifications') return [200, { items: [...state.verifications.values()] }];
    if (m === 'POST' && path === '/v1/app/setup/verifications') {
      const v: FakeVerification = { id: `ver-${++ids}`, purpose: body.purpose === 'login' ? 'login' : 'device', direction: 'outgoing', state: 'requested', methods: ['sas'], availableActions: ['cancel'] };
      state.verifications.set(v.id, v);
      return [200, { verification: v, session: setupJson() }];
    }
    const vm = /^\/v1\/app\/setup\/verifications\/([^/]+)(?:\/(accept|cancel|sas\/start|sas\/confirm))?$/.exec(path);
    if (vm) {
      const v = state.verifications.get(decodeURIComponent(vm[1]!));
      if (!v) return [404, { code: 'NOT_FOUND' }];
      if (m === 'GET' && !vm[2]) return [200, { verification: v, session: setupJson() }];
      if (m !== 'POST' || !vm[2]) return [404, { code: 'NOT_FOUND' }];
      const action = vm[2].replace('/', '.');
      if (!v.availableActions.includes(action)) return [409, { code: 'INVALID_STATE' }];
      if (action === 'accept') Object.assign(v, { state: 'ready', availableActions: ['sas.start', 'cancel'] });
      else if (action === 'sas.start') Object.assign(v, { state: 'sas_ready', sas: { emojis: EMOJIS, decimals: DECIMALS }, availableActions: ['sas.confirm', 'cancel'] });
      else if (action === 'sas.confirm') {
        // Confirmed here: done once the other side confirmed too (it has, in this fake, unless it still has to).
        Object.assign(v, { state: 'done', availableActions: [] });
        verified();
      } else Object.assign(v, { state: 'cancelled', availableActions: [], error: { code: 'm.user', reason: 'The user cancelled the verification' } });
      return [200, { verification: v, session: setupJson() }];
    }
    if (m === 'POST' && path === '/v1/app/setup/verification/recovery-key') {
      if (body.recoveryKey !== state.recoveryKey) return [400, { code: 'INVALID_RECOVERY_KEY', message: 'Invalid recovery key' }];
      verified();
      return [200, { session: setupJson() }];
    }
    if (m === 'GET' && path === '/v1/accounts') return [200, state.accounts];
    if (m === 'GET' && path === '/v1/bridges') return [200, { items: state.bridges.map(bridgeView) }];
    const bm = /^\/v1\/bridges\/([^/]+)\/(logins|login-flows|login-sessions)(?:\/([^/]+))?(?:\/steps\/([^/]+))?$/.exec(path);
    if (bm) {
      const b = state.bridges.find((x) => x.id === decodeURIComponent(bm[1]!));
      if (!b) return [404, { code: 'NOT_FOUND', message: 'Unknown bridge' }];
      if (bm[2] === 'logins' && m === 'GET') return [200, { items: state.logins[b.id] ?? [] }];
      if (bm[2] === 'login-flows' && m === 'GET') {
        state.loginFlowsAsked++;
        return [200, { items: [{ id: b.kind }] }];
      }
      if (bm[2] !== 'login-sessions') return [404, { code: 'NOT_FOUND' }];
      if (!bm[3] && m === 'POST') {
        if (b.status === 'disabled') return [409, { code: 'BRIDGE_DISABLED', message: 'Disabled' }];
        const ls: FakeLoginSession = { loginSessionID: `ls-${++ids}`, bridgeID: b.id, status: 'waiting_for_display', created: body, ...(typeof body.accountID === 'string' ? { accountID: body.accountID } : {}) };
        if (b.kind === 'qr') ls.currentStep = qrStep(ids);
        else if (b.kind === 'form') Object.assign(ls, { status: 'waiting_for_input', currentStep: { type: 'user_input', stepID: 'fi.mau.phone', instructions: 'Enter your phone number', fields: [{ id: 'phone_number', type: 'tel', label: 'Phone number', placeholder: '+1…' }] } });
        else Object.assign(ls, { status: 'waiting_for_cookies', currentStep: { type: 'cookies', stepID: 'fi.mau.cookies', url: 'https://example.invalid/login', fields: [] } });
        state.loginSessions.set(ls.loginSessionID, ls);
        return [200, ls];
      }
      const ls = bm[3] ? state.loginSessions.get(decodeURIComponent(bm[3])) : undefined;
      if (!ls || ls.bridgeID !== b.id) return [404, { code: 'NOT_FOUND', message: 'No such login session' }];
      if (!bm[4] && m === 'GET') return [200, ls];
      if (!bm[4] && m === 'DELETE') {
        ls.status = 'cancelled';
        return [200, { bridgeID: b.id, loginSessionID: ls.loginSessionID, status: 'cancelled' }];
      }
      if (bm[4] && m === 'POST') {
        const step = ls.currentStep;
        if (!step || step.stepID !== decodeURIComponent(bm[4]) || step.type !== body.type) return [409, { code: 'INVALID_STEP', message: 'Not the current step' }];
        if (body.type === 'user_input') {
          const phone = (body.fields as Record<string, string> | undefined)?.phone_number;
          if (!phone || !/^\+\d{6,15}$/.test(phone)) return [400, { code: 'INVALID_PHONE', message: 'Invalid phone number' }];
          Object.assign(ls, { status: 'waiting_for_display', currentStep: { type: 'display_and_wait', stepID: 'fi.mau.code', instructions: 'Type this code on your phone', display: { type: 'code', data: 'ABCD-EFGH' } } });
          return [200, ls];
        }
        if (state.holdWaits) return new Promise((ok) => held.push((o) => ok(ended(ls, o))));
        return ended(ls, state.qrOutcome);
      }
      return [404, { code: 'NOT_FOUND' }];
    }
    if (m === 'GET' && path === '/v1/chats') return [200, { items: [], hasMore: false, oldestCursor: null, newestCursor: null }];
    return [404, { code: 'NOT_FOUND' }];
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => chunks.push(d));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const path = (req.url ?? '/').split('?')[0]!;
      calls.push({ method: req.method ?? '', path, auth: req.headers.authorization, body: raw });
      // Restarting: the connection dropped, nothing answered.
      if (Date.now() < state.restartingUntil) return void req.socket.destroy();
      let body: Record<string, unknown> = {};
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        body = {};
      }
      const [status, json] = await route(req, path, body);
      if (status === DROP) return void req.socket.destroy();
      res.writeHead(status, json === undefined ? {} : { 'content-type': 'application/json' });
      res.end(json === undefined ? undefined : JSON.stringify(json));
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  const fake: FakeBeeper = {
    url: '',
    get state() {
      return state;
    },
    calls,
    sockets,
    refusedSockets: 0,
    signOut() {
      state.tokens.clear();
      state.setup = 'needs-login';
      state.verifications.clear();
      for (const s of sockets.splice(0)) s.ws.close(1000);
    },
    phoneAccepts(id) {
      const v = state.verifications.get(id);
      if (v) Object.assign(v, { state: 'sas_ready', sas: { emojis: EMOJIS, decimals: DECIMALS }, availableActions: ['sas.confirm', 'cancel'] });
    },
    incoming() {
      const v: FakeVerification = { id: `ver-${++ids}`, purpose: 'device', direction: 'incoming', state: 'requested', methods: ['sas'], availableActions: ['accept', 'cancel'], otherDevice: { id: 'PHONE', name: 'Pixel' } };
      state.verifications.set(v.id, v);
      return v;
    },
    otherConfirms(id) {
      const v = state.verifications.get(id);
      if (v) Object.assign(v, { state: 'done', availableActions: [] });
      verified();
    },
    loseAccount(accountID) {
      state.accounts = state.accounts.filter((a) => a.accountID !== accountID);
    },
    finishWait(outcome) {
      const list = held.splice(0);
      for (const f of list) f(outcome ?? state.qrOutcome);
      return list.length;
    },
    reset(tokens = initial) {
      held.splice(0).forEach((f) => f('expire'));
      for (const s of sockets.splice(0)) s.ws.terminate();
      state = defaults(tokens);
      calls.length = 0;
      fake.refusedSockets = 0;
    },
    close: () =>
      new Promise<void>((ok) => {
        for (const s of sockets.splice(0)) s.ws.terminate();
        server.close(() => ok());
        server.closeAllConnections();
      }),
  };
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if ((req.url ?? '').split('?')[0] !== '/v1/ws') return socket.destroy();
    if (!authed(req)) {
      fake.refusedSockets++;
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const s = { ws, auth: req.headers.authorization };
      sockets.push(s);
      ws.on('close', () => {
        const i = sockets.indexOf(s);
        if (i >= 0) sockets.splice(i, 1);
      });
      ws.send(JSON.stringify({ type: 'ready' }));
    });
  });
  await new Promise<void>((ok) => server.listen(opts.port ?? 0, '127.0.0.1', ok));
  Object.defineProperty(fake, 'url', { value: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
  return fake;
}
