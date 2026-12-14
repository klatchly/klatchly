import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '#core/app.js';
import { LiveFeeds } from '#core/livefeeds.js';
import { sessions, store } from '#core/context.js';
import { sha256 } from '#core/sessions.js';
import { BEEPER_DATA_TOKEN, BEEPER_PENDING_TOKEN, dataPath, writeTokenRecord, type BrowserFrame, type LiveSink, type Payload, type SourceEvent } from '#core/sdk.js';
import beeper from '../server/index.js';
import { closeLiveSessions, openLive } from '../server/events.js';
import { ALERT_AFTER_MS, ALERT_GAP_MS, classify, expectedIdentity, health, nextAlert, PROBE_SETUP_MS, readIdentity, REMIND_EVERY_MS, resetHealthForTests, type AlertState } from '../server/health.js';
import { resetSetupForTests, setSetupPush } from '../server/setup.js';
import { streamUpload } from '../server/upload.js';
import { api, currentToken, reloadToken, tokenCandidates, tokenProblem, upstreamToken } from '../server/upstream.js';
import type { SetupView, StatusReply } from '../shapes.js';
import { startFakeBeeper, type FakeBeeper } from '../../../test/fakebeeper.js';
import { registry } from './setup.js';

// beeper-server signed out, and back, from inside Klatchly (server/health.ts, server/setup.ts, the token store of
// server/upstream.ts, the sockets of server/events.ts) against the stateful fake beeper-server (test/fakebeeper.ts):
// what a check finds, the alerts once per spell, the token in use (data first, the mounted file when it is refused),
// every socket reconnecting with a new token, the sign-in and verification routes behind the step-up and their
// limits, a sign-in to another account never used, nothing secret in the logs, never a 401/403 for the browser.

const PORT = Number(new URL(process.env.KLATCHLY_UPSTREAM!).port);
const SECRET = 'test-token'; // test/env.ts's token file
const FRESH = 'syt_fresh_token_value';
const EMAIL = 'me@example.com';
let fake: FakeBeeper;

const app = createApp(registry);
const sid = store.mutate((s) => sessions.create(s));
const call = async (path: string, method = 'GET', body?: unknown) => {
  const res = await app.request(`/api/beeper${path}`, {
    method,
    headers: { cookie: `sid=${sid}`, origin: 'http://localhost:3095', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const stepUp = (fresh: boolean) => store.mutate((s) => void (s.sessions.find((x) => x.hash === sha256(sid))!.authAt = fresh ? Date.now() : Date.now() - 3600_000));
const pushes: { text: string; skipped: string[] }[] = [];
const fakePush = async (f: (sub: { lang?: string; sessionHash: string }) => Payload | null) => {
  const mine = f({ sessionHash: sha256(sid) });
  const other = f({ sessionHash: 'another-device', lang: 'fr' });
  pushes.push({ text: (other ?? mine)?.body ?? '', skipped: [mine ? '' : 'this-session', other ? '' : 'other'].filter(Boolean) });
  return {};
};

/** What the server writes to stdout meanwhile (its logs). */
async function logsOf(f: () => Promise<void>): Promise<string> {
  const out: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string | Uint8Array) => (out.push(String(s)), true)) as typeof process.stdout.write;
  try {
    await f();
  } finally {
    process.stdout.write = write;
  }
  return out.join('');
}

const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 300; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out: ${what}`);
};

const clean = () => {
  for (const f of [BEEPER_DATA_TOKEN, BEEPER_PENDING_TOKEN, 'beeper-identity.json', 'beeper-health.json']) rmSync(dataPath(f), { force: true });
};

before(async () => {
  fake = await startFakeBeeper({ port: PORT, tokens: [SECRET] });
});
after(async () => {
  resetHealthForTests();
  await fake.close();
});
beforeEach(async () => {
  resetHealthForTests();
  resetSetupForTests();
  setSetupPush(fakePush);
  pushes.length = 0;
  clean();
  fake.reset([SECRET]);
  reloadToken();
  stepUp(true);
});

// ── What a check finds ──

test('a check: ready, the setup states, signed out, a token beeper-server refuses, beeper-server down', async () => {
  let r = await classify(tokenCandidates());
  assert.deepEqual([r.health, r.accepted?.source], ['ready', 'secret']);
  for (const [setup, h] of [
    ['needs-verification', 'needs-verification'],
    ['needs-cross-signing-setup', 'needs-verification'],
    ['needs-secrets', 'needs-secrets'],
    ['initializing', 'syncing'],
    ['needs-first-sync', 'syncing'],
  ] as const) {
    fake.state.setup = setup;
    fake.state.syncAfter = 5;
    assert.equal((await classify(tokenCandidates())).health, h, setup);
  }
  fake.signOut();
  r = await classify(tokenCandidates());
  assert.deepEqual([r.health, r.accepted, r.setup?.state], ['signed-out', null, 'needs-login']);
  fake.reset(['someone-elses-token']);
  assert.equal((await classify(tokenCandidates())).health, 'token-rejected');
  await fake.close();
  try {
    assert.equal((await classify(tokenCandidates())).health, 'down');
  } finally {
    fake = await startFakeBeeper({ port: PORT, tokens: [SECRET] });
  }
});

test('while ready, the account and device are kept (0600); signed out, calls answer 502 beeper_signed_out at once', async () => {
  assert.equal(await health.probe(), 'ready');
  assert.deepEqual({ ...readIdentity(), since: '' }, { userID: '@me:beeper.com', deviceID: 'DEVICE1', homeserver: 'https://matrix.beeper.com', since: '' });
  assert.equal(statSync(dataPath('beeper-identity.json')).mode & 0o777, 0o600);
  fake.signOut();
  assert.equal(await health.probe(), 'signed-out');
  assert.throws(() => api(), (e: unknown) => (e as { code?: string; status?: number }).code === 'beeper_signed_out' && (e as { status: number }).status === 502);
  assert.throws(() => upstreamToken(), /beeper_signed_out/);
  // Through the core's routes: a 502 with the code, never 401/403 (the reverse proxy's ban rules count those).
  const before = fake.calls.length;
  const res = await app.request('/api/chats/!room:beeper.com', { headers: { cookie: `sid=${sid}`, origin: 'http://localhost:3095' } });
  assert.deepEqual([res.status, ((await res.json()) as { error: string }).error], [502, 'beeper_signed_out']);
  assert.equal(fake.calls.length, before, 'nothing reached beeper-server');
  const st = await call('/status');
  assert.equal(st.status, 200);
  assert.deepEqual([st.body.state, st.body.action, st.body.expectedUserID, st.body.tokenSource], ['signed-out', 'sign-in', '@me:beeper.com', 'secret']);
});

// ── Alerts ──

test('alerts: once a state lasted 3 minutes, a reminder every 24 h, one "back to normal"; never twice for a spell', () => {
  const t0 = 1_000_000_000_000;
  let s: AlertState | undefined;
  const step = (h: Parameters<typeof nextAlert>[1], at: number) => {
    const r = nextAlert(s, h, at);
    s = r.next;
    return r.push;
  };
  assert.equal(step('ready', t0), undefined);
  assert.equal(step('signed-out', t0 + 1000), undefined);
  assert.equal(step('signed-out', t0 + ALERT_AFTER_MS - 1000), undefined, 'not before 3 minutes');
  assert.equal(step('signed-out', t0 + ALERT_AFTER_MS + 1000), 'alert');
  assert.equal(step('signed-out', t0 + ALERT_AFTER_MS + 60_000), undefined, 'once');
  // A restart reads the same state back (beeper-health.json): no new alert.
  s = JSON.parse(JSON.stringify(s)) as AlertState;
  assert.equal(step('signed-out', t0 + 3600_000), undefined);
  assert.equal(step('signed-out', t0 + ALERT_AFTER_MS + 1000 + REMIND_EVERY_MS), 'reminder');
  assert.equal(step('signed-out', t0 + ALERT_AFTER_MS + 2000 + REMIND_EVERY_MS), undefined);
  // Within the spell already alerted, other states stay quiet: beeper-server restarting (down, then signed out again),
  // then signed in and verifying, however long they last.
  const t1 = t0 + ALERT_AFTER_MS + 1000 + REMIND_EVERY_MS;
  assert.equal(step('down', t1 + 1000), undefined);
  assert.equal(step('down', t1 + ALERT_GAP_MS + ALERT_AFTER_MS), undefined, 'down within the spell');
  assert.equal(step('signed-out', t1 + ALERT_GAP_MS + ALERT_AFTER_MS + 1000), undefined);
  assert.equal(step('signed-out', t1 + 2 * ALERT_GAP_MS + 2 * ALERT_AFTER_MS), undefined, 'signed out again after the restart: no new alert');
  assert.equal(step('needs-verification', t1 + 3 * ALERT_GAP_MS), undefined);
  assert.equal(step('needs-verification', t1 + 4 * ALERT_GAP_MS), undefined);
  assert.equal(step('syncing', t1 + 4 * ALERT_GAP_MS + 5000), undefined);
  assert.equal(step('ready', t1 + 4 * ALERT_GAP_MS + 6000), 'recovered');
  assert.equal(step('ready', t1 + 4 * ALERT_GAP_MS + 7000), undefined);
  // A new spell right after (a short 'ready'): not within 15 minutes of the last push.
  const t2 = t1 + 4 * ALERT_GAP_MS + 8000;
  assert.equal(step('signed-out', t2), undefined);
  assert.equal(step('signed-out', t2 + ALERT_AFTER_MS + 1000), 'alert', 'the last push was long ago');
  assert.equal(step('ready', t2 + ALERT_AFTER_MS + 2000), 'recovered');
  assert.equal(step('signed-out', t2 + ALERT_AFTER_MS + 3000), undefined);
  assert.equal(step('signed-out', t2 + 2 * ALERT_AFTER_MS + 4000), undefined, 'a new spell within 15 minutes of the last push');
  assert.equal(step('ready', t2 + 2 * ALERT_AFTER_MS + 5000), undefined);
  // A short spell (under 3 minutes) says nothing, not even "back to normal".
  const t3 = t2 + 10 * ALERT_GAP_MS;
  assert.equal(step('down', t3), undefined);
  assert.equal(step('ready', t3 + 60_000), undefined);
  assert.equal(step('unknown', t3 + ALERT_GAP_MS), undefined);
});

test('the monitor: a frame per change, the alert pushed once after 3 minutes, not again after a restart, "back to normal"', async () => {
  const frames: BrowserFrame[] = [];
  const push = async (f: (sub: { lang?: string; sessionHash: string }) => Payload | null) => {
    pushes.push({ text: f({ sessionHash: 'x' })!.body, skipped: [] });
    return {};
  };
  fake.signOut();
  health.start(push, (f) => frames.push(f));
  await until(() => health.health === 'signed-out', 'signed out');
  assert.deepEqual([...frames], [{ type: 'beeper.status', state: 'signed-out' }]);
  assert.equal(pushes.length, 0, 'not at once');
  // It has lasted 4 minutes (the saved state says since when).
  const file = dataPath('beeper-health.json');
  const saved = JSON.parse(readFileSync(file, 'utf8')) as AlertState;
  writeFileSync(file, JSON.stringify({ ...saved, since: Date.now() - 4 * 60_000 }));
  await health.probe();
  assert.equal(pushes.length, 1);
  assert.match(pushes[0]!.text, /signed out/);
  await health.probe();
  health.stop();
  health.health = 'unknown';
  health.start(push, (f) => frames.push(f));
  await until(() => health.health === 'signed-out', 'signed out again');
  await health.probe();
  assert.equal(pushes.length, 1, 'a restart does not alert again');
  fake.reset([SECRET]);
  await health.probe();
  assert.equal(health.health, 'ready');
  assert.equal(pushes.length, 2);
  assert.match(pushes[1]!.text, /back to normal/);
  health.stop();
});

// ── The token in use ──

test('the token in use: the data token first, the mounted file when beeper-server refuses it, read again when the files change', async () => {
  writeTokenRecord(dataPath(BEEPER_DATA_TOKEN), { token: 'data-token', userID: '@me:beeper.com', deviceID: 'D' });
  assert.equal(statSync(dataPath(BEEPER_DATA_TOKEN)).mode & 0o777, 0o600);
  reloadToken();
  assert.equal(currentToken()?.source, 'data');
  // beeper-server refuses the data token, accepts the mounted one.
  const logs = await logsOf(async () => void (await health.probe()));
  assert.deepEqual([health.health, currentToken()?.source], ['ready', 'secret']);
  assert.match(logs, /token in use source=secret/);
  assert.ok(!logs.includes('data-token') && !logs.includes(SECRET), 'no token in the logs');
  // A new data token (cli.js beeper signin --data) that works: taken at the next check.
  fake.state.tokens.add('data-token-2');
  writeTokenRecord(dataPath(BEEPER_DATA_TOKEN), { token: 'data-token-2', userID: '@me:beeper.com', deviceID: 'D' });
  const t = new Date(Date.now() + 5000);
  utimesSync(dataPath(BEEPER_DATA_TOKEN), t, t);
  await health.probe();
  assert.deepEqual(currentToken(), { source: 'data', token: 'data-token-2' });
  // Removed (cli.js beeper forget-token): back to the mounted file.
  rmSync(dataPath(BEEPER_DATA_TOKEN));
  await health.probe();
  assert.deepEqual(currentToken(), { source: 'secret', token: SECRET });
});

test('a new token: the persistent socket reconnects with it, every browser feed ends; signed out, the socket waits', async () => {
  const k = beeper.modules.find((m) => m.type === 'connector')!;
  const events: SourceEvent[] = [];
  const frames: BrowserFrame[] = [];
  await k.start!({
    provider: () => undefined,
    push: async () => ({ sent: 0, failed: 0, skipped: 0 }),
    toBrowsers: (f) => void frames.push(f),
    feed: { event: (e) => void events.push(e), toBrowsers: () => {} },
  });
  try {
    await until(() => fake.sockets.length === 1, 'persistent socket');
    assert.equal(fake.sockets[0]!.auth, `Bearer ${SECRET}`);
    let ended = 0;
    const sink: LiveSink = { frame: () => {}, closed: () => void ended++ };
    const live = openLive(sink);
    await until(() => fake.sockets.length === 2, 'a browser feed');
    // Signed in again here: the data token.
    fake.state.tokens.add(FRESH);
    reloadToken({ source: 'data', token: FRESH });
    await until(() => ended === 1, 'the browser feed ended');
    await until(() => fake.sockets.length === 1 && fake.sockets[0]!.auth === `Bearer ${FRESH}`, 'reconnected with the new token');
    live.close();
    // beeper-server loses its session: the socket's next handshake is refused (401), the check says signed out, and
    // the socket waits instead of knocking again and again; a browser gets a dormant feed.
    await until(() => health.health === 'ready', 'ready');
    fake.signOut();
    await until(() => health.health === 'signed-out', 'signed out');
    const refused = fake.refusedSockets;
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(fake.refusedSockets <= refused + 1, `no blind reconnects (${fake.refusedSockets - refused})`);
    let dormantEnded = 0;
    openLive({ frame: () => {}, closed: () => void dormantEnded++ });
    assert.equal(fake.sockets.length, 0, 'no socket while signed out');
    // Back: the socket starts at once, the dormant feed ends (its browser reconnects).
    fake.reset([FRESH]);
    await health.probe();
    await until(() => fake.sockets.length === 1, 'reconnected once working again');
    assert.equal(dormantEnded, 1);
    assert.ok(frames.some((f) => f.type === 'beeper.status' && (f as { state?: string }).state === 'signed-out'));
  } finally {
    await k.stop!();
    closeLiveSessions();
  }
});

test('the core\'s live feeds (LiveFeeds) and a signed-out beeper-server: one dormant feed, no reopening loop; back at once when it works', async () => {
  fake.signOut();
  assert.equal(await health.probe(), 'signed-out');
  let opened = 0;
  const frames: string[] = [];
  const source = { id: 'beeper', openLive: (sink: LiveSink) => (opened++, openLive(sink)) };
  const feeds = new LiveFeeds([source, { id: 'other' }], { frame: (_t, type) => void frames.push(type), ready: () => void frames.push('core-ready') });
  feeds.start();
  try {
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(opened, 1, 'opened once, not again and again');
    assert.equal(fake.sockets.length + fake.refusedSockets, 0, 'nothing reached beeper-server');
    assert.deepEqual(feeds.states(), { beeper: 'ready' }, 'the dormant feed says ready: nothing to wait for');
    assert.ok(frames.includes('core-ready'), 'the browser is told ready at once, not after 5 s');
    // Signed in again: the dormant feed ends, LiveFeeds opens it again (now a real socket, which says ready).
    fake.reset([SECRET]);
    await health.probe();
    closeLiveSessions(); // as index.ts does on the way back (the connector is not started here)
    await until(() => fake.sockets.length === 1, 'a real feed');
    assert.equal(opened, 2);
    await until(() => feeds.states().beeper === 'ready', 'ready');
  } finally {
    feeds.stop();
  }
});

// ── The routes ──

const POSTS: [string, unknown][] = [
  ['/setup/start', undefined],
  ['/setup/email', { email: EMAIL }],
  ['/setup/code', { code: '123456' }],
  ['/setup/verify', undefined],
  ['/setup/verifications/ver-1/accept', undefined],
  ['/setup/verifications/ver-1/sas-confirm', undefined],
  ['/setup/recovery-key', { recoveryKey: 'x' }],
];

test('every POST needs a recent sign-in or step-up; KLATCHLY_BEEPER_INAPP_SETUP=0 turns them off', async () => {
  fake.signOut();
  stepUp(false);
  for (const [path, body] of POSTS) assert.deepEqual([(await call(path, 'POST', body)).body.error], ['step_up'], path);
  assert.ok(!fake.calls.some((c) => c.method === 'POST'), 'nothing reached beeper-server');
  process.env.KLATCHLY_BEEPER_INAPP_SETUP = '0';
  try {
    for (const [path, body] of POSTS) assert.equal((await call(path, 'POST', body)).status, 404, path);
    const st = await call('/status');
    assert.deepEqual([st.body.state, st.body.action, st.body.inAppSetup], ['signed-out', 'terminal', false]);
  } finally {
    delete process.env.KLATCHLY_BEEPER_INAPP_SETUP;
  }
});

test('sign in again from the app: e-mail, code, the token kept in the data volume and used at once; nothing secret logged', async () => {
  await health.probe(); // ready: the account is known
  fake.signOut();
  await health.probe();
  let view: SetupView | undefined;
  const logs = await logsOf(async () => {
    const start = await call('/setup/start', 'POST');
    assert.deepEqual(start, { status: 200, body: { step: 'email', expectedUserID: '@me:beeper.com' } });
    assert.equal((await call('/setup/email', 'POST', { email: 'not an address' })).status, 400);
    const sent = await call('/setup/email', 'POST', { email: EMAIL });
    assert.deepEqual(sent.body, { step: 'code', email: 'm***@example.com' });
    assert.equal(fake.state.email, EMAIL);
    view = (await call('/setup')).body as unknown as SetupView;
    assert.deepEqual(view.flow, { step: 'code', email: 'm***@example.com', codesLeft: 3 });
    const wrong = await call('/setup/code', 'POST', { code: '000000' });
    assert.deepEqual(wrong, { status: 400, body: { error: 'code_rejected', codesLeft: 2 } });
    const ok = await call('/setup/code', 'POST', { code: '123456' });
    assert.deepEqual(ok, { status: 200, body: { userID: '@me:beeper.com', deviceID: 'DEVICE2', state: 'initializing', activated: true } });
    await health.probe();
    view = (await call('/setup')).body as unknown as SetupView;
  });
  const record = JSON.parse(readFileSync(dataPath(BEEPER_DATA_TOKEN), 'utf8')) as Record<string, string>;
  assert.equal(record.token, FRESH);
  assert.equal(statSync(dataPath(BEEPER_DATA_TOKEN)).mode & 0o777, 0o600);
  assert.deepEqual(currentToken(), { source: 'data', token: FRESH });
  assert.deepEqual([view!.state, view!.setupState, view!.tokenSource, view!.flow], ['needs-verification', 'needs-verification', 'data', undefined]);
  assert.ok(!JSON.stringify(view).includes(FRESH), 'the browser never gets the token');
  // Logged: the account and device; never the token, the code, the address.
  assert.match(logs, /in-app sign-in user=@me:beeper.com device=DEVICE2/);
  assert.match(logs, /code sent to=m\*\*\*@example.com/);
  for (const secret of [FRESH, '123456', '000000', EMAIL, SECRET]) assert.ok(!logs.includes(secret), `not logged: ${secret}`);
  // The other devices are told; this one is not.
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0]!.skipped, ['this-session']);
  assert.match(pushes[0]!.text, /connecté depuis Klatchly \(@me:beeper.com, appareil DEVICE2\)/);
});

test('sign-in refusals: not signed out, three codes per sign-in, three sign-ins per 15 minutes, no account for the address', async () => {
  await health.probe(); // ready: the account is known
  assert.deepEqual((await call('/setup/start', 'POST')).body, { error: 'already_signed_in' });
  fake.signOut();
  assert.equal((await call('/setup/email', 'POST', { email: EMAIL })).body.error, 'no_sign_in');
  assert.equal((await call('/setup/start', 'POST')).status, 200);
  await call('/setup/email', 'POST', { email: EMAIL });
  for (const left of [2, 1, 0]) assert.deepEqual((await call('/setup/code', 'POST', { code: '999999' })).body, { error: 'code_rejected', codesLeft: left });
  assert.equal((await call('/setup/code', 'POST', { code: '123456' })).body.error, 'no_sign_in', 'the request is gone after three codes');
  assert.ok(!existsSync(dataPath(BEEPER_DATA_TOKEN)));
  fake.state.registrationRequired = true;
  assert.equal((await call('/setup/start', 'POST')).status, 200);
  await call('/setup/email', 'POST', { email: EMAIL });
  assert.deepEqual(await call('/setup/code', 'POST', { code: '123456' }), { status: 409, body: { error: 'registration_required' } });
  // A fourth sign-in within 15 minutes (the refused one counted too).
  assert.deepEqual(await call('/setup/start', 'POST'), { status: 429, body: { error: 'rate_limited' } });
});

test('ANOTHER account: its token kept aside (never used), every device alerted, the banner says so; the app cannot take it', async () => {
  await health.probe(); // ready as @me: the expected account
  fake.signOut();
  await health.probe();
  fake.state.next = { token: 'syt_other_account', userID: '@other:beeper.com', deviceID: 'DEVICE9' };
  await call('/setup/start', 'POST');
  await call('/setup/email', 'POST', { email: EMAIL });
  const logs = await logsOf(async () => {
    const r = await call('/setup/code', 'POST', { code: '123456' });
    assert.deepEqual(r.body, { userID: '@other:beeper.com', deviceID: 'DEVICE9', state: 'initializing', activated: false });
  });
  assert.ok(!existsSync(dataPath(BEEPER_DATA_TOKEN)), 'not the data token');
  assert.equal(JSON.parse(readFileSync(dataPath(BEEPER_PENDING_TOKEN), 'utf8')).token, 'syt_other_account');
  assert.equal(statSync(dataPath(BEEPER_PENDING_TOKEN)).mode & 0o777, 0o600);
  assert.deepEqual(currentToken(), { source: 'secret', token: SECRET });
  await health.probe();
  const st = (await call('/status')).body as unknown as StatusReply;
  assert.deepEqual([st.state, st.otherAccount, st.action], ['token-rejected', '@other:beeper.com', 'terminal']);
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0]!.skipped, [], 'every device, this one too');
  assert.match(pushes[0]!.text, /AUTRE compte \(@other:beeper.com\)/);
  assert.match(logs, /ANOTHER account.*user=@other:beeper.com device=DEVICE9 expected=@me:beeper.com/);
  assert.ok(!logs.includes('syt_other_account'));
  // No route of the app activates it: verifying refuses (no token works), and a new sign-in is refused too.
  assert.equal((await call('/setup/verify', 'POST')).body.error, 'beeper_signed_out');
  assert.equal((await call('/setup/start', 'POST')).body.error, 'already_signed_in');
  assert.ok(!existsSync(dataPath(BEEPER_DATA_TOKEN)));
});

test('verify with another device: requested, the emojis, they match; only the actions on offer; never once ready', async () => {
  fake.state.setup = 'needs-verification';
  assert.equal((await call('/setup/verifications/ver-1/sas-confirm', 'POST')).status, 404, 'no such verification');
  const r = await call('/setup/verify', 'POST');
  assert.equal(r.status, 200);
  const id = (r.body.verification as { id: string }).id;
  assert.equal(JSON.parse(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/app/setup/verifications')!.body).purpose, 'login');
  let view = (await call('/setup')).body as unknown as SetupView;
  assert.deepEqual(view.verifications.map((v) => [v.id, v.state, v.availableActions]), [[id, 'requested', ['cancel']]]);
  // Not on offer yet: refused here, nothing posted upstream.
  const posts = () => fake.calls.filter((c) => c.method === 'POST' && c.path.startsWith(`/v1/app/setup/verifications/${id}/`)).length;
  assert.deepEqual(await call(`/setup/verifications/${id}/sas-confirm`, 'POST'), { status: 409, body: { error: 'not_available' } });
  assert.equal(posts(), 0);
  assert.equal((await call(`/setup/verifications/${id}/explode`, 'POST')).status, 400);
  fake.phoneAccepts(id);
  view = (await call('/setup')).body as unknown as SetupView;
  assert.deepEqual([view.verifications[0]!.state, view.verifications[0]!.emojis, view.verifications[0]!.decimals], ['sas_ready', '🐶🐱🦁🐎🦄🐷🐘', '1234 5678 9012']);
  assert.equal((await call(`/setup/verifications/${id}/sas-confirm`, 'POST')).status, 200);
  // Confirmed: the state is read again by itself (the page may be closed).
  await until(() => health.health === 'ready', 'ready without asking');
  view = (await call('/setup')).body as unknown as SetupView;
  assert.deepEqual([view.state, view.verifications], ['ready', []], 'ready: no verification shown');
  // Once ready, an incoming request is not shown nor acted on.
  const inc = fake.incoming();
  assert.deepEqual((await call('/setup')).body.verifications, []);
  assert.deepEqual((await call(`/setup/verifications/${inc.id}/accept`, 'POST')).body, { error: 'not_verifying' });
});

test('an incoming request: accept, compare, they don’t match (cancel); beeper-server refusing the token is a 502', async () => {
  fake.state.setup = 'needs-verification';
  const inc = fake.incoming();
  let view = (await call('/setup')).body as unknown as SetupView;
  assert.deepEqual(view.verifications.map((v) => [v.direction, v.otherDevice?.name, v.availableActions]), [['incoming', 'Pixel', ['accept', 'cancel']]]);
  assert.equal((await call(`/setup/verifications/${inc.id}/accept`, 'POST')).status, 200);
  assert.equal((await call(`/setup/verifications/${inc.id}/sas-start`, 'POST')).status, 200);
  assert.equal((await call(`/setup/verifications/${inc.id}/cancel`, 'POST')).status, 200);
  view = (await call('/setup')).body as unknown as SetupView;
  assert.deepEqual([view.verifications[0]!.state, view.verifications[0]!.error], ['cancelled', 'The user cancelled the verification']);
  // The token refused meanwhile: never a 401/403 for the browser.
  fake.state.tokens.clear();
  const r = await call('/setup/verify', 'POST');
  assert.ok(r.status !== 401 && r.status !== 403);
  assert.equal(r.body.error, 'beeper_signed_out');
});

test('the recovery key: forwarded once, never logged nor echoed; 5 per hour; a 1 KiB body at most', async () => {
  fake.state.setup = 'needs-secrets';
  const KEY = fake.state.recoveryKey;
  let bodies = '';
  const logs = await logsOf(async () => {
    const bad = await call('/setup/recovery-key', 'POST', { recoveryKey: 'wrong key' });
    assert.deepEqual(bad, { status: 400, body: { error: 'recovery_key_rejected' } });
    const ok = await call('/setup/recovery-key', 'POST', { recoveryKey: KEY });
    bodies = JSON.stringify(ok);
    assert.equal(ok.status, 200);
  });
  assert.ok(!logs.includes(KEY) && !logs.includes('wrong key') && !bodies.includes(KEY));
  assert.equal((await call('/setup/recovery-key', 'POST', { recoveryKey: 'x'.repeat(2000) })).status, 413);
  fake.state.setup = 'needs-secrets';
  for (let i = 0; i < 3; i++) await call('/setup/recovery-key', 'POST', { recoveryKey: 'nope' });
  assert.deepEqual(await call('/setup/recovery-key', 'POST', { recoveryKey: 'nope' }), { status: 429, body: { error: 'rate_limited' } });
});

test('verification actions: 30 per minute', async () => {
  fake.state.setup = 'needs-verification';
  let last = 0;
  for (let i = 0; i < 31; i++) last = (await call('/setup/verify', 'POST')).status;
  assert.equal(last, 429);
});


// ── The expected account (the same-account guard), from the review of 2026-11-27 ──

const identityOf = () => readIdentity()?.userID;
/** Signs the fake beeper-server out and runs an in-app sign-in to the end: the code step's answer. */
async function signInHere(): Promise<Record<string, unknown>> {
  fake.signOut();
  await health.probe();
  const start = await call('/setup/start', 'POST');
  if (start.status !== 200) return start.body;
  await call('/setup/email', 'POST', { email: EMAIL });
  return (await call('/setup/code', 'POST', { code: '123456' })).body;
}

test('the expected account is seeded from the data token, or from the token in use in any state, never from a public reply', async () => {
  // The data token's record names its account: that is the expected one.
  writeTokenRecord(dataPath(BEEPER_DATA_TOKEN), { token: 'data-token', userID: '@me:beeper.com', deviceID: 'D' });
  assert.equal(expectedIdentity()?.userID, '@me:beeper.com');
  assert.equal(identityOf(), '@me:beeper.com', 'recorded');
  clean();
  // The token in use, beeper-server not ready yet: matrix.userID is there already.
  fake.state.setup = 'needs-verification';
  await health.probe();
  assert.equal(identityOf(), '@me:beeper.com');
  clean();
  // beeper-server signed in elsewhere (our token refused): its public reply says nothing of the account.
  fake.reset(['someone-elses-token']);
  await health.probe();
  assert.equal(identityOf(), undefined);
});

test('ANOTHER account read with the token in use never replaces the expected one: logged and alerted once', async () => {
  await health.probe();
  assert.equal(identityOf(), '@me:beeper.com');
  const alerts: string[] = [];
  health.start(async (f) => (alerts.push(f({ sessionHash: 'x' })!.body), {}), () => {});
  try {
    fake.state.userID = '@other:beeper.com';
    let logs = await logsOf(async () => void (await health.probe()));
    assert.equal(identityOf(), '@me:beeper.com', 'kept');
    assert.match(logs, /token in use is ANOTHER account: expected account kept user=@other:beeper.com expected=@me:beeper.com/);
    logs = await logsOf(async () => void (await health.probe()));
    assert.ok(!/ANOTHER account/.test(logs), 'said once');
    assert.equal(alerts.filter((a) => /@other:beeper.com/.test(a)).length, 1);
    assert.match(alerts.find((a) => /@other/.test(a))!, /reset-identity/);
    // The in-app guard still expects the owner's account.
    assert.equal(((await call('/status')).body as unknown as StatusReply).expectedUserID, '@me:beeper.com');
  } finally {
    health.stop();
  }
});

test('no expected account while a token exists (an install from before the guard, signed out): the app refuses to sign in', async () => {
  fake.signOut();
  await health.probe();
  assert.equal(identityOf(), undefined);
  assert.deepEqual(await call('/setup/start', 'POST'), { status: 409, body: { error: 'no_expected_account' } });
  assert.ok(!fake.calls.some((c) => c.path === '/v1/app/setup/start'), 'nothing started at beeper-server');
});

test('a first install (no token file content, no account known): Klatchly runs signed out; the first sign-in is recorded at once', async () => {
  const empty = join(mkdtempSync(join(tmpdir(), 'klatchly-empty-')), 'beeper-token');
  writeFileSync(empty, ''); // Compose needs the secret file to exist: an empty placeholder
  const saved = process.env.KLATCHLY_TOKEN_FILE;
  process.env.KLATCHLY_TOKEN_FILE = empty;
  try {
    reloadToken();
    assert.deepEqual(tokenCandidates(), []);
    assert.equal(tokenProblem(), null, 'the connector runs');
    assert.equal(currentToken(), null);
    fake.state.next = { token: FRESH, userID: '@new:beeper.com', deviceID: 'NEW1' };
    const r = await signInHere();
    assert.deepEqual(r, { userID: '@new:beeper.com', deviceID: 'NEW1', state: 'initializing', activated: true });
    assert.equal(identityOf(), '@new:beeper.com', 'recorded before any check');
    assert.deepEqual(currentToken(), { source: 'data', token: FRESH });
    // A sign-in to yet another account from then on is kept aside.
    fake.state.next = { token: 'syt_third', userID: '@third:beeper.com', deviceID: 'T' };
    assert.equal((await signInHere()).activated, false);
    assert.equal(identityOf(), '@new:beeper.com');
  } finally {
    process.env.KLATCHLY_TOKEN_FILE = saved;
    reloadToken();
  }
});

test('a token file changed from the terminal is picked up by a stat check (every 30 s), without waiting for the next probe', async () => {
  await health.probe();
  assert.equal(currentToken()?.source, 'secret');
  assert.equal(health.checkFiles(), undefined, 'nothing changed: nothing sent');
  fake.state.tokens.add('terminal-token');
  writeTokenRecord(dataPath(BEEPER_DATA_TOKEN), { token: 'terminal-token', userID: '@me:beeper.com', deviceID: 'D' });
  const before = fake.calls.length;
  await health.checkFiles();
  assert.deepEqual(currentToken(), { source: 'data', token: 'terminal-token' });
  assert.ok(fake.calls.length > before);
  assert.ok(PROBE_SETUP_MS <= 10_000, 'a shorter check while on its way');
});

test('an upload while signed out: 502 beeper_signed_out, not an internal error', async () => {
  fake.signOut();
  await health.probe();
  const body = new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(new Uint8Array([1, 2, 3])), c.close()) });
  assert.deepEqual(await streamUpload({ body, size: 3, name: 'a.bin' }, new AbortController().signal), { status: 502, body: { error: 'beeper_signed_out' } });
});

test('beeper-server back from down: the persistent socket starts over at once (backoff reset)', async () => {
  const k = beeper.modules.find((m) => m.type === 'connector')!;
  await k.start!({ provider: () => undefined, push: async () => ({ sent: 0, failed: 0, skipped: 0 }), toBrowsers: () => {}, feed: { event: () => {}, toBrowsers: () => {} } });
  try {
    await until(() => fake.sockets.length === 1, 'connected');
    await fake.close();
    assert.equal(await health.probe(), 'down');
    // Several failed reconnects meanwhile would have grown the backoff.
    await new Promise((r) => setTimeout(r, 3500));
    fake = await startFakeBeeper({ port: PORT, tokens: [SECRET] });
    await health.probe();
    await until(() => fake.sockets.length === 1, 'reconnected right after the probe');
  } finally {
    await k.stop!();
    closeLiveSessions();
  }
});
