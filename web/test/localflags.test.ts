import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dataPath } from '../server/config.js';
import { ConnectorError, type Chat, type SourceEvent } from '../server/connector.js';
import { LOCAL_FLAGS, localFlagged, resetLocalFlags, setLocalFlag, validLocalFlags } from '../server/localflags.js';
import { connector, Registry, type ConnectorModule } from '../server/registry.js';
import type { BrowserFrame } from '../server/broadcast.js';

// The core's chat flags for networks that keep none (ConnectorShape.localFlags, API 2.5): a connector that lists
// them gets them from the core everywhere (lists, inbox searches, one chat, unreadChats, its feed), changes land in
// the data volume, flags it keeps itself stay its own, and "mark all read" reads its low-priority chats.

const page = <T>(items: T[]) => ({ items, hasMore: false, oldestCursor: null, newestCursor: null });

function fake(localFlags?: ConnectorModule['localFlags']) {
  const chats: Chat[] = [
    { id: 'x:1', title: 'One', unreadCount: 2, lastActivity: '2026-01-03T00:00:00Z', isPinned: false },
    { id: 'x:2', title: 'Two', unreadCount: 0, lastActivity: '2026-01-02T00:00:00Z', isPinned: false },
    { id: 'x:3', title: 'Three', unreadCount: 1, lastActivity: '2026-01-01T00:00:00Z', isPinned: false },
  ];
  const calls: string[] = [];
  const m = connector({
    id: 'x',
    owns: (id) => id.startsWith('x:'),
    capabilities: { actorSend: false, flags: ['isPinned'] },
    ...(localFlags ? { localFlags } : {}),
    accounts: async () => [],
    listChats: async () => page(chats),
    searchChats: async (q) => {
      calls.push(`search ${q.query ?? ''} ${q.inbox ?? ''}`);
      return page(chats.filter((c) => !q.query || c.title!.toLowerCase().includes(q.query)));
    },
    searchMessages: async () => ({ ...page([]), chats: { 'x:1': chats[0]! } }),
    chat: async (id) => {
      const c = chats.find((x) => x.id === id);
      if (!c) throw new ConnectorError(404, 'not_found');
      return c;
    },
    messages: async () => page([]),
    message: async () => {
      throw new ConnectorError(404, 'not_found');
    },
    send: async (chatID) => ({ chatID, pendingMessageID: 'p' }),
    markRead: async (id) => {
      calls.push(`read ${id}`);
      chats.find((c) => c.id === id)!.unreadCount = 0;
    },
    unreadChats: async () => chats,
    update: async (id, patch) => {
      calls.push(`update ${id} ${JSON.stringify(patch)}`);
      Object.assign(chats.find((c) => c.id === id)!, patch);
      return { chat: chats.find((c) => c.id === id)!, applied: patch };
    },
  });
  return { m, chats, calls };
}

test('declared or not: only known flags; none declared, the connector is used as it is', () => {
  const { m } = fake();
  assert.equal(localFlagged(m), m);
  assert.ok(validLocalFlags({ localFlags: ['isArchived', 'isLowPriority'] }));
  assert.ok(!validLocalFlags({ localFlags: ['isUnread' as never] }));
  assert.throws(() => new Registry([{ id: 'bad', version: '1.0.0', klatchly: '^2.5', modules: [{ ...fake().m, localFlags: ['isUnread' as never] }] }]), /localFlags/);
});

test('low priority and archive kept by the core: the lists, the inboxes, one chat, unreadChats, the feed', async () => {
  resetLocalFlags();
  const { m, calls } = fake(['isMuted', 'isArchived', 'isLowPriority']);
  const k = localFlagged(m);
  assert.deepEqual(k.capabilities.flags, ['isPinned', 'isMuted', 'isLowPriority']);
  const events: SourceEvent[] = [];
  const frames: BrowserFrame[] = [];
  await k.start?.({ feed: { event: (e: SourceEvent) => events.push(e), toBrowsers: (f: BrowserFrame) => frames.push(f) } } as never);

  const r = await k.update!('x:1', { isLowPriority: true, isMuted: true });
  assert.equal(r.chat.isLowPriority, true);
  assert.deepEqual(r.applied, { isLowPriority: true, isMuted: true });
  assert.ok(!calls.some((c) => c.startsWith('update')), 'nothing asked of the connector');
  // Told to the browsers and the badge (no upstream event will come).
  assert.equal((events.at(-1) as { entries: Chat[] }).entries[0]!.isLowPriority, true);
  assert.equal((frames.at(-1)!.entries as Chat[])[0]!.isMuted, true);
  await k.archive!('x:2', true);

  assert.deepEqual((await k.listChats({})).items.map((c) => c.id), ['x:3'], 'neither archived nor low priority');
  assert.deepEqual((await k.searchChats({ inbox: 'low-priority' })).items.map((c) => c.id), ['x:1']);
  assert.deepEqual((await k.searchChats({ inbox: 'archive' })).items.map((c) => c.id), ['x:2']);
  assert.deepEqual((await k.searchChats({ inbox: 'primary' })).items.map((c) => c.id), ['x:3']);
  assert.deepEqual((await k.searchChats({ query: 'one', inbox: 'low-priority' })).items.map((c) => c.id), ['x:1']);
  assert.ok(calls.includes('search one '), 'with a text: its own search, without the inbox');
  assert.deepEqual((await k.searchChats({ query: 't' })).items.map((c) => [c.id, c.isArchived]), [['x:2', true], ['x:3', false]]);
  assert.equal((await k.chat('x:1', 0)).isLowPriority, true);
  assert.equal((await k.searchMessages({ query: 'q' })).chats!['x:1']!.isMuted, true);
  assert.deepEqual((await k.unreadChats()).map((c) => [c.id, !!c.isLowPriority, !!c.isArchived]), [['x:1', true, false], ['x:2', false, true], ['x:3', false, false]]);
  // The connector's own feed (ctx.feed, as its start got it): its chat upserts carry the flags kept here.
  const own: SourceEvent[] = [];
  let given: { event: (e: SourceEvent) => void } | undefined;
  const k2 = localFlagged({ ...m, start: (ctx) => void (given = ctx.feed) });
  await k2.start?.({ feed: { event: (e: SourceEvent) => own.push(e), toBrowsers: () => {} } } as never);
  given!.event({ type: 'chat.upserted', entries: [{ id: 'x:1', title: 'One' }] });
  assert.equal((own[0] as { entries: Chat[] }).entries[0]!.isLowPriority, true);

  // Kept in the data volume, `true` flags only.
  const file = JSON.parse(readFileSync(dataPath('chatflags.json'), 'utf8')) as { chats: Record<string, unknown> };
  assert.deepEqual(file.chats['x:1'], { isLowPriority: true, isMuted: true });
  assert.deepEqual(file.chats['x:2'], { isArchived: true });
  assert.equal(file.chats['x:3'], undefined);
  resetLocalFlags();
  assert.equal((await k.chat('x:2', 0)).isArchived, true, 'read back after a restart');

  // Its own flags still go to it; an unknown chat keeps nothing.
  await k.update!('x:3', { isPinned: true });
  assert.ok(calls.includes('update x:3 {"isPinned":true}'));
  await assert.rejects(k.update!('x:9', { isLowPriority: true }), (e: unknown) => e instanceof ConnectorError && e.status === 404);
  await assert.rejects(k.archive!('x:9', true), (e: unknown) => e instanceof ConnectorError && e.status === 404);

  // "Mark all read" in the low-priority inbox: its unread low-priority chats, through markRead.
  const all = await k.readAllLowPriority!();
  assert.deepEqual(all, { total: 1, read: ['x:1'], failed: 0, complete: true });
  assert.ok(calls.includes('read x:1') && !calls.includes('read x:3'));
});

test('pinned kept by the core: those chats come first in the chat list and the inbox searches', async () => {
  resetLocalFlags();
  for (const id of ['x:1', 'x:2', 'x:3']) for (const f of LOCAL_FLAGS) setLocalFlag(id, f, false);
  const { m } = fake(['isPinned', 'isLowPriority']);
  const k = localFlagged(m);
  // The connector gives its chats by activity (x:1, x:2, x:3), never pinned: a single source's page is shown as it is.
  await k.update!('x:3', { isPinned: true });
  assert.deepEqual((await k.listChats({})).items.map((c) => [c.id, c.isPinned]), [['x:3', true], ['x:1', false], ['x:2', false]]);
  assert.deepEqual((await k.searchChats({ inbox: 'primary' })).items.map((c) => c.id), ['x:3', 'x:1', 'x:2']);
  await k.update!('x:2', { isPinned: true, isLowPriority: true });
  await k.update!('x:1', { isLowPriority: true });
  assert.deepEqual((await k.searchChats({ inbox: 'low-priority' })).items.map((c) => c.id), ['x:2', 'x:1'], 'pinned first, then by time');
  assert.deepEqual((await k.listChats({})).items.map((c) => c.id), ['x:3']);
  for (const id of ['x:1', 'x:2', 'x:3']) for (const f of LOCAL_FLAGS) setLocalFlag(id, f, false);
});

test('with discreet reading: "mark all read" goes chat by chat, quietly where the core says so', async () => {
  resetLocalFlags();
  const { m, chats, calls } = fake(['isLowPriority']);
  const quiet: string[] = [];
  const k = localFlagged({ ...m, receipts: { readQuietly: async (id) => void quiet.push(id), byDefault: true } });
  await k.update!('x:1', { isLowPriority: true });
  await k.update!('x:3', { isLowPriority: true });
  assert.equal(k.readAllLowPriority, undefined);
  const r = await k.receipts!.readAllLowPriorityByChat!(() => {}, (chatID) => chatID === 'x:1');
  assert.deepEqual(r.read.sort(), ['x:1', 'x:3']);
  assert.deepEqual(quiet, ['x:1']);
  assert.ok(calls.includes('read x:3'));
  assert.equal(chats[2]!.unreadCount, 0);
});
