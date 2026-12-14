import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';
import { dataPath } from '#core/config.js';
import { connector } from '#core/registry.js';
import { fakeSource, testPackage } from '../../../test/fakesource.js';
import { createApp } from '#core/app.js';
import { sessions, store } from '#core/context.js';
import { sha256 } from '#core/sessions.js';
import { Registry } from '#core/registry.js';
import { mockUpstream } from '../../../test/mock.js';
import { load, plain } from '../../../test/sw-harness.js';
import { packages } from '../../packages.server.js';
import fr from '../locales/fr.js';
import { launch } from '../locales/launch.js';
import { networksSpace } from '../package.js';
import { accountSlug } from '../slug.js';
import { MISSING_AFTER_MS } from '../server/derive.js';
import { resetSinceForTests, setAccountsPush } from '../server/routes.js';

// The accounts package: always on when built in (no config), its space on both halves with the same URLs, its
// read-only API on a canned beeper-server through the core's chatSources (GET only: nothing else ever reaches
// upstream), its pages, notification targets and log paths (its catalogs and its two halves: ext/build.test.ts,
// test/boundary.test.ts). Neutral fake identities.

const WA_ID = 'local-whatsapp_ba_Q0FBQUFBQkFBQUFC';
const SLACK_ID = 'slackgo.T0001-U0001';
const PHONE = '+15550100000';
const ACCOUNTS = [
  {
    accountID: WA_ID,
    bridge: { id: 'local-whatsapp', type: 'whatsapp', provider: 'local' },
    network: 'WhatsApp',
    user: { id: 'wa-user-0001', phoneNumber: PHONE, fullName: 'Alex Sample', imgURL: 'file:///secret/avatar.jpg' },
    status: 'connected',
    capabilities: { reply: 1, edit: 1, reaction: 1, maxTextLength: 65536 },
  },
  { accountID: SLACK_ID, bridge: { id: 'slackgo', type: 'slackgo', provider: 'cloud' }, network: 'Slack', user: { id: 'U1', username: 'alex' }, status: 'reconnect_required', statusText: 'Sign in again' },
];
const chat = (id: string, accountID: string, over: Record<string, unknown> = {}) => ({
  id,
  accountID,
  network: 'x',
  title: `Chat ${id}`,
  type: 'single',
  participants: { items: [], hasMore: false, total: 0 },
  unreadCount: 0,
  lastActivity: '2026-01-01T00:00:00Z',
  preview: { text: 'message content never relayed' },
  ...over,
});
// Two pages of chats, to check the cursor is followed.
const PAGE1 = [chat('!a:x', WA_ID, { unreadCount: 2, lastActivity: '2026-01-03T00:00:00Z' }), chat('!b:x', SLACK_ID, { isArchived: true })];
const PAGE2 = [chat('!c:x', WA_ID, { type: 'group', isLowPriority: true })];

const up = mockUpstream({
  'GET /v1/accounts': () => [200, ACCOUNTS],
  // The beeper connector's accountStatus reads the local bridges' logins (none needing a sign-in here).
  'GET /v1/bridges': () => [200, { items: [{ id: 'local-whatsapp', type: 'whatsapp', provider: 'local', displayName: 'WhatsApp', status: 'connected', activeAccountCount: 1, supportsMultipleAccounts: false, accounts: [ACCOUNTS[0]] }] }],
  'GET /v1/bridges/local-whatsapp/logins': () => [200, { items: [{ loginID: 'l1', bridgeID: 'local-whatsapp', status: 'connected', accountIDs: [WA_ID], removeScopes: [] }] }],
  'GET /v1/chats': (req) => {
    const u = new URL(req.url!, 'http://x');
    const ids = u.searchParams.getAll('accountIDs');
    if (ids.length) return [200, { items: [...PAGE1, ...PAGE2].filter((c) => ids.includes(c.accountID)), hasMore: false, oldestCursor: null, newestCursor: null }];
    return u.searchParams.get('cursor') === 'c1'
      ? [200, { items: PAGE2, hasMore: false, oldestCursor: null, newestCursor: null }]
      : [200, { items: PAGE1, hasMore: true, oldestCursor: 'c1', newestCursor: null }];
  },
});
/**
 * What reached upstream, but the beeper connector's event socket (/v1/ws, opened at start), its health check
 * (/v1/app/setup) and the bridges it reads for the accounts page (/v1/bridges…, cached by the connector).
 */
const reads = () => up.calls.filter((c) => !c.url.startsWith('/v1/ws') && !c.url.startsWith('/v1/app/setup') && !c.url.startsWith('/v1/bridges'));
before(() => up.start());
after(() => up.stop());
beforeEach(() => {
  resetSinceForTests();
  up.calls.length = 0;
});

/** The whole build's app, started (the space gets its chatSources at start; a new start begins with no cache). */
// Its API reads a canned beeper-server through the build's beeper connector: those tests wait for a build with it.
const withBeeper = { skip: packages.some((p) => p.id === 'beeper') ? false : 'the build has no beeper package' };
const running: Registry[] = [];
/**
 * The build with Beeper as its only source: a package with a connector that is on without any config (one that sets
 * itself up in its Settings) would add a source of its own to the counts these tests check.
 */
const build = packages.filter((p) => p.id === 'beeper' || !p.modules.some((m) => m.type === 'connector'));
async function started(list = build) {
  const r = new Registry(list);
  const app = createApp(r);
  await r.start();
  running.push(r);
  return app;
}
afterEach(async () => {
  for (const r of running.splice(0)) await r.stop();
});

const sid = store.mutate((s) => sessions.create(s));
const call = (app: ReturnType<typeof createApp>, path: string, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { cookie: `sid=${sid}`, origin: 'http://localhost:3095', ...init.headers } });
const SPACE = { type: 'space', id: 'networks', path: '/networks', segment: '[A-Za-z0-9_-]{1,600}' };

/** What the server writes to stdout meanwhile (its logs). */
async function logsOf(run: () => Promise<void>): Promise<string> {
  const out: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string | Uint8Array) => (out.push(String(s)), true)) as typeof process.stdout.write;
  try {
    await run();
  } finally {
    process.stdout.write = write;
  }
  return out.join('');
}

test('the build lists accounts, on without any config, with its space', withBeeper, async () => {
  const app = await started();
  const listed = ((await (await call(app, '/api/extensions')).json()) as { packages: { id: string }[] }).packages;
  assert.deepEqual(listed.find((p) => p.id === 'accounts'), { id: 'accounts', active: true, modules: [SPACE] });
  for (const p of ['/networks', `/networks/${accountSlug(WA_ID)}`, `/networks/${accountSlug(SLACK_ID)}`]) assert.equal((await call(app, p)).status, 200, p);
  for (const p of [`/networks/${SLACK_ID}`, '/networks/a/b', '/networksx']) assert.equal((await call(app, p)).status, 404, p);
});

test('a build without it: no pages, no API (the core alone keeps its own /api/accounts)', withBeeper, async () => {
  const app = await started(build.filter((p) => p.id !== 'accounts'));
  assert.equal((await call(app, '/networks')).status, 404);
  assert.equal((await call(app, '/api/networks/overview')).status, 404);
  assert.equal((await call(app, '/api/accounts')).status, 200);
});

test('overview: the accounts cleaned, trouble first and counted; one upstream GET, no identity in the logs', withBeeper, async () => {
  const app = await started();
  let body: { accounts: Record<string, unknown>[]; trouble: number; sources: unknown[] } | undefined;
  const logs = await logsOf(async () => {
    const r = await call(app, '/api/networks/overview');
    assert.equal(r.status, 200);
    body = (await r.json()) as typeof body;
  });
  assert.equal(body!.trouble, 1);
  assert.deepEqual(body!.accounts.map((a) => [a.accountID, a.health, a.status]), [[SLACK_ID, 'trouble', 'reconnect_required'], [WA_ID, 'ok', 'connected']]);
  assert.deepEqual(body!.accounts[1]!.user, { fullName: 'Alex Sample', phoneNumber: PHONE });
  assert.equal(typeof body!.accounts[0]!.since, 'string');
  assert.deepEqual(body!.accounts.map((a) => a.source), ['beeper', 'beeper']);
  // The connectors that are on (only Beeper here), with their package's name.
  assert.deepEqual(body!.sources, [{ id: 'beeper', name: { en: 'Beeper (Desktop API)', fr: 'Beeper (API Desktop)' }, login: true, ok: true }]);
  const raw = JSON.stringify(body);
  for (const leak of ['imgURL', 'secret', 'capabilities', 'wa-user-0001']) assert.ok(!raw.includes(leak), leak);
  assert.deepEqual(reads().map((c) => `${c.method} ${c.url}`), ['GET /v1/accounts']);
  for (const leak of [PHONE, 'Alex', 'alex', WA_ID, SLACK_ID]) assert.ok(!logs.includes(leak), leak);
  // Cached for a moment: the badge and the space share it.
  await call(app, '/api/networks/overview');
  assert.equal(reads().length, 1);
});

test('stats: every page of the chat list, counted per account', withBeeper, async () => {
  const app = await started();
  const s = (await (await call(app, '/api/networks/stats')).json()) as { byAccount: Record<string, Record<string, unknown>>; complete: boolean };
  assert.ok(s.complete);
  assert.deepEqual(s.byAccount[WA_ID], { chats: 2, groups: 1, unreadChats: 1, unreadMessages: 2, lowPriority: 1, archived: 0, muted: 0, lastActivity: '2026-01-03T00:00:00.000Z' });
  assert.equal(s.byAccount[SLACK_ID]!.archived, 1);
  assert.equal(reads().length, 2);
  assert.match(reads()[1]!.url, /cursor=c1/);
});

test('one account: capabilities in plain terms, its recent chats without content; unknown or malformed ids refused', withBeeper, async () => {
  const app = await started();
  const r = await call(app, `/api/networks/account/${accountSlug(WA_ID)}`);
  assert.equal(r.status, 200);
  const d = (await r.json()) as { account: { accountID: string }; capabilities: { key: string }[]; recent: { id: string }[]; stats: { chats: number } };
  assert.equal(d.account.accountID, WA_ID);
  assert.deepEqual(d.capabilities.map((c) => c.key), ['reply', 'edit', 'reaction', 'maxTextLength']);
  assert.deepEqual(d.recent.map((c) => c.id), ['!a:x', '!c:x']);
  assert.equal(d.stats.chats, 2);
  assert.ok(!JSON.stringify(d).includes('message content'));
  assert.ok(reads().some((c) => c.url.includes(`accountIDs=${encodeURIComponent(WA_ID)}`)));
  assert.equal((await call(app, `/api/networks/account/${accountSlug('nobody')}`)).status, 404);
  assert.equal((await call(app, '/api/networks/account/_2E')).status, 400);
});

test('reading: nothing but GET reaches upstream; writes to the reading routes are not routes', withBeeper, async () => {
  const app = await started();
  for (const p of ['/api/networks/overview', '/api/networks/stats', `/api/networks/account/${accountSlug(WA_ID)}`]) {
    await call(app, p);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal((await call(app, p, { method, headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404, `${method} ${p}`);
  }
  assert.ok(reads().length > 0);
  assert.deepEqual([...new Set(reads().map((c) => c.method))], ['GET']);
  assert.deepEqual([...new Set(reads().map((c) => c.url.split('?')[0]))].sort(), ['/v1/accounts', '/v1/chats']);
  assert.ok(up.calls.every((c) => c.method === 'GET' || c.url.startsWith('/v1/ws')), 'the bridges: read only');
  assert.ok(!up.calls.some((c) => c.url.includes('login-flows') || c.url.includes('login-sessions')), 'no login asked');
});

test('an upstream failure is a 502, nothing cached', withBeeper, async () => {
  const app = await started();
  await up.stop();
  try {
    assert.equal((await call(app, '/api/networks/overview')).status, 502);
  } finally {
    await up.start();
  }
  assert.equal((await call(app, '/api/networks/overview')).status, 200);
});

/** A second source next to Beeper: one account, connected, whose chat list fails. */
function otherSource() {
  const k = connector({
    ...fakeSource({}, 'other').module,
    owns: (id) => id.startsWith('o:'),
    ownsAccount: (id) => id === 'other',
    accounts: async () => [{ accountID: 'other', network: 'Other', status: 'connected' }],
    listChats: async () => Promise.reject(new Error('list down')),
  });
  return testPackage({ id: 'other', order: 20, modules: [k] });
}

test('stats: a source whose count fails is named (its accounts unknown, not zero) and not kept; one without chats counts zero', withBeeper, async () => {
  let asked = 0;
  const failing = connector({
    ...fakeSource({}, 'flaky').module,
    owns: (id) => id.startsWith('f:'),
    ownsAccount: (id) => id === 'flaky',
    accounts: async () => [{ accountID: 'flaky', network: 'Flaky', status: 'connected' }],
    unreadChats: async () => (asked++, Promise.reject(new Error('count down'))),
  });
  const empty = connector({
    ...fakeSource({}, 'empty').module,
    owns: (id) => id.startsWith('e:'),
    ownsAccount: (id) => id === 'empty',
    accounts: async () => [{ accountID: 'empty', network: 'Empty', status: 'connected' }],
    unreadChats: async () => [],
  });
  const app = await started([...build, testPackage({ id: 'flaky', order: 20, modules: [failing] }), testPackage({ id: 'empty', order: 21, modules: [empty] })]);
  const s = (await (await call(app, '/api/networks/stats')).json()) as { byAccount: Record<string, unknown>; complete: boolean; failed?: string[] };
  assert.deepEqual(s.failed, ['flaky']);
  assert.ok(s.byAccount[WA_ID] && !s.byAccount.flaky && !s.byAccount.empty);
  // Not kept: the next ask counts it again.
  await call(app, '/api/networks/stats');
  assert.equal(asked, 2);
  // An account's page agrees with its card: unknown for the failed source, zeros for the one without chats.
  const flaky = (await (await call(app, `/api/networks/account/${accountSlug('flaky')}`)).json()) as { stats: unknown };
  assert.equal(flaky.stats, null);
  const none = (await (await call(app, `/api/networks/account/${accountSlug('empty')}`)).json()) as { stats: { chats: number; unreadChats: number } | null };
  assert.deepEqual([none.stats?.chats, none.stats?.unreadChats], [0, 0]);
});

test('a source that does not answer: the others listed, the badge counts it, its accounts say so (503), times kept', withBeeper, async () => {
  const app = await started([...build, otherSource()]);
  const first = (await (await call(app, '/api/networks/overview')).json()) as { accounts: { accountID: string; since: string }[]; trouble: number };
  assert.equal(first.trouble, 1);
  const since = first.accounts.find((a) => a.accountID === WA_ID)!.since;
  assert.equal(statSync(dataPath('accounts.json')).mode & 0o777, 0o600);
  // Its chat list failing: the page shows without recent chats.
  const other = await call(app, `/api/networks/account/${accountSlug('other')}`);
  assert.equal(other.status, 200);
  assert.deepEqual(((await other.json()) as { recent: unknown[] }).recent, []);
  await up.stop();
  try {
    // The cache (15 s) is the started space's: a fresh one reads again.
    resetSinceForTests();
    const app2 = await started([...build, otherSource()]);
    const r = await call(app2, '/api/networks/overview');
    assert.equal(r.status, 200);
    const o = (await r.json()) as { accounts: { accountID: string }[]; trouble: number; sources: { id: string; ok: boolean }[] };
    assert.deepEqual(o.sources.map((x) => [x.id, x.ok]), [['beeper', false], ['other', true]]);
    assert.deepEqual(o.accounts.map((a) => a.accountID), ['other']);
    // Beeper down counts as one thing to check.
    assert.equal(o.trouble, 1);
    const page = await call(app2, `/api/networks/account/${accountSlug(WA_ID)}`);
    assert.equal(page.status, 503);
    assert.deepEqual(await page.json(), { error: 'source_down' });
  } finally {
    await up.start();
  }
  resetSinceForTests();
  const app3 = await started([...build, otherSource()]);
  const back = (await (await call(app3, '/api/networks/overview')).json()) as { accounts: { accountID: string; since: string }[] };
  assert.equal(back.accounts.find((a) => a.accountID === WA_ID)!.since, since, 'since kept while Beeper was down');
});

test('off: its API answers 404 and its cache goes; on again, it reads afresh', withBeeper, async () => {
  const r = new Registry(packages);
  const app = createApp(r);
  await r.start();
  running.push(r);
  assert.equal((await call(app, '/api/networks/overview')).status, 200);
  assert.equal((await r.setEnabled('accounts', false)).ok, true);
  assert.equal((await call(app, '/api/networks/overview')).status, 404);
  assert.equal((await call(app, '/networks')).status, 404);
  up.calls.length = 0;
  assert.equal((await r.setEnabled('accounts', true)).ok, true);
  assert.equal((await call(app, '/api/networks/overview')).status, 200);
  assert.deepEqual(reads().map((c) => `${c.method} ${c.url}`), ['GET /v1/accounts'], 'not the answer cached before it went off');
});

test('Settings → Extensions: its name, version, and that it reads the chat sources', withBeeper, async () => {
  const app = await started();
  const d = ((await (await call(app, '/api/extensions/details')).json()) as { packages: { id: string; version: string; chatSources?: boolean; about?: { name: Record<string, string> } }[] }).packages.find((p) => p.id === 'accounts')!;
  assert.equal(d.version, '1.5.0');
  assert.equal(d.chatSources, true);
  assert.equal(d.about!.name.fr, 'Comptes et réseaux');
});

test('notifications may open the space; log paths keep no account ids', withBeeper, async () => {
  const r = new Registry(packages);
  const sw = load({ links: r.pushLinksScript() });
  const slug = accountSlug(SLACK_ID);
  for (const url of ['/networks', `/networks/${slug}`, '/networks/a.b', '/networks/a/b']) {
    await sw.fire('notificationclick', { action: '', notification: { data: { url }, close: () => {} } });
  }
  assert.deepEqual(plain(sw.opened), ['/networks', `/networks/${slug}`, '/', '/']);
  assert.equal(r.logPath(`/api/networks/account/${slug}`), '/api/networks/account/:id');
  assert.equal(r.logPath('/api/networks/overview'), '/api/networks/overview');
});

test('catalogs: plurals and interpolation (their shape: ext/build.test.ts)', () => {
  assert.equal(fr.summary(2), '2 comptes');
  assert.equal(launch.en!.settings, 'Networks');
  assert.equal(launch.fr!.settings, 'Réseaux');
});


test('GET /networks/qr/:source: 404 for a source without a sign-in QR code; a bad id refused; never cached', withBeeper, async () => {
  const app = await started();
  const r = await call(app, '/api/networks/qr/beeper');
  assert.equal(r.status, 404);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal((await call(app, '/api/networks/qr/BAD..id')).status, 404, 'not a source id: not routed');
});

// ── Missing accounts, alerts, Reconnect (1.4) ──

const LOST = 'local-net_ba_old';
const QR_DATA = 'sgnl://linkdevice?uuid=made-up&pub_key=made-up-key';

/** A source next to Beeper whose accounts the test changes, with a login (one QR code, then complete when told). */
function netSource() {
  const st = {
    accounts: [{ accountID: LOST, network: 'Net', status: 'connected', bridge: { id: 'local-net', type: 'net', provider: 'local' } }] as Record<string, unknown>[],
    done: false,
    /** Its upstream lost mid-step: checking whether the sign-in went through (2.8). */
    verifying: false,
    calls: [] as unknown[],
    lost: [] as string[],
  };
  const session = (id: string) =>
    st.done
      ? { id, target: 'local-net', status: 'complete', step: { type: 'complete' }, accountID: 'local-net_ba_new' }
      : st.verifying
        ? { id, target: 'local-net', status: 'waiting_for_display', verifying: true }
        : { id, target: 'local-net', status: 'waiting_for_display', step: { type: 'display_and_wait', stepID: 's1', display: { type: 'qr', data: QR_DATA } } };
  const k = connector({
    ...fakeSource({}, 'net').module,
    owns: (id) => id.startsWith('n:'),
    ownsAccount: (id) => id.startsWith('local-net'),
    accounts: async () => st.accounts as never,
    unreadChats: async () => [],
    login: {
      targets: async () => [
        { id: 'local-net', name: 'Net', provider: 'local', available: true, hint: { en: 'Open Net → Linked devices' }, codeLifetime: 60, ...(st.lost.length ? { lostAccountIDs: st.lost } : {}) },
        { id: 'cookie-net', name: 'Cookie Net', provider: 'cloud', available: false },
      ],
      start: async (req) => (st.calls.push(['start', req]), session('ns-1') as never),
      state: async (id) => session(id) as never,
      submit: async (id) => session(id) as never,
      cancel: async (id) => void st.calls.push(['cancel', id]),
    },
  });
  return { st, pkg: testPackage({ id: 'net', order: 20, modules: [k] }) };
}

const stepUp = (fresh: boolean) => store.mutate((s) => void (s.sessions.find((x) => x.hash === sha256(sid))!.authAt = fresh ? Date.now() : Date.now() - 3600_000));
const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('missing: an account seen connected, then no longer listed, stays as a card in trouble until forgotten; the file is private', withBeeper, async () => {
  const net = netSource();
  const app = await started([...build, net.pkg]);
  const ov = async () => (await (await call(app, '/api/networks/overview')).json()) as { accounts: { accountID: string; status: string; health: string; missing?: boolean; since: string; network: string; bridge?: unknown; user: unknown }[]; trouble: number };
  assert.ok((await ov()).accounts.some((a) => a.accountID === LOST && a.health === 'ok'));
  net.st.accounts = [];
  resetSinceForTests();
  let app2 = await started([...build, net.pkg]);
  // Not listed for a moment (a source restarting or syncing may list part of its accounts): not missing yet.
  const early = (await (await call(app2, '/api/networks/overview')).json()) as Awaited<ReturnType<typeof ov>>;
  assert.ok(!early.accounts.some((a) => a.accountID === LOST));
  assert.equal(early.trouble, 1, 'Slack only');
  // Still not listed ten minutes on (and across a restart): missing.
  const file = JSON.parse(readFileSync(dataPath('accounts.json'), 'utf8')) as { since: Record<string, { away?: number }> };
  assert.ok(file.since[LOST]!.away! > 0, 'since when it is away, kept');
  file.since[LOST]!.away! -= MISSING_AFTER_MS;
  writeFileSync(dataPath('accounts.json'), JSON.stringify(file), { mode: 0o600 });
  resetSinceForTests();
  app2 = await started([...build, net.pkg]);
  const o = (await (await call(app2, '/api/networks/overview')).json()) as Awaited<ReturnType<typeof ov>>;
  const lost = o.accounts.find((a) => a.accountID === LOST)!;
  assert.deepEqual([lost.status, lost.health, lost.missing, lost.network, lost.bridge, lost.user], ['missing', 'trouble', true, 'Net', { type: 'net', provider: 'local', id: 'local-net' }, {}]);
  assert.equal(o.trouble, 2, 'Slack and the missing one');
  assert.equal(statSync(dataPath('accounts.json')).mode & 0o777, 0o600);
  const page = (await (await call(app2, `/api/networks/account/${accountSlug(LOST)}`)).json()) as { account: { missing: boolean }; stats: unknown; recent: unknown[] };
  assert.deepEqual([page.account.missing, page.stats, page.recent], [true, null, []]);
  assert.equal((await call(app2, `/api/networks/forget/${accountSlug(WA_ID)}`, { method: 'POST' })).status, 404, 'only a missing account');
  assert.equal((await call(app2, `/api/networks/forget/${accountSlug(LOST)}`, { method: 'POST' })).status, 200);
  assert.ok(!(await (await call(app2, '/api/networks/overview')).json() as Awaited<ReturnType<typeof ov>>).accounts.some((a) => a.accountID === LOST));
});

test('alerts: an account in trouble for 3 minutes pushes once, in the device language; back pushes "back"', withBeeper, async () => {
  const net = netSource();
  const t = Date.now();
  writeFileSync(
    dataPath('accounts.json'),
    JSON.stringify({ since: { [LOST]: { status: 'connected', since: t - 3600_000, seen: t - 600_000, source: 'net', net: 'Net', bridge: { type: 'net', provider: 'local', id: 'local-net' }, ok: true, missing: true } }, alerts: { [LOST]: { since: t - 600_000 }, [SLACK_ID]: { since: t, alerted: true, lastSentAt: t } } }),
    { mode: 0o600 },
  );
  net.st.accounts = [];
  const app = await started([...build, net.pkg]);
  const pushed: { title: string; body: string; url?: string }[] = [];
  setAccountsPush(async (f) => {
    for (const lang of ['en', 'fr']) {
      const p = f({ lang, sessionHash: 'x' });
      if (p) pushed.push(p as never);
    }
    return {};
  });
  let logs = await logsOf(async () => void (await call(app, '/api/networks/overview')));
  assert.deepEqual(pushed.map((p) => p.body), [
    'Net (local bridge) is no longer listed: its session was lost. Reconnect it in Settings → Networks.',
    'Net (pont local) n’est plus listé : sa session a été perdue. Reconnectez-le dans Réglages → Réseaux.',
  ]);
  assert.equal(pushed[0]!.url, '/networks');
  assert.match(logs, /accounts push kind=alert missing=true/);
  assert.ok(!logs.includes(LOST));
  pushed.length = 0;
  await call(app, '/api/networks/overview');
  assert.deepEqual(pushed, [], 'once');
  net.st.accounts = [{ accountID: LOST, network: 'Net', status: 'connected', bridge: { id: 'local-net', type: 'net', provider: 'local' } }];
  resetSinceForTests();
  const app2 = await started([...build, net.pkg]);
  setAccountsPush(async (f) => (pushed.push(f({ lang: 'en', sessionHash: 'x' }) as never), {}));
  logs = await logsOf(async () => void (await call(app2, '/api/networks/overview')));
  assert.deepEqual((pushed as { body: string }[]).map((p) => p.body), ['Net (local bridge) is back.']);
  setAccountsPush(undefined);
});

test('Reconnect: passkey step-up, a QR code as a picture (never its payload), polled state, complete replaces the missing card; limited; audited', withBeeper, async () => {
  const net = netSource();
  net.st.accounts = [];
  writeFileSync(dataPath('accounts.json'), JSON.stringify({ since: { [LOST]: { status: 'connected', since: 1, seen: Date.now() - 1000, source: 'net', net: 'Net', bridge: { type: 'net', provider: 'local', id: 'local-net' }, ok: true, missing: true } } }), { mode: 0o600 });
  const app = await started([...build, net.pkg]);
  stepUp(false);
  assert.equal((await call(app, '/api/networks/login', json({ source: 'net', accountID: LOST }))).status, 403, 'a recent passkey first');
  stepUp(true);
  assert.equal((await call(app, '/api/networks/login', json({ source: 'net' }))).status, 400);
  let res!: Response;
  const logs = await logsOf(async () => void (res = await call(app, '/api/networks/login', json({ source: 'net', accountID: LOST }))));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const raw = await res.text();
  const v = JSON.parse(raw) as { id: string; target: string; name: string; hint: Record<string, string>; codeLifetime: number; status: string; step: { type: string; display: { type: string; image: string } }; shownAt: string };
  assert.deepEqual([v.target, v.name, v.status, v.step.type, v.step.display.type, v.codeLifetime], ['local-net', 'Net', 'waiting_for_display', 'display_and_wait', 'qr', 60]);
  assert.ok(v.step.display.image.startsWith('iVBORw0KGgo'), 'a PNG');
  const meta = await sharp(Buffer.from(v.step.display.image, 'base64')).metadata();
  assert.ok(meta.width! >= 200 && meta.width === meta.height, `square picture (${meta.width})`);
  assert.ok(!raw.includes(QR_DATA) && !raw.includes('made-up'), 'never the payload');
  assert.deepEqual(net.st.calls[0], ['start', { target: 'local-net', accountID: LOST }], 'its remembered bridge');
  assert.match(logs, /accounts login started source=net target=local-net account=local-net_ba_old ip=\S+ status=waiting_for_display/);
  assert.ok(!logs.includes(QR_DATA) && !logs.includes('made-up'));
  // Another session cannot read it.
  const other = store.mutate((s) => sessions.create(s));
  assert.equal((await app.request(`/api/networks/login/${v.id}`, { headers: { cookie: `sid=${other}` } })).status, 404);
  // Polled: complete, pushed, the missing card replaced.
  const pushed: string[] = [];
  setAccountsPush(async (f) => (pushed.push((f({ lang: 'en', sessionHash: 'x' }) as { body: string }).body), {}));
  // Its source lost mid-wait (beeper-server restarting): checking, still under way; nothing ended, nothing pushed.
  net.st.verifying = true;
  const checkLogs = await logsOf(async () => {
    const checking = (await (await call(app, `/api/networks/login/${v.id}`)).json()) as { status: string; verifying?: boolean; step?: unknown; error?: unknown };
    assert.deepEqual([checking.status, checking.verifying, checking.step, checking.error], ['waiting_for_display', true, undefined, undefined]);
  });
  assert.ok(!/login ended/.test(checkLogs) && pushed.length === 0, 'not ended while checking');
  net.st.done = true;
  net.st.accounts = [{ accountID: 'local-net_ba_new', network: 'Net', status: 'connected', bridge: { id: 'local-net', type: 'net', provider: 'local' } }];
  const end = await call(app, `/api/networks/login/${v.id}`);
  assert.equal(end.headers.get('cache-control'), 'no-store');
  assert.deepEqual(((await end.json()) as { status: string; accountID: string }).status, 'complete');
  assert.deepEqual(pushed, ['Net (local bridge) reconnected.']);
  const ov = (await (await call(app, '/api/networks/overview')).json()) as { accounts: { accountID: string }[] };
  assert.ok(!ov.accounts.some((a) => a.accountID === LOST));
  setAccountsPush(undefined);
  // Cancel: the source is told; a second start replaces the first.
  net.st.done = false;
  const a = (await (await call(app, '/api/networks/login', json({ source: 'net', target: 'local-net' }))).json()) as { id: string };
  await call(app, '/api/networks/login', json({ source: 'net', target: 'local-net' }));
  assert.deepEqual(net.st.calls.at(-2), ['cancel', 'ns-1']);
  assert.equal((await call(app, `/api/networks/login/${a.id}`)).status, 404, 'replaced');
  // Five attempts per 15 minutes from one address (four so far, the refused one counted).
  assert.equal((await call(app, '/api/networks/login', json({ source: 'net', target: 'local-net' }))).status, 200);
  assert.equal((await call(app, '/api/networks/login', json({ source: 'net', target: 'local-net' }))).status, 429);
});

test('a lost account past 30 days goes for good, although its source still says it lost it', withBeeper, async () => {
  const net = netSource();
  net.st.accounts = [];
  net.st.lost = [LOST];
  const old = Date.now() - 31 * 24 * 3600_000;
  writeFileSync(
    dataPath('accounts.json'),
    JSON.stringify({ since: { [LOST]: { status: 'connected', since: old, seen: old, source: 'net', net: 'Net', bridge: { type: 'net', provider: 'local', id: 'local-net' }, ok: true, missing: true } }, alerts: { [LOST]: { since: old, alerted: true, lastSentAt: Date.now() - 25 * 3600_000 } } }),
    { mode: 0o600 },
  );
  resetSinceForTests();
  const app = await started([...build, net.pkg]);
  const pushed: string[] = [];
  setAccountsPush(async (f) => (pushed.push((f({ lang: 'en', sessionHash: 'x' }) as { body: string }).body), {}));
  const read = async () => ((await (await call(app, '/api/networks/overview')).json()) as { accounts: { accountID: string }[] }).accounts;
  assert.ok(!(await read()).some((a) => a.accountID === LOST), 'not back as missing since today');
  assert.ok(!(await read()).some((a) => a.accountID === LOST), 'still gone');
  assert.deepEqual(pushed, [], 'no more reminders');
  setAccountsPush(undefined);
});

test('lost accounts a source remembers (its login targets) show as missing cards, deduped; forgotten for good', withBeeper, async () => {
  const net = netSource();
  net.st.accounts = [];
  net.st.lost = ['local-net_ba_gone'];
  // Nothing remembered of the earlier tests' accounts on that bridge (one held there would stand for it).
  writeFileSync(dataPath('accounts.json'), '{}', { mode: 0o600 });
  resetSinceForTests();
  const app = await started([...build, net.pkg]);
  type Ov = { accounts: { accountID: string; status: string; missing?: boolean; network: string; bridge?: { provider?: string; id?: string } }[] };
  const read = async (a = app) => (await (await call(a, '/api/networks/overview')).json()) as Ov;
  const cards = (o: Ov) => o.accounts.filter((a) => a.accountID === 'local-net_ba_gone');
  let o = await read();
  assert.equal(cards(o).length, 1);
  assert.deepEqual([cards(o)[0]!.status, cards(o)[0]!.network, cards(o)[0]!.bridge?.provider, cards(o)[0]!.bridge?.id], ['missing', 'Net', 'local', 'local-net']);
  o = await read();
  assert.equal(cards(o).length, 1, 'once');
  // Reconnect knows its bridge.
  stepUp(true);
  await call(app, '/api/networks/login', json({ source: 'net', accountID: 'local-net_ba_gone' }));
  assert.deepEqual(net.st.calls.at(-1), ['start', { target: 'local-net', accountID: 'local-net_ba_gone' }]);
  // Forgotten: not back, even after a restart, while the source still says it lost it.
  assert.equal((await call(app, `/api/networks/forget/${accountSlug('local-net_ba_gone')}`, { method: 'POST' })).status, 200);
  assert.equal(cards(await read()).length, 0);
  resetSinceForTests();
  const app2 = await started([...build, net.pkg]);
  assert.equal(cards(await read(app2)).length, 0, 'forgotten for good');
  // Targets: what can be connected (the one with a browser sign-in: not here).
  const t = (await (await call(app2, '/api/networks/login/targets')).json()) as { targets: { id: string; available: boolean }[] };
  assert.deepEqual(t.targets.filter((x) => x.id.endsWith('net')).map((x) => [x.id, x.available]), [['local-net', true], ['cookie-net', false]]);
});
