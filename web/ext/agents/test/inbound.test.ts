import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { Hono } from 'hono';
import { config, dataPath } from '#core/config.js';
import { wireMessage, type Payload } from '#core/push.js';
import type { PushSubscription } from '#core/store.js';
import { setManifestForTests } from '../server/manifest.js';
import { setRuntimes } from '../server/runtimes.js';
import { cleanFileName, inboundPayload, pruneFiles, reloadSpaceStateForTests, resetSpaceStateForTests, setSpace, sniffType, spaceRoutes } from '../server/space.js';
import { load, plain, push as swPush } from '../../../test/sw-harness.js';
import { fakeRuntime, useFakeRuntimes } from './fake.js';

// What an agent posts itself (agents 3.3, extension API 2.12), on a stand-in runtime: the main agent's own inbox
// conversation, the priority (how it is pushed), buttons whose reply a tap sends once, files checked by their first
// bytes, kept privately and served to the session only, a scheduled task's lone [SILENT] dropped. The hermes side
// (the plugin's body checked) is ext/hermes/test/runtime.test.ts.

const S1 = 'klatchly_20261029_120000_0a1b2c3d';

const hermes = fakeRuntime(
  'hermes',
  [
    { id: 'default', label: 'Hermes', inbox: 'Assistant' },
    { id: 'assistant', label: 'Assistant', inbox: 'Récaps mails' },
  ],
  { mainAgent: 'default' },
);

const app = new Hono().route('/api/agents', spaceRoutes);
const json = (method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const post = (m: Partial<Parameters<typeof hermes.post>[0]> & { text?: string }) => hermes.post({ agent: 'default', id: null, conversation: 'main', text: '', ...m });
const tick = () => new Promise((r) => setTimeout(r, 20));

/** What the space pushed (one device, not looking at the space). */
const pushed: Payload[] = [];
const sub = { sessionHash: 'device', lang: 'en' } as PushSubscription;
const fakePush = async (f: (s: PushSubscription) => Payload | null) => {
  const p = f(sub);
  if (p) pushed.push(p);
  return { sent: p ? 1 : 0, failed: 0, skipped: p ? 0 : 1 };
};

// Smallest files of each kind, by their first bytes.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)]);
const PDF = Buffer.from('%PDF-1.4\n%fake\n');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const GIF = Buffer.from('GIF89a......');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]);

beforeEach(() => {
  setManifestForTests(null);
  hermes.calls.length = 0;
  hermes.runs.length = 0;
  for (const x of hermes.conversations()) hermes.runtime.conversations!.remove(x.agent, x.c.id);
  hermes.addConversation('default', { id: S1, title: 'Pong', lastActive: 2000, messages: 2 });
  useFakeRuntimes({ hermes: hermes.runtime });
  resetSpaceStateForTests();
  setSpace(true, () => undefined, fakePush);
  pushed.length = 0;
});
after(() => {
  setSpace(false);
  setRuntimes(undefined);
  setManifestForTests(undefined);
});

type Row = { id: string; inbox: boolean; pinned: boolean; title: string | null; unread: number };
const sessions = async () => (await (await json('GET', '/api/agents/sessions')).json()) as { sessions: Row[]; main: string | null };
const history = async (id: string) => (await (await json('GET', `/api/agents/sessions/${id}/messages`)).json()) as { items: Record<string, unknown>[] };

test('the main agent with an inbox: its own pinned conversation; a named conversation still wins; the reply continues it', async () => {
  const first = (await post({ text: '**Briefing** du matin', id: 'b1' })) as { ok: true; mirror: string };
  assert.ok(first.ok && first.mirror && first.mirror !== S1);
  const inbox = first.mirror;
  const made = hermes.conversations().find((x) => x.c.id === inbox)!;
  assert.deepEqual([made.agent, made.c.title, made.c.pinned], ['default', 'Assistant', true]);
  assert.deepEqual(await post({ text: 'Récap du soir', id: 'b2' }), { ok: true, mirror: inbox }, 'the same conversation every time');
  assert.deepEqual(await post({ text: 'Dans Pong', id: 'b3', conversation: S1 }), { ok: true, mirror: S1 }, 'an explicit conversation of its own');
  const l = await sessions();
  const row = l.sessions.find((x) => x.id === inbox)!;
  assert.deepEqual([row.inbox, row.unread, row.pinned], [true, 2, true]);
  assert.equal(l.sessions.find((x) => x.id === S1)!.inbox, false);
  assert.notEqual(l.main, inbox, 'the inbox is never the "current" conversation');
  // The owner answers there: a turn of that same conversation (the runtime's session), the current one unchanged.
  assert.equal((await json('POST', `/api/agents/sessions/${inbox}/messages`, { text: 'Merci, détaille le 2e point' })).status, 200);
  assert.deepEqual([hermes.runs[0]!.agent, hermes.runs[0]!.id, hermes.runs[0]!.message.text], ['default', inbox, 'Merci, détaille le 2e point']);
  assert.deepEqual(await post({ text: 'pendant le tour', id: 'b4' }), { ok: true, mirror: null }, 'never mirrored during a turn');
  hermes.runs[0]!.end();
  await tick();
  assert.notEqual((await sessions()).main, inbox);
  const h = await history(inbox);
  assert.deepEqual(h.items.map((i) => [i.kind, i.text]), [['inbound', '**Briefing** du matin'], ['inbound', 'Récap du soir'], ['inbound', 'pendant le tour']]);
  // Deleted: made again at the next message.
  assert.equal((await json('DELETE', `/api/agents/sessions/${inbox}`)).status, 200);
  const again = (await post({ text: 'Alerte', id: 'b5' })) as { mirror: string };
  assert.ok(again.mirror && again.mirror !== inbox);
});

test('the inbox is pinned apart from its title: a title taken costs no pin; found unpinned, pinned (and titled) again', async () => {
  // Another conversation already has the title: the runtime refuses it (Hermes: 400, nothing else of that call set).
  hermes.takeTitle('Assistant');
  try {
    const { mirror: inbox } = (await post({ text: 'Briefing', id: 'p1' })) as { mirror: string };
    const made = () => hermes.conversations().find((x) => x.c.id === inbox)!.c;
    assert.deepEqual([made().pinned, made().title], [true, null], 'pinned, untitled');
    assert.deepEqual(
      hermes.calls.filter((c) => c.op === 'update').map((c) => c.body),
      [{ pinned: true }, { title: 'Assistant' }],
      'the pin first, the title on its own',
    );
    // Unpinned (elsewhere, or by an older Klatchly): pinned again at the next message, its title tried again.
    made().pinned = false;
    hermes.resetFailures();
    hermes.calls.length = 0;
    assert.deepEqual(await post({ text: 'Récap', id: 'p2' }), { ok: true, mirror: inbox }, 'the same conversation');
    assert.deepEqual([made().pinned, made().title], [true, 'Assistant']);
    const row = (await sessions()).sessions.find((x) => x.id === inbox)!;
    assert.deepEqual([row.inbox, row.pinned], [true, true]);
    // Pinned and titled: nothing asked of the runtime at the next one.
    hermes.calls.length = 0;
    await post({ text: 'Encore', id: 'p3' });
    assert.ok(!hermes.calls.some((c) => c.op === 'update'));
    // Archived: a new inbox at the next message.
    const r = (await (await json('POST', '/api/agents/sessions/bulk', { action: 'archive', ids: [inbox] })).json()) as { done: string[] };
    assert.deepEqual(r.done, [inbox]);
    const again = (await post({ text: 'Alerte', id: 'p4' })) as { mirror: string };
    assert.ok(again.mirror && again.mirror !== inbox);
    // Archived in the runtime's own interface (Klatchly still remembers it): a new inbox too, not a hidden one.
    hermes.archiveElsewhere(again.mirror);
    const third = (await post({ text: 'Rappel', id: 'p5' })) as { mirror: string };
    assert.ok(third.mirror && third.mirror !== again.mirror);
    assert.ok((await sessions()).sessions.some((x) => x.id === third.mirror && x.inbox));
  } finally {
    hermes.resetFailures();
  }
});

test('without an inbox, the main agent posts to the current conversation as before', async () => {
  hermes.setAgents([{ id: 'default', label: 'Hermes' }]);
  useFakeRuntimes({ hermes: hermes.runtime });
  const created = ((await (await json('POST', '/api/agents/sessions', {})).json()) as { session: { id: string } }).session.id;
  assert.deepEqual(await post({ text: 'Bonjour', id: 'c1' }), { ok: true, mirror: created });
  assert.equal((await sessions()).sessions.find((x) => x.id === created)!.inbox, false);
  hermes.setAgents([
    { id: 'default', label: 'Hermes', inbox: 'Assistant' },
    { id: 'assistant', label: 'Assistant', inbox: 'Récaps mails' },
  ]);
});

test('priority: urgent and absent with sound, normal silent, quiet not pushed (unread all the same); else 400', async () => {
  for (const [priority, id] of [[undefined, 'p0'], ['urgent', 'p1'], ['normal', 'p2'], ['quiet', 'p3']] as const) {
    assert.equal((await post({ text: `prio ${priority}`, id, ...(priority ? { priority } : {}) })).ok, true);
  }
  await tick();
  assert.deepEqual(pushed.map((p) => [p.body, p.silent === true]), [['prio undefined', false], ['prio urgent', false], ['prio normal', true]]);
  const inbox = (await sessions()).sessions.find((x) => x.inbox)!;
  assert.equal(inbox.unread, 4, 'a quiet message is still unread');
  assert.deepEqual(await post({ text: 'x', priority: 'loud' as never }), { ok: false, status: 400, error: 'bad_priority' });
  // A silent notification all the way to the device: the wire message, then the service worker.
  const silent = pushed[2]!;
  const m = wireMessage(silent, { lang: 'en' });
  assert.equal((m.notification as { silent: boolean }).silent, true);
  assert.equal((wireMessage(pushed[1]!, { lang: 'en' }).notification as { silent: boolean }).silent, false);
  const sw = load();
  await sw.fire('push', swPush(m));
  await sw.fire('push', swPush(wireMessage(pushed[1]!, { lang: 'en' })));
  const [quiet, loud] = sw.shown.map(([, o]) => plain(o) as { silent?: boolean; renotify?: boolean });
  assert.deepEqual([quiet!.silent, quiet!.renotify], [true, false]);
  assert.deepEqual([loud!.silent, loud!.renotify], [undefined, true]);
  assert.equal(inboundPayload({ id: 'q', sessionId: null, text: 'x', ts: 1, priority: 'quiet' }), null);
});

test('a lone [SILENT] is dropped: nothing kept, shown or pushed', async () => {
  assert.deepEqual(await post({ text: '[SILENT]', id: 's1' }), { ok: true, mirror: null });
  assert.deepEqual(await post({ text: '  [silent] rien de neuf ', id: 's2' }), { ok: true, mirror: null });
  await tick();
  assert.equal(pushed.length, 0);
  assert.equal(hermes.conversations().length, 1, 'no inbox made for it');
  assert.equal((await post({ text: 'Un vrai message [SILENT]', id: 's3' })).ok, true);
  assert.equal(hermes.conversations().length, 2);
});

test('actions: shown with the message; one tap sends its reply as the user\'s turn, once; bounds checked', async () => {
  const actions = [
    { label: 'Oui', reply: 'Oui, vas-y' },
    { label: 'Plus tard', reply: 'Rappelle-moi ce soir' },
  ];
  const { mirror: inbox } = (await post({ text: 'Je réponds à Lou ?', id: 'q1', actions })) as { mirror: string };
  const item = (await history(inbox)).items.find((i) => i.id === 'in-q1')!;
  assert.deepEqual([item.actions, item.chosen], [actions, undefined]);
  assert.equal((await json('POST', '/api/agents/inbound/q1/action', { index: 2 })).status, 400);
  assert.equal((await json('POST', '/api/agents/inbound/q1/action', { index: '1' })).status, 400);
  assert.equal((await json('POST', '/api/agents/inbound/nope/action', { index: 0 })).status, 404);
  const r = await json('POST', '/api/agents/inbound/q1/action', { index: 1 });
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { chosen: number }).chosen, 1);
  assert.deepEqual([hermes.runs[0]!.id, hermes.runs[0]!.message.text, hermes.runs[0]!.message.images], [inbox, 'Rappelle-moi ce soir', []], 'the same turn as typing it');
  hermes.runs[0]!.end();
  await tick();
  const again = await json('POST', '/api/agents/inbound/q1/action', { index: 0 });
  assert.deepEqual([again.status, await again.json()], [409, { error: 'used', chosen: 1 }]);
  assert.equal(hermes.runs.length, 1);
  assert.equal((await history(inbox)).items.find((i) => i.id === 'in-q1')!.chosen, 1, 'kept: every device shows the choice');
  // The choice survives a restart (the state file).
  await new Promise((res) => setTimeout(res, 350));
  reloadSpaceStateForTests();
  assert.equal((await history(inbox)).items.find((i) => i.id === 'in-q1')!.chosen, 1);
  // A message whose conversation is busy: 409 busy, nothing chosen.
  await post({ text: 'Et ça ?', id: 'q2', actions: [{ label: 'Ok', reply: 'Ok' }] });
  await json('POST', `/api/agents/sessions/${inbox}/messages`, { text: 'autre chose' });
  assert.equal((await json('POST', '/api/agents/inbound/q2/action', { index: 0 })).status, 409);
  assert.equal((await history(inbox)).items.find((i) => i.id === 'in-q2')!.chosen, undefined);
  hermes.runs.at(-1)!.end();
  for (const bad of [
    Array.from({ length: 5 }, () => ({ label: 'a', reply: 'b' })),
    [{ label: 'x'.repeat(25), reply: 'b' }],
    [{ label: 'a', reply: 'x'.repeat(201) }],
    [{ label: ' ', reply: 'b' }],
  ]) {
    assert.deepEqual(await post({ text: 'x', actions: bad }), { ok: false, status: 400, error: 'bad_actions' }, JSON.stringify(bad).slice(0, 60));
  }
});

test('file names: cut by code points with the extension kept, never a lone surrogate; served and reloaded', async () => {
  const a119 = 'a'.repeat(119);
  // An emoji astride the cut: a UTF-16 slice would keep half of it, and Content-Disposition would throw.
  const cut = cleanFileName(`${a119}📄.png`);
  assert.equal(cut, `${'a'.repeat(116)}.png`);
  assert.equal(cut.isWellFormed(), true);
  assert.equal(cleanFileName(`${'a'.repeat(118)}📄`), `${'a'.repeat(118)}📄`, 'a name of 119 code points (120 UTF-16 units) is kept whole');
  assert.equal(cleanFileName(`${'x'.repeat(200)}📄`), 'x'.repeat(120));
  assert.equal(cleanFileName('bad\uD83D.pdf'), 'bad\uFFFD.pdf', 'a lone surrogate is replaced');
  assert.equal(cleanFileName(' \n '), 'file');
  const r = (await post({ text: '', id: 'fn1', attachments: [{ name: `${'b'.repeat(119)}📄.pdf`, mime: 'application/pdf', data: PDF }, { name: `${'c'.repeat(117)}📄📄`, mime: 'image/png', data: PNG }] })) as { mirror: string };
  const files = async () => ((await history(r.mirror)).items.find((i) => i.id === 'in-fn1')! as { files: { id: string; name: string }[] }).files;
  const listed = await files();
  assert.deepEqual(listed.map((f) => f.name), [`${'b'.repeat(116)}.pdf`, `${'c'.repeat(117)}📄📄`]);
  for (const f of listed) {
    const res = await app.request(`/api/agents/files/${f.id}`);
    assert.equal(res.status, 200, f.name);
    await res.arrayBuffer();
  }
  await new Promise((res) => setTimeout(res, 350)); // the state file is written after a short delay
  reloadSpaceStateForTests();
  assert.deepEqual((await files()).map((f) => f.name), listed.map((f) => f.name), 'a name longer than 120 UTF-16 units survives a reload');
});

test('attachments: checked by their first bytes, kept privately, served to the session (pictures inline, PDFs downloaded), pruned with their message', async () => {
  assert.deepEqual(['image/png', 'application/pdf', 'image/jpeg', 'image/gif', 'image/webp', null], [PNG, PDF, JPEG, GIF, WEBP, Buffer.from('<svg>')].map(sniffType));
  const attachments = [
    { name: 'capture.png', mime: 'image/png', data: PNG },
    { name: '../../facture\nmars.pdf', mime: 'application/pdf', data: PDF },
  ];
  const r = (await post({ text: '', id: 'f1', attachments })) as { mirror: string };
  assert.ok(r.mirror, 'files alone are a message');
  const item = (await history(r.mirror)).items.find((i) => i.id === 'in-f1')! as { files: { id: string; name: string; mime: string; size: number }[] };
  assert.deepEqual(item.files.map((f) => [f.name, f.mime, f.size]), [['capture.png', 'image/png', PNG.length], ['.._.._facture mars.pdf', 'application/pdf', PDF.length]]);
  const res = await app.request(`/api/agents/files/${item.files[0]!.id}`);
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-disposition') ?? '', /^inline; filename="capture.png"/);
  const pdf = await app.request(`/api/agents/files/${item.files[1]!.id}`);
  assert.deepEqual([pdf.headers.get('content-type'), Buffer.from(await pdf.arrayBuffer()).equals(PDF)], ['application/pdf', true]);
  assert.match(pdf.headers.get('content-disposition') ?? '', /^attachment; /, 'a PDF is downloaded, never rendered from the app\'s origin');
  assert.equal((await app.request('/api/agents/files/0123456789abcdef0123456789abcdef')).status, 404);
  assert.equal((await app.request('/api/agents/files/..%2Fagents-space.json')).status, 404);
  const files = () => readdirSync(config().dataDir).filter((n) => n.startsWith('agents-file-'));
  assert.equal(files().length, 2);
  await tick();
  assert.match(pushed.at(-1)!.body, /^📎 capture\.png, /, 'files alone: their names');
  // Refused: a type it does not say, a type not allowed, too many, too large in all.
  for (const bad of [
    [{ name: 'x.png', mime: 'image/png', data: PDF }],
    [{ name: 'x.svg', mime: 'image/svg+xml', data: Buffer.from('<svg/>') }],
    [PNG, PNG, PNG, PNG].map((data) => ({ name: 'p.png', mime: 'image/png', data })),
    [{ name: 'big.png', mime: 'image/png', data: Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]) }],
  ]) {
    assert.deepEqual(await post({ text: 'x', attachments: bad }), { ok: false, status: 400, error: 'bad_attachments' });
  }
  assert.equal(files().length, 2, 'nothing kept for a refused message');
  // Deleting the conversation removes its files; a file no message names goes at the next start.
  writeFileSync(dataPath('agents-file-ffffffffffffffffffffffffffffffff.json'), '{}');
  assert.equal((await json('DELETE', `/api/agents/sessions/${r.mirror}`)).status, 200);
  assert.equal(files().length, 1);
  setSpace(true, () => undefined, fakePush);
  assert.equal(files().length, 0);
  // Past their time: the message stays, without its files.
  const old = (await post({ text: 'vieux', id: 'f2', attachments: [{ name: 'a.gif', mime: 'image/gif', data: GIF }] })) as { mirror: string };
  assert.equal(pruneFiles(Date.now() + 31 * 24 * 3600 * 1000), 1);
  const kept = (await history(old.mirror)).items.find((i) => i.id === 'in-f2')!;
  assert.deepEqual([kept.text, kept.files], ['vieux', undefined]);
  assert.equal(existsSync(dataPath(`agents-file-${'f'.repeat(32)}.json`)), false);
});
