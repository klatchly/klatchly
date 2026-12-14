import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { ConnectorError, dataPath, type LoginSession } from '#core/sdk.js';
import { flushAccounts, noteAccountList, resetAccountsForTests } from '../server/accounts.js';
import { ageLoginCachesForTests, bridgeOfAccount, login, lostBridges, resetLoginsForTests, setLoginTimingForTests, stopLogins, withLogins } from '../server/login.js';
import { reloadToken } from '../server/upstream.js';
import { resetHealthForTests } from '../server/health.js';
import { startFakeBeeper, type FakeBeeper } from '../../../test/fakebeeper.js';

// Signing accounts in through beeper-server's bridges (server/login.ts, the connector's `login`, API 2.7) against the
// stateful fake (test/fakebeeper.ts): the targets, a QR session whose long wait is held by the server and ends
// complete (a new account listed), expired, failed or with a new code; a form then a code to type; a browser sign-in;
// one session per bridge; cancel; an account reconnected in place only while listed; the local bridges that lost
// their account; the logins that need a sign-in surfacing as reconnect_required; a wait that meets beeper-server
// restarting (right after the sign-in went through, or not) checked rather than failed. Never GET …/login-flows; the
// logs never carry a QR payload.

const PORT = Number(new URL(process.env.KLATCHLY_UPSTREAM!).port);
let fake: FakeBeeper;

async function logsOf<T>(f: () => Promise<T>): Promise<{ v: T; logs: string }> {
  const out: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string | Uint8Array) => (out.push(String(s)), true)) as typeof process.stdout.write;
  try {
    return { v: await f(), logs: out.join('') };
  } finally {
    process.stdout.write = write;
  }
}

/** The session once it is no longer waiting on the phone (the server's own wait answered). */
async function settled(id: string, ok: (s: LoginSession) => boolean = (s) => s.status !== 'waiting_for_display'): Promise<LoginSession> {
  for (let i = 0; i < 300; i++) {
    const s = await login.state(id);
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('timed out');
}

before(async () => {
  fake = await startFakeBeeper({ port: PORT });
});
after(async () => {
  await stopLogins();
  await fake.close();
});
beforeEach(() => {
  resetLoginsForTests();
  // A lost connection checked for 1.5 s (90 s in production), asked again every 20 to 100 ms.
  setLoginTimingForTests({ verifyMs: 1500, backoffMs: 20, maxBackoffMs: 100 });
  resetHealthForTests();
  resetAccountsForTests();
  rmSync(dataPath('beeper-accounts.json'), { force: true });
  fake.reset();
  reloadToken();
});

test('targets: the bridges, with hints for the known ones; a browser sign-in is not available here', async () => {
  const t = await login.targets();
  assert.deepEqual(
    t.map((x) => [x.id, x.name, x.provider, x.available]),
    [
      ['signal', 'Signal', 'cloud', true],
      ['local-signal', 'Signal', 'local', true],
      ['local-whatsapp', 'WhatsApp', 'local', true],
      ['instagramgo', 'Instagram', 'cloud', false],
    ],
  );
  const signal = t.find((x) => x.id === 'local-signal')!;
  assert.match(signal.hint!.en!, /Linked devices/);
  assert.match(signal.hint!.fr!, /Appareils liés/);
  assert.equal(signal.codeLifetime, 60);
  assert.equal(fake.state.loginFlowsAsked, 0);
});

test('a QR session: shown at once, the long wait held by the server, complete with the new account listed; nothing of the code logged', async () => {
  fake.state.holdWaits = true;
  const { v: s, logs } = await logsOf(() => login.start({ target: 'local-signal' }));
  assert.equal(s.status, 'waiting_for_display');
  assert.equal(s.target, 'local-signal');
  assert.ok(s.step?.type === 'display_and_wait' && s.step.display.type === 'qr' && s.step.display.data.startsWith('sgnl://'));
  const payload = s.step.type === 'display_and_wait' && s.step.display.type === 'qr' ? s.step.display.data : '';
  // The wait is under way upstream; the state still shows the code.
  for (let i = 0; i < 50 && !fake.calls.some((c) => c.path.endsWith('/steps/fi.mau.qr')); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await login.state(s.id)).status, 'waiting_for_display');
  const { logs: more } = await logsOf(async () => {
    assert.equal(fake.finishWait('complete'), 1);
    const done = await settled(s.id);
    assert.equal(done.status, 'complete');
    assert.match(done.accountID!, /^local-signal_ba_new/);
  });
  for (const l of [logs, more]) {
    assert.ok(!l.includes(payload) && !l.includes('fake-key'), 'no payload in the logs');
    assert.ok(!l.includes(s.id), 'no session id in the logs');
  }
  assert.match(logs, /beeper login started bridge=local-signal reconnect=false status=waiting_for_display step=display_and_wait/);
  assert.match(more, /beeper login ended bridge=local-signal status=complete/);
  assert.equal(fake.state.accounts.length, 1);
  assert.equal(fake.state.loginFlowsAsked, 0, 'never GET login-flows');
  const created = [...fake.state.loginSessions.values()][0]!.created;
  assert.deepEqual(created, {}, "no flow given (beeper-server's default), no account id for a new login");
});

test('a QR code that expires, a bridge that fails, a refreshed code: the state says so', async () => {
  fake.state.qrOutcome = 'expire';
  let s = await login.start({ target: 'local-signal' });
  let end = await settled(s.id);
  assert.deepEqual([end.status, end.error?.code], ['failed', 'LOGIN_TIMEOUT']);

  // A failure beeper-server says (not a lost connection): at once, nothing checked.
  fake.state.qrOutcome = 'fail';
  const { v: failed, logs } = await logsOf(async () => {
    const x = await login.start({ target: 'local-signal' });
    return settled(x.id);
  });
  assert.deepEqual([failed.status, failed.error?.code, failed.verifying], ['failed', 'BRIDGE_ERROR', undefined]);
  assert.ok(!/login verifying/.test(logs), 'not checked');
  assert.ok(!fake.calls.some((c) => c.method === 'GET' && /\/login-sessions\/[^/]+$/.test(c.path)), 'the session not asked again');

  fake.state.holdWaits = true;
  s = await login.start({ target: 'local-signal' });
  const first = s.step?.type === 'display_and_wait' && s.step.display.type === 'qr' ? s.step.display.data : '';
  for (let i = 0; i < 50 && fake.finishWait('refresh') === 0; i++) await new Promise((r) => setTimeout(r, 10));
  const next = await settled(s.id, (x) => x.step?.type === 'display_and_wait' && x.step.display.type === 'qr' && x.step.display.data !== first);
  assert.equal(next.status, 'waiting_for_display', 'a new code, still waiting');
  await login.cancel(s.id);
});

test('a failure seen here only (a server error on the wait or on a form) cancels the session on beeper-server', async () => {
  const cancelled = (lsid: string) => fake.calls.some((c) => c.method === 'DELETE' && c.path.endsWith(`/login-sessions/${lsid}`));
  fake.state.qrOutcome = 'error';
  const s = await login.start({ target: 'local-signal' });
  const end = await settled(s.id);
  assert.deepEqual([end.status, end.error?.code], ['failed', 'UNAVAILABLE']);
  // A 503 is checked: the session still live there, its wait resumed (twice), then failed as before.
  assert.equal(fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/steps/fi.mau.qr')).length, 3, 'the wait resumed twice');
  const [ls] = [...fake.state.loginSessions.values()];
  for (let i = 0; i < 100 && !cancelled(ls!.loginSessionID); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(ls!.status, 'cancelled', 'not left live upstream');
  // A new code: a new session, the old one not left behind.
  fake.state.qrOutcome = 'complete';
  fake.state.holdWaits = true;
  const again = await login.start({ target: 'local-signal' });
  assert.ok([...fake.state.loginSessions.values()].filter((x) => x.status !== 'cancelled').length === 1, 'one live session on the bridge');
  await login.cancel(again.id);

  // A form whose submit meets a server error (not a refused value): failed, and cancelled upstream.
  const f = await login.start({ target: 'local-whatsapp' });
  const fls = [...fake.state.loginSessions.values()].at(-1)!;
  fake.state.failPaths.add(`/v1/bridges/local-whatsapp/login-sessions/${fls.loginSessionID}/steps/fi.mau.phone`);
  const checking = await login.submit(f.id, 'fi.mau.phone', { phone_number: '+15550100000' });
  assert.deepEqual([checking.status, checking.verifying, checking.step], ['waiting_for_display', true, undefined], 'a 503: checked first');
  const r = await settled(f.id, (x) => !x.verifying);
  assert.deepEqual([r.status, r.error?.code], ['failed', 'UNAVAILABLE'], 'the session still at its form: the failure stands');
  for (let i = 0; i < 100 && !cancelled(fls.loginSessionID); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(fls.status, 'cancelled');
  // Cancelled once: not again when the page leaves.
  await new Promise((r) => setTimeout(r, 50));
  const before = fake.calls.filter((c) => c.method === 'DELETE').length;
  await login.cancel(f.id);
  assert.equal(fake.calls.filter((c) => c.method === 'DELETE').length, before, 'already cancelled: not again');
});

test('a bridge that keeps refreshing its code: after the last one, expired (a new code offered), cancelled upstream', async () => {
  fake.state.qrOutcome = 'refresh';
  const s = await login.start({ target: 'local-signal' });
  const end = await settled(s.id, (x) => x.status !== 'waiting_for_display');
  assert.deepEqual([end.status, end.error?.code], ['failed', 'expired']);
  const waits = fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/steps/fi.mau.qr')).length;
  assert.equal(waits, 20, 'MAX_WAITS long calls, then given up');
  const [ls] = [...fake.state.loginSessions.values()];
  for (let i = 0; i < 100 && ls!.status !== 'cancelled'; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(ls!.status, 'cancelled');
});

test('one session per bridge; cancel reaches beeper-server; an unknown session is a 404', async () => {
  fake.state.holdWaits = true;
  const a = await login.start({ target: 'local-signal' });
  const b = await login.start({ target: 'local-signal' });
  const [first, second] = [...fake.state.loginSessions.values()];
  assert.equal(first!.status, 'cancelled', 'the first one cancelled upstream');
  await assert.rejects(login.state(a.id), (e: unknown) => e instanceof ConnectorError && e.status === 404);
  await login.cancel(b.id);
  assert.equal(second!.status, 'cancelled');
  await assert.rejects(login.state(b.id), (e: unknown) => e instanceof ConnectorError && e.code === 'no_login');
  fake.finishWait('complete');
  assert.equal(fake.state.accounts.length, 0, 'a cancelled session completes nothing');
});

test('a form then a code to type: a refused value leaves the form; a wrong step is refused', async () => {
  fake.state.holdWaits = true;
  const s = await login.start({ target: 'local-whatsapp' });
  assert.equal(s.status, 'waiting_for_input');
  assert.ok(s.step?.type === 'user_input');
  assert.deepEqual(s.step.fields.map((f) => f.id), ['phone_number']);
  await assert.rejects(login.submit(s.id, 'fi.mau.phone', { phone_number: 'nope' }), (e: unknown) => e instanceof ConnectorError && e.status === 422 && e.code === 'INVALID_PHONE');
  assert.equal((await login.state(s.id)).status, 'waiting_for_input');
  await assert.rejects(login.submit(s.id, 'other-step', { phone_number: '+15550100000' }), (e: unknown) => e instanceof ConnectorError && e.code === 'bad_step');
  const next = await login.submit(s.id, 'fi.mau.phone', { phone_number: '+15550100000' });
  assert.ok(next.step?.type === 'display_and_wait' && next.step.display.type === 'code' && next.step.display.data === 'ABCD-EFGH');
  for (let i = 0; i < 50 && fake.finishWait('complete') === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await settled(s.id)).status, 'complete');
});

test('a browser sign-in (cookies): said, not done here', async () => {
  const s = await login.start({ target: 'instagramgo' });
  assert.deepEqual([s.status, s.step?.type], ['waiting_for_cookies', 'cookies']);
  await login.cancel(s.id);
});

test('reconnecting an account: in place while beeper-server lists it; a lost one gets a new login on its bridge', async () => {
  assert.equal(bridgeOfAccount('local-signal_ba_abc123'), 'local-signal');
  assert.equal(bridgeOfAccount('slackgo.T1-U1'), undefined);
  fake.state.accounts = [{ accountID: 'whatsapp-1', network: 'WhatsApp', status: 'reconnect_required', bridge: { id: 'local-whatsapp', type: 'whatsapp', provider: 'local' } }];
  const listed = await login.start({ accountID: 'whatsapp-1' });
  assert.equal(listed.target, 'local-whatsapp', 'its bridge from the listing');
  assert.deepEqual([...fake.state.loginSessions.values()].at(-1)!.created, { accountID: 'whatsapp-1' });
  await login.cancel(listed.id);
  fake.state.holdWaits = true;
  const lost = await login.start({ accountID: 'local-signal_ba_gone' });
  assert.equal(lost.target, 'local-signal', 'its bridge from its id');
  assert.deepEqual([...fake.state.loginSessions.values()].at(-1)!.created, {}, 'a new login: the old account is gone');
  await login.cancel(lost.id);
  await assert.rejects(login.start({ accountID: 'slackgo.T1-U1' }), (e: unknown) => e instanceof ConnectorError && e.code === 'no_target');
});

test('the local bridges that lost their account; logins that need a sign-in show as reconnect_required', async () => {
  noteAccountList(['local-signal_ba_older', 'local-signal_ba_old', 'matrix']);
  flushAccounts();
  assert.deepEqual(await lostBridges(), [{ id: 'local-signal', name: 'Signal', type: 'signal' }]);
  const targets = await login.targets();
  assert.deepEqual(targets.find((x) => x.id === 'local-signal')!.lostAccountIDs, ['local-signal_ba_old'], 'its latest account only (an older one was replaced), for the accounts page');
  assert.ok(targets.every((x) => x.id === 'local-signal' || !x.lostAccountIDs), 'only there (a cloud bridge never)');
  fake.state.accounts = [{ accountID: 'local-signal_ba_new1', network: 'Signal', status: 'connected', bridge: { id: 'local-signal', type: 'signal', provider: 'local' } }];
  resetLoginsForTests();
  assert.deepEqual(await lostBridges(), [], 'reconnected');

  fake.state.accounts = [{ accountID: 'wa-1', network: 'WhatsApp', status: 'connected', bridge: { id: 'local-whatsapp', type: 'whatsapp', provider: 'local' } }];
  fake.state.logins = {
    'local-whatsapp': [{ loginID: 'l1', bridgeID: 'local-whatsapp', status: 'needs_login', statusText: 'Signed out on the phone', accountIDs: ['wa-1'], removeScopes: [] }],
    'local-signal': [{ loginID: 'l2', bridgeID: 'local-signal', status: 'logged_out', accountIDs: ['local-signal_ba_x'], removeScopes: [] }],
  };
  resetLoginsForTests();
  const list = await withLogins(fake.state.accounts as never);
  assert.deepEqual(
    list.map((a) => [a.accountID, a.status, a.statusText, a.bridge?.id]),
    [
      ['wa-1', 'reconnect_required', 'Signed out on the phone', 'local-whatsapp'],
      ['local-signal_ba_x', 'reconnect_required', undefined, 'local-signal'],
    ],
  );
  assert.ok(fake.calls.every((c) => !c.path.endsWith('/logins') || c.path.startsWith('/v1/bridges/local-')), 'only local bridges asked');
  assert.equal(fake.state.loginFlowsAsked, 0);
});

test('a passing failure of the bridges or of their logins keeps what they said last (no false "back"), a while only', async () => {
  fake.state.accounts = [{ accountID: 'wa-1', network: 'WhatsApp', status: 'connected', bridge: { id: 'local-whatsapp', type: 'whatsapp', provider: 'local' } }];
  fake.state.logins = { 'local-whatsapp': [{ loginID: 'l1', bridgeID: 'local-whatsapp', status: 'needs_login', accountIDs: ['wa-1'], removeScopes: [] }] };
  const status = async () => (await withLogins(fake.state.accounts as never)).map((a) => a.status);
  assert.deepEqual(await status(), ['reconnect_required']);
  // The logins' read fails once their TTL ran out: the last answer stands.
  fake.state.failPaths.add('/v1/bridges/local-whatsapp/logins');
  ageLoginCachesForTests(61_000);
  assert.deepEqual(await status(), ['reconnect_required'], 'logins failing: not connected again');
  // The bridges' read fails too.
  fake.state.failPaths.add('/v1/bridges');
  ageLoginCachesForTests(1000);
  assert.deepEqual(await status(), ['reconnect_required'], 'bridges failing: not connected again');
  // Failing for longer than that: the accounts as listed.
  ageLoginCachesForTests(10 * 60_000);
  assert.deepEqual(await status(), ['connected']);
  fake.state.failPaths.clear();
  assert.deepEqual(await status(), ['reconnect_required'], 'read again once it answers');
});

// ── beeper-server restarting mid-login (4.3.284 panics right after a local bridge's sign-in, 2026-12-01) ──

const deletes = () => fake.calls.filter((c) => c.method === 'DELETE').length;

test('beeper-server restarts right after the sign-in: checked, complete with the new account; nothing cancelled, no payload logged', async () => {
  fake.state.holdWaits = true;
  fake.state.restartMs = 200;
  const s = await login.start({ target: 'local-signal' });
  const payload = s.step?.type === 'display_and_wait' && s.step.display.type === 'qr' ? s.step.display.data : '';
  for (let i = 0; i < 50 && !fake.calls.some((c) => c.path.endsWith('/steps/fi.mau.qr')); i++) await new Promise((r) => setTimeout(r, 10));
  const { v: done, logs } = await logsOf(async () => {
    assert.equal(fake.finishWait('restart'), 1);
    const checking = await settled(s.id, (x) => !!x.verifying || x.status !== 'waiting_for_display');
    assert.deepEqual([checking.status, checking.verifying, checking.step], ['waiting_for_display', true, undefined], 'checking, not failed');
    return settled(s.id, (x) => !x.verifying && x.status !== 'waiting_for_display');
  });
  assert.equal(done.status, 'complete');
  assert.match(done.accountID!, /^local-signal_ba_new/);
  assert.match(logs, /beeper login verifying bridge=local-signal code=http_error/);
  assert.match(logs, /beeper login verified bridge=local-signal outcome=complete account=new/);
  assert.match(logs, /beeper login ended bridge=local-signal status=complete/);
  assert.ok(!/login cancel/.test(logs), 'no cancel (failed) logged');
  assert.ok(!logs.includes(payload) && !logs.includes('fake-key') && !logs.includes(done.accountID!), 'no payload, no account id in the logs');
  assert.equal(deletes(), 0, 'nothing cancelled upstream');
  // The bridges read again: the Signal bridge no longer lost.
  assert.deepEqual(await lostBridges(), []);
  assert.equal(fake.state.loginFlowsAsked, 0);
});

test('beeper-server restarts during a reconnect: the account back to connected is the answer', async () => {
  fake.state.accounts = [{ accountID: 'local-signal_ba_old', network: 'Signal', status: 'reconnect_required', bridge: { id: 'local-signal', type: 'signal', provider: 'local' } }];
  fake.state.qrOutcome = 'restart';
  const s = await login.start({ accountID: 'local-signal_ba_old' });
  assert.equal(s.target, 'local-signal');
  const done = await settled(s.id, (x) => !x.verifying && x.status !== 'waiting_for_display');
  assert.deepEqual([done.status, done.accountID], ['complete', 'local-signal_ba_old']);
  assert.equal(deletes(), 0);
});

test('beeper-server restarts and nothing was signed in: failed with upstream_restarted_unknown, no cancel sent', async () => {
  fake.state.accounts = [{ accountID: 'local-signal_ba_old', network: 'Signal', status: 'reconnect_required', bridge: { id: 'local-signal', type: 'signal', provider: 'local' } }];
  fake.state.qrOutcome = 'crash';
  const { v: end, logs } = await logsOf(async () => {
    const s = await login.start({ accountID: 'local-signal_ba_old' });
    return settled(s.id, (x) => !x.verifying && x.status !== 'waiting_for_display');
  });
  assert.deepEqual([end.status, end.error?.code], ['failed', 'upstream_restarted_unknown']);
  assert.match(logs, /beeper login verified bridge=local-signal outcome=unknown/);
  assert.match(logs, /beeper login ended bridge=local-signal status=failed code=upstream_restarted_unknown/);
  assert.ok(!/login cancel/.test(logs), 'no cancel (failed) logged');
  assert.equal(deletes(), 0, 'a session beeper-server forgot: not cancelled');
  assert.ok(fake.calls.some((c) => c.method === 'GET' && c.path === '/v1/accounts'), 'its accounts asked');
  // Leaving the page later sends nothing either.
  await login.cancel(end.id);
  assert.equal(deletes(), 0);
});

test('a new login whose bridge already had a connected account: that one is not taken for the new sign-in', async () => {
  fake.state.accounts = [{ accountID: 'local-signal_ba_other', network: 'Signal', status: 'connected', bridge: { id: 'local-signal', type: 'signal', provider: 'local' } }];
  fake.state.qrOutcome = 'crash';
  const s = await login.start({ target: 'local-signal' });
  const end = await settled(s.id, (x) => !x.verifying && x.status !== 'waiting_for_display');
  assert.deepEqual([end.status, end.error?.code], ['failed', 'upstream_restarted_unknown']);
});
