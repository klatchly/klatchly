import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { relay } from '../server/relay.js';
import { noteThreadEntries, resetThreadsForTests, summarize, threadSummary, withThreads } from '../server/threads.js';
import type { Message, Page } from '../server/connector.js';
import { hasThreads, inThreadOnly, keepThread, mergeThread, threadOf } from '../client/src/threads.js';
import type { Chat as ClientChat, Message as ClientMessage, ThreadPage } from '../client/src/types.js';
import { fakeSource, withFake } from './fakesource.js';

// Threads (extension API 2.20.0): the core's index of replies and the roots' summaries, reading a thread back from a
// connector's pages, sending into one; the client's pure part (which rows leave the main timeline, live replies).

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
const msg = (id: string, min: number, o: Partial<Message> = {}): Message => ({ id, chatID: 'c1', senderID: '@a:x', senderName: 'Alice', timestamp: at(min), sortKey: String(min), type: 'TEXT', text: id, ...o });

beforeEach(() => resetThreadsForTests());

test('summaries: count, latest reply, repliers latest first (at most 5), unread when told; a deleted reply leaves', () => {
  noteThreadEntries([
    msg('r1', 2, { threadRootID: 'root', senderID: '@a:x', senderName: 'Alice', isUnread: false }),
    msg('r2', 3, { threadRootID: 'root', senderID: '@me:x', senderName: undefined, isSender: true, isUnread: false }),
    msg('r3', 4, { threadRootID: 'root', senderID: '@b:x', senderName: 'Bob', isUnread: true }),
    msg('x', 5, { threadRootID: 'other', chatID: 'c2' }),
  ]);
  const s = threadSummary('c1', 'root')!;
  assert.equal(s.count, 3);
  assert.equal(s.lastReplyAt, at(4));
  assert.deepEqual(s.participants, [{ id: '@b:x', name: 'Bob' }, { id: '@me:x', isSelf: true }, { id: '@a:x', name: 'Alice' }]);
  assert.equal(s.unread, 1);
  assert.equal(threadSummary('c2', 'other')!.count, 1);
  assert.equal(threadSummary('c1', 'other'), undefined);
  noteThreadEntries([msg('r3', 4, { threadRootID: 'root', isDeleted: true })]);
  assert.equal(threadSummary('c1', 'root')!.count, 2);
  // Reactions and hidden events are never replies.
  noteThreadEntries([msg('re', 6, { threadRootID: 'root', type: 'REACTION' }), msg('hid', 7, { threadRootID: 'root', isHidden: true })]);
  assert.equal(threadSummary('c1', 'root')!.count, 2);
  const many = Array.from({ length: 8 }, (_, i) => ({ at: at(i), senderID: `@p${i}:x` }));
  assert.equal(summarize(many)!.participants.length, 5);
  assert.equal(summarize([]), undefined);
});

test('a page: its replies counted before its roots are summed up; a connector summary is the core’s to give', () => {
  const page: Page<Message> = {
    items: [msg('r2', 3, { threadRootID: 'root' }), msg('r1', 2, { threadRootID: 'root' }), msg('root', 1), msg('plain', 0, { threadSummary: { count: 9, participants: [] } })],
    hasMore: false,
    oldestCursor: null,
    newestCursor: null,
  };
  const out = withThreads('c1', page);
  const byID = new Map(out.items.map((m) => [m.id, m]));
  assert.equal(byID.get('root')!.threadSummary!.count, 2);
  assert.equal(byID.get('r1')!.threadSummary, undefined);
  assert.equal(byID.get('plain')!.threadSummary, undefined, 'a summary the core does not know is dropped');
  // Nothing to do: the same page.
  resetThreadsForTests();
  const quiet = { items: [msg('a', 1)], hasMore: false, oldestCursor: null, newestCursor: null };
  assert.equal(withThreads('c1', quiet), quiet);
});

test('routes: a thread read back from the pages, a root served with its summary, a send into a thread', async () => {
  const src = fakeSource({ threads: {} });
  // Pages of two messages, newest first, through cursors (the fake's own pager).
  const all = [msg('r3', 9, { threadRootID: 'root' }), msg('other', 8), msg('r2', 7, { threadRootID: 'root' }), msg('r9', 6, { threadRootID: 'elsewhere' }), msg('r1', 5, { threadRootID: 'root' }), msg('root', 4), msg('old', 1)];
  src.messages.set('c1', all);
  const seenCursors: (string | undefined)[] = [];
  src.module.messages = async (_chatID, q) => {
    seenCursors.push(q.cursor);
    const from = q.cursor ? Number(q.cursor) : 0;
    const items = all.slice(from, from + 2);
    const next = from + 2 < all.length ? String(from + 2) : null;
    return { items, hasMore: !!next, oldestCursor: next, newestCursor: null };
  };
  withFake(src);
  const app = new Hono().route('/api', relay);

  const r = await app.request('/api/chats/c1/threads/root/messages');
  assert.equal(r.status, 200);
  const th = (await r.json()) as { root: Message; items: Message[]; complete: boolean };
  assert.deepEqual(th.items.map((m) => m.id), ['r1', 'r2', 'r3'], 'oldest first, this thread only');
  assert.equal(th.complete, true);
  assert.equal(th.root.id, 'root');
  assert.equal(th.root.threadSummary!.count, 3);
  assert.deepEqual(seenCursors, [undefined, '2', '4'], 'stops at the page holding the root');

  // A reply's id reads its thread.
  const viaReply = (await (await app.request('/api/chats/c1/threads/r2/messages')).json()) as { root: Message };
  assert.equal(viaReply.root.id, 'root');

  // One message: the root with its summary.
  const one = (await (await app.request('/api/chats/c1/messages/root')).json()) as Message;
  assert.equal(one.threadSummary!.count, 3);

  const send = (body: unknown) => app.request('/api/chats/c1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await send({ text: 'hi', threadRootID: 'root' })).status, 200);
  assert.ok(src.calls.some((c) => c === `send c1 ${JSON.stringify({ text: 'hi', threadRootID: 'root' })}`), src.calls.join('\n'));
  assert.equal((await send({ text: 'hi', threadRootID: 42 })).status, 400);
  assert.equal((await send({ text: 'hi', threadRootID: 'a b' })).status, 400);
  assert.equal((await app.request('/api/chats/c1/threads/a%20b/messages')).status, 400);
});

test('routes: a connector without threads refuses a thread (409 unsupported); an unknown root is 404', async () => {
  const src = fakeSource();
  src.messages.set('c1', [msg('root', 1)]);
  withFake(src);
  const app = new Hono().route('/api', relay);
  const r = await app.request('/api/chats/c1/threads/root/messages');
  assert.equal(r.status, 409);
  assert.deepEqual(await r.json(), { error: 'unsupported' });
  const s = await app.request('/api/chats/c1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'x', threadRootID: 'root' }) });
  assert.equal(s.status, 409);

  const withThreadsSrc = fakeSource({ threads: {} });
  withFake(withThreadsSrc);
  assert.equal((await app.request('/api/chats/c1/threads/nope/messages')).status, 404);
});

test('a thread read short of its root is incomplete, and keeps the replies already known', async () => {
  const src = fakeSource({ threads: {} });
  const root = msg('root', 0);
  src.messages.set('c1', [root]);
  let n = 0;
  // An endless history of unrelated messages after the root: the read stops at its bound.
  src.module.messages = async () => ({ items: [msg(`m${n++}`, 50)], hasMore: true, oldestCursor: String(n), newestCursor: null });
  withFake(src);
  noteThreadEntries([msg('known', 1, { threadRootID: 'root' })]);
  const app = new Hono().route('/api', relay);
  const th = (await (await app.request('/api/chats/c1/threads/root/messages')).json()) as { items: Message[]; complete: boolean };
  assert.equal(th.complete, false);
  assert.ok(n <= 40, `read ${n} pages`);
  assert.equal(threadSummary('c1', 'root')!.count, 1, 'an incomplete read forgets nothing');
});

test('client: rows out of the main timeline, the thread a message opens, live replies, kept fields', () => {
  const slack = { id: 'c1', threads: true } as ClientChat;
  const wa = { id: 'c2' } as ClientChat;
  const cm = (id: string, o: Partial<ClientMessage> = {}) => ({ id, chatID: 'c1', accountID: 'a', senderID: '@a:x', timestamp: at(Number(id.replace(/\D/g, '') || 0)), sortKey: '1', ...o }) as ClientMessage;
  assert.ok(hasThreads(slack));
  assert.ok(!hasThreads(wa));
  assert.ok(inThreadOnly(slack, cm('r1', { threadRootID: 'root' })));
  assert.ok(!inThreadOnly(slack, cm('r1', { threadRootID: 'root', alsoInChannel: true })));
  assert.ok(!inThreadOnly(wa, cm('r1', { threadRootID: 'root' })), 'a chat without threads keeps every message');
  assert.ok(!inThreadOnly(slack, cm('root')));
  assert.equal(threadOf(cm('r1', { threadRootID: 'root' })), 'root');
  assert.equal(threadOf(cm('root')), 'root');

  const page: ThreadPage = { root: cm('root0', { threadSummary: { count: 1, participants: [] } }), items: [cm('r2', { threadRootID: 'root0' })], complete: true };
  assert.equal(mergeThread(page, [cm('x5')]), page, 'nothing about it: the same page');
  const merged = mergeThread(page, [cm('r1', { threadRootID: 'root0' }), cm('r3', { threadRootID: 'root0' }), cm('root0', { text: 'edited' })])!;
  assert.deepEqual(merged.items.map((x: ClientMessage) => x.id), ['r1', 'r2', 'r3']);
  assert.equal(merged.root.text, 'edited');
  assert.equal(merged.root.threadSummary?.count, 1, 'a live copy of the root keeps its summary');
  assert.equal(mergeThread(undefined, [cm('r1')]), undefined);

  const old = cm('root', { threadSummary: { count: 2, participants: [] } });
  assert.equal(keepThread(old, cm('root', { text: 'new' })).threadSummary?.count, 2);
  assert.equal(keepThread(cm('r', { threadRootID: 'root' }), cm('r')).threadRootID, 'root');
  const fresh = cm('root', { threadSummary: { count: 3, participants: [] } });
  assert.equal(keepThread(old, fresh), fresh);
});
