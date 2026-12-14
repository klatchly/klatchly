import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';
import { CHATS_MAX, type ChatSources } from '../server/chatsources.js';
import { ConnectorError, type Account } from '../server/connector.js';
import { augmentation, connector, provider, Registry, space, type ServerPackage } from '../server/registry.js';
import { fakeSource, testPackage } from './fakesource.js';

// ModuleContext.chatSources: what a space that shows the user's accounts reads of the connectors that are on.
// Handed to the spaces that declare it only (the registry refuses the flag elsewhere), projected to declared fields
// (no avatar, no user id, no message content), logged with the package's id and counts only, reading nothing once
// the package is off. Made-up connectors and packages, neutral fake names.

const PHONE = '+15550100000';

/** What the server writes to stdout meanwhile (its logs). */
async function logsOf<T>(run: () => Promise<T>): Promise<{ v: T; logs: string }> {
  const out: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string | Uint8Array) => (out.push(String(s)), true)) as typeof process.stdout.write;
  try {
    return { v: await run(), logs: out.join('') };
  } finally {
    process.stdout.write = write;
  }
}

function build() {
  const main = fakeSource({
    accounts: async () =>
      [
      {
        accountID: 'main-wa',
        network: 'WhatsApp',
        status: 'reconnect_required',
        statusText: 'Sign in again',
        bridge: { id: 'b1', type: 'whatsapp', provider: 'cloud', secret: 'x' },
        user: { id: 'user-0001', fullName: 'Alex Sample', phoneNumber: PHONE, imgURL: 'file:///avatar.jpg' },
        capabilities: { reply: 1 },
        extra: 'not declared',
      },
      { network: 'no id' },
      ] as unknown as Account[],
  });
  main.chats.set('c1', { id: 'c1', accountID: 'main-wa', title: 'Chat one', type: 'group', unreadCount: 2, isMuted: true, preview: { text: 'message content' }, participants: { items: [{ id: 'p', fullName: 'Someone' }] } });
  main.chats.set('c2', { id: 'c2', title: 'no account' });
  // A second source that reports its status apart from accounts() (e.g. one still loading).
  const other = connector({
    ...fakeSource({}, 'other').module,
    owns: (id) => id.startsWith('o:'),
    ownsAccount: (id) => id === 'other',
    accounts: async () => [],
    accountStatus: async () => [{ accountID: 'other', network: 'Other', status: 'connecting' }],
    unreadChats: async () => [{ id: 'o:1', accountID: 'other', isArchived: true }],
    listChats: async (q) => ({ items: [{ id: 'o:1', accountID: 'other', lastActivity: '2026-01-01T00:00:00Z' }, { id: 'o:2', accountID: 'stranger' }], hasMore: false, oldestCursor: null, newestCursor: null, q }),
  });
  const otherPkg = testPackage({ id: 'other', order: 20, about: { name: { en: 'Other', fr: 'Autre' }, description: { en: 'x', fr: 'x' } }, modules: [other] });
  return { main, otherPkg };
}

test('only a space that declares it gets chatSources; the registry refuses the flag on anything else', async () => {
  const { main } = build();
  const got: Record<string, boolean> = {};
  const r = new Registry([
    main.pkg,
    testPackage({
      id: 'board',
      modules: [
        space({ id: 'board', path: '/board', chatSources: true, start: (ctx) => void (got.declared = !!ctx.chatSources) }),
        space({ id: 'plain', path: '/plain', start: (ctx) => void (got.space = !!ctx.chatSources) }),
        augmentation({ id: 'a', scope: 'on-demand', start: (ctx) => void (got.augmentation = !!ctx.chatSources) }),
        provider({ id: 'p', status: () => ({ ready: true }), start: (ctx) => void (got.provider = !!ctx.chatSources) }),
      ],
    }),
  ]);
  await r.start();
  assert.deepEqual(got, { declared: true, space: false, augmentation: false, provider: false });
  // Settings → Extensions says so.
  const d = new Map(r.details().packages.map((p) => [p.id, p]));
  assert.equal(d.get('board')!.chatSources, true);
  assert.ok(!('chatSources' in d.get('fake')!));
  await r.stop();
  for (const m of [
    { type: 'augmentation', id: 'x', scope: 'on-demand', chatSources: true },
    { type: 'provider', id: 'x', status: () => ({ ready: true }), chatSources: true },
    { type: 'space', id: 'x', path: '/x', chatSources: 'yes' },
  ]) {
    assert.throws(() => new Registry([main.pkg, testPackage({ id: 'x', modules: [m as unknown as ServerPackage['modules'][number]] })]), /chatSources is for spaces only/, m.type);
  }
});

async function started(packages: ServerPackage[]): Promise<{ r: Registry; cs: ChatSources }> {
  let cs: ChatSources | undefined;
  const r = new Registry([...packages, testPackage({ id: 'board', modules: [space({ id: 'board', path: '/board', chatSources: true, start: (ctx) => void (cs = ctx.chatSources) })] })]);
  createApp(r);
  await r.start();
  return { r, cs: cs! };
}

test("accounts: every connector's, with the status it reports, projected to the declared fields; logged without names", async () => {
  const { main, otherPkg } = build();
  const { r, cs } = await started([main.pkg, otherPkg]);
  const { v, logs } = await logsOf(() => cs.accounts());
  assert.deepEqual(v.accounts, [
    {
      source: 'fake',
      accountID: 'main-wa',
      network: 'WhatsApp',
      status: 'reconnect_required',
      statusText: 'Sign in again',
      bridge: { type: 'whatsapp', provider: 'cloud', id: 'b1' },
      user: { fullName: 'Alex Sample', phoneNumber: PHONE },
      capabilities: { reply: 1 },
    },
    { source: 'other', accountID: 'other', network: 'Other', status: 'connecting', user: {} },
  ]);
  assert.deepEqual(v.sources, [{ id: 'fake', ok: true }, { id: 'other', name: { en: 'Other', fr: 'Autre' }, ok: true }]);
  assert.match(logs, /chatsources accounts pkg=board count=2/);
  for (const leak of [PHONE, 'Alex', 'main-wa', 'user-0001']) assert.ok(!logs.includes(leak), leak);
  await r.stop();
});

test('chats: every chat of every source, flags and counts only (no preview, no participants)', async () => {
  const { main, otherPkg } = build();
  const { r, cs } = await started([main.pkg, otherPkg]);
  const { chats, complete, sources } = await cs.chats();
  assert.deepEqual(chats, [
    { id: 'c1', accountID: 'main-wa', title: 'Chat one', type: 'group', unreadCount: 2, isMuted: true },
    { id: 'o:1', accountID: 'other', isArchived: true },
  ]);
  assert.equal(complete, true);
  assert.equal(sources.length, 2);
  assert.ok(!JSON.stringify(chats).includes('message content') && !JSON.stringify(chats).includes('Someone'));
  await r.stop();
});

test('chats: a source with CHATS_MAX chats or more makes the figures lower bounds', async () => {
  const many = fakeSource({ unreadChats: async () => Array.from({ length: CHATS_MAX + 3 }, (_, i) => ({ id: `c${i}`, accountID: 'a' })) });
  const { r, cs } = await started([many.pkg]);
  const got = await cs.chats();
  assert.equal(got.chats.length, CHATS_MAX);
  assert.equal(got.complete, false);
  await r.stop();
});

test("recent chats: the account's connector's list, filtered to that account, bounded", async () => {
  const { main, otherPkg } = build();
  const { r, cs } = await started([main.pkg, otherPkg]);
  assert.deepEqual(await cs.recentChats('other', 500), [{ id: 'o:1', accountID: 'other', lastActivity: '2026-01-01T00:00:00Z' }]);
  // The legacy catch-all (no ownsAccount) answers for accounts no other claims.
  assert.deepEqual((await cs.recentChats('main-wa', 12)).map((c) => c.id), ['c1']);
  await r.stop();
});

test('recent chats: newest activity first, then cut, whatever order and length the connector gives (pinned first, all at once)', async () => {
  const at = (h: number) => `2026-01-01T${String(h).padStart(2, '0')}:00:00Z`;
  const all = fakeSource({
    listChats: async () => ({
      items: [
        { id: 'pinned-old', accountID: 'fake', isPinned: true, lastActivity: at(1) },
        { id: 'mid', accountID: 'fake', lastActivity: at(5) },
        { id: 'new', accountID: 'fake', lastActivity: at(9) },
        { id: 'never', accountID: 'fake' },
        { id: 'late', accountID: 'fake', lastActivity: at(7) },
      ],
      hasMore: false,
      oldestCursor: null,
      newestCursor: null,
    }),
  });
  const { r, cs } = await started([all.pkg]);
  assert.deepEqual((await cs.recentChats('fake', 3)).map((c) => c.id), ['new', 'late', 'mid']);
  assert.deepEqual((await cs.recentChats('fake', 50)).map((c) => c.id), ['new', 'late', 'mid', 'pinned-old', 'never']);
  await r.stop();
});

test('search chats: every connector on is asked its own chat search, checked and bounded; one that fails is left out', async () => {
  const asked: unknown[] = [];
  const found = fakeSource({
    searchChats: async (q: unknown) => {
      asked.push(q);
      return { items: [{ id: 'f:1', accountID: 'fake', title: 'Bình', type: 'single', preview: { text: 'secret' } }, { id: 'f:2', accountID: 'fake', title: 'Bình 2' }, 'junk'], hasMore: false, oldestCursor: null, newestCursor: null } as never;
    },
  });
  const broken = connector({ ...fakeSource({}, 'broken').module, owns: (id) => id.startsWith('b:'), ownsAccount: (id) => id === 'broken', searchChats: async () => Promise.reject(new Error('down')) });
  const { r, cs } = await started([found.pkg, testPackage({ id: 'broken', order: 20, modules: [broken] })]);
  const { v, logs } = await logsOf(() => cs.searchChats('  Bình ', 1));
  assert.deepEqual(asked, [{ query: 'Bình', limit: 1 }]);
  assert.deepEqual(v.chats, [{ id: 'f:1', accountID: 'fake', title: 'Bình', type: 'single' }]);
  assert.deepEqual(v.sources.map((s) => [s.id, s.ok]), [['fake', true], ['broken', false]]);
  assert.match(logs, /chatsources search chats .*count=1/);
  assert.doesNotMatch(logs, /Bình/);
  assert.deepEqual(await cs.searchChats('   ', 5), { chats: [], sources: [] });
  await r.stop();
});

test('a source that fails is reported and left out; all failing, the error goes on (its connector maps it)', async () => {
  const { main } = build();
  const broken = connector({ ...fakeSource({}, 'broken').module, owns: (id) => id.startsWith('b:'), ownsAccount: (id) => id === 'broken', accounts: async () => Promise.reject(new Error('down')), unreadChats: async () => Promise.reject(new Error('down')) });
  const one = await started([main.pkg, testPackage({ id: 'broken', order: 20, modules: [broken] })]);
  const { v, logs } = await logsOf(() => one.cs.accounts());
  assert.deepEqual(v.sources.map((s) => [s.id, s.ok]), [['fake', true], ['broken', false]]);
  assert.equal(v.accounts.length, 1);
  assert.match(logs, /chatsources accounts failed id=broken status=502/);
  assert.equal((await one.cs.chats()).sources.find((s) => s.id === 'broken')!.ok, false);
  await one.r.stop();
  const alone = fakeSource({ accounts: async () => Promise.reject(new ConnectorError(504, 'timeout')) });
  const all = await started([alone.pkg]);
  await assert.rejects(all.cs.accounts(), (e) => e instanceof ConnectorError && e.status === 504);
  await all.r.stop();
});

test('once its package is off, it reads nothing; a connector that is off is not asked', async () => {
  const { main, otherPkg } = build();
  const { r, cs } = await started([main.pkg, otherPkg]);
  assert.equal((await r.setEnabled('other', false)).ok, true);
  assert.deepEqual((await cs.accounts()).sources.map((s) => s.id), ['fake']);
  assert.deepEqual(await cs.recentChats('other', 5), []);
  assert.equal((await r.setEnabled('board', false)).ok, true);
  assert.deepEqual(await cs.accounts(), { accounts: [], sources: [] });
  assert.deepEqual(await cs.chats(), { chats: [], complete: true, sources: [] });
  assert.deepEqual(await cs.recentChats('main-wa', 5), []);
  await r.stop();
});

test('login QR: a connector that has one says so; its answer is checked (known state, PNG only while waiting)', async () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { main, otherPkg } = build();
  let answer: unknown = { status: 'waiting', image: PNG, token: 'not passed on' };
  main.module.loginQR = async () => answer as never;
  const { r, cs } = await started([main.pkg, otherPkg]);
  const { v } = await logsOf(() => cs.accounts());
  assert.deepEqual(v.sources.map((x) => [x.id, !!x.qr]), [['fake', true], ['other', false]]);
  assert.deepEqual(await cs.loginQR('fake'), { status: 'waiting', image: PNG });
  assert.equal(await cs.loginQR('other'), null, 'it has none');
  assert.equal(await cs.loginQR('nobody'), null);
  answer = { status: 'logged_in', image: PNG };
  assert.deepEqual(await cs.loginQR('fake'), { status: 'logged_in' }, 'a picture only while it waits');
  answer = { status: 'waiting', image: '<svg/>' };
  assert.deepEqual(await cs.loginQR('fake'), { status: 'waiting' }, 'not a PNG');
  answer = { status: 'weird' };
  assert.deepEqual(await cs.loginQR('fake'), { status: 'none' });
  await r.stop();
});

test('logins (2.7): targets and sessions of a connector that has them, checked; nothing of a payload or an id logged', async () => {
  const { main, otherPkg } = build();
  const QR = 'sgnl://linkdevice?uuid=made-up-uuid&pub_key=made-up-key';
  const calls: unknown[] = [];
  let session: unknown = { id: 'sess-1', target: 'local-net', status: 'waiting_for_display', step: { type: 'display_and_wait', stepID: 's1', instructions: 'Scan\nit', display: { type: 'qr', data: QR } }, secret: 'x' };
  main.module.login = {
    targets: async () =>
      [
        { id: 'local-net', name: 'Net', provider: 'local', available: true, accountIDs: ['acc-1'], lostAccountIDs: ['acc-0', 'bad id'], hint: { en: 'Open the app', 'bad key': 'x' }, codeLifetime: 60.4, extra: 1 },
        { id: 'bad id!', name: 'Nope', available: true },
        { id: 'noname', available: true },
      ] as never,
    start: async (req) => (calls.push(['start', req]), session as never),
    state: async (id) => (calls.push(['state', id]), session as never),
    submit: async (id, stepID, fields) => (calls.push(['submit', id, stepID, fields]), session as never),
    cancel: async (id) => void calls.push(['cancel', id]),
  };
  const { r, cs } = await started([main.pkg, otherPkg]);
  const { v: acc } = await logsOf(() => cs.accounts());
  assert.deepEqual(acc.sources.map((x) => [x.id, !!x.login]), [['fake', true], ['other', false]]);
  const { v: t } = await logsOf(() => cs.loginTargets());
  assert.deepEqual(t.targets, [{ source: 'fake', id: 'local-net', name: 'Net', provider: 'local', accountIDs: ['acc-1'], lostAccountIDs: ['acc-0'], available: true, hint: { en: 'Open the app' }, codeLifetime: 60 }]);
  assert.deepEqual(t.sources, [{ id: 'fake', login: true, ok: true }]);

  const { v: s, logs } = await logsOf(() => cs.startLogin('fake', { target: 'local-net', accountID: 'acc-1' }));
  assert.deepEqual(s, { id: 'sess-1', target: 'local-net', status: 'waiting_for_display', step: { type: 'display_and_wait', stepID: 's1', instructions: 'Scan\nit', display: { type: 'qr', data: QR } } });
  assert.deepEqual(calls.at(-1), ['start', { target: 'local-net', accountID: 'acc-1' }]);
  assert.match(logs, /chatsources login started pkg=board id=fake status=waiting_for_display step=display_and_wait/);
  for (const leak of [QR, 'acc-1', 'sess-1', 'made-up']) assert.ok(!logs.includes(leak), leak);
  assert.equal(await cs.startLogin('other', { target: 'x' }), null, 'no login there');
  await assert.rejects(cs.startLogin('fake', {}), (e: unknown) => e instanceof ConnectorError && e.status === 400);
  await assert.rejects(cs.startLogin('fake', { target: 'a/b' }), (e: unknown) => e instanceof ConnectorError && e.code === 'bad_target');

  session = { id: 'sess-1', target: 'local-net', status: 'waiting_for_input', step: { type: 'user_input', stepID: 's2', fields: [{ id: 'phone', type: 'tel', label: 'Phone', initialValue: 'x' }, { id: 'bad id' }] } };
  assert.deepEqual((await cs.loginState('fake', 'sess-1'))!.step, { type: 'user_input', stepID: 's2', fields: [{ id: 'phone', type: 'tel', label: 'Phone' }] });
  await logsOf(() => cs.submitLogin('fake', 'sess-1', 's2', { phone: '+15550100000' }));
  assert.deepEqual(calls.at(-1), ['submit', 'sess-1', 's2', { phone: '+15550100000' }]);
  await assert.rejects(cs.submitLogin('fake', 'sess-1', 's2', { 'bad id': 'x' }), (e: unknown) => e instanceof ConnectorError && e.code === 'bad_fields');
  await assert.rejects(cs.loginState('fake', 'has space'), (e: unknown) => e instanceof ConnectorError && e.status === 404);

  // Checked: a QR payload too long is not shown, control characters go, an unknown status fails; no id: 502.
  session = { id: 'sess-1', target: 'local-net', status: 'weird', step: { type: 'display_and_wait', stepID: 's3', display: { type: 'qr', data: 'x'.repeat(5000) } }, error: { code: 'bad code!', message: 'Timed\u0000out' } };
  assert.deepEqual(await cs.loginState('fake', 'sess-1'), { id: 'sess-1', target: 'local-net', status: 'failed', step: { type: 'display_and_wait', stepID: 's3', display: { type: 'nothing' } }, error: { code: 'failed', message: 'Timed out' } });
  // Checking whether it went through (2.8): passed on while under way only.
  session = { id: 'sess-1', target: 'local-net', status: 'waiting_for_display', verifying: true };
  assert.deepEqual(await cs.loginState('fake', 'sess-1'), { id: 'sess-1', target: 'local-net', status: 'waiting_for_display', verifying: true });
  session = { id: 'sess-1', target: 'local-net', status: 'complete', verifying: true };
  assert.deepEqual(await cs.loginState('fake', 'sess-1'), { id: 'sess-1', target: 'local-net', status: 'complete' });
  session = { id: 'sess-1', target: 'local-net', status: 'waiting_for_display', verifying: 'yes' };
  assert.equal((await cs.loginState('fake', 'sess-1'))!.verifying, undefined);
  session = { target: 'local-net', status: 'complete' };
  await assert.rejects(cs.loginState('fake', 'sess-1'), (e: unknown) => e instanceof ConnectorError && e.status === 502);
  assert.equal((await logsOf(() => cs.cancelLogin('fake', 'sess-1'))).v, true);
  assert.deepEqual(calls.at(-1), ['cancel', 'sess-1']);
  assert.equal(await cs.cancelLogin('other', 'sess-1'), false);
  await r.stop();
});
