import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { relay } from '#core/relay.js';
import { resetThreadsForTests as resetCore } from '#core/threads.js';
import { chatFrame, chatHasThreads, resetThreadsForTests, threadFrame, withThreadFlag } from '../server/threads.js';
import type { Chat, Message } from '#core/sdk.js';
import { mockUpstream } from '../../../test/mock.js';
import './setup.js';

// Threads in Beeper's chats (server/threads.ts): the Desktop API gives none, only each message's linkedMessageID,
// which in a Slack chat (or any whose network has threads but no replies) is the thread's previous message, the
// bridge's reply fallback. Followed back, it reaches the root. Elsewhere a linkedMessageID stays a plain reply.

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 9, min)).toISOString();
const m = (chatID: string, id: string, min: number, o: Record<string, unknown> = {}) => ({
  id,
  chatID,
  accountID: 'slackgo.T0001-U0001',
  senderID: '@slack_u1:beeper.local',
  senderName: 'Alice',
  timestamp: at(min),
  sortKey: String(min),
  type: 'TEXT',
  text: id,
  ...o,
});

// !sl: a Slack channel; its newest page holds the end of a thread (r3 → r2 → r1 → root) and a reaction to the root.
// r1 and the root are only in an older page: read one by one. !wa: WhatsApp, where a link is a plain reply.
const slackPage = [
  m('!sl', 'r3', 9, { linkedMessageID: 'r2' }),
  m('!sl', 'top', 8),
  m('!sl', 'react', 7, { type: 'REACTION', isHidden: true, linkedMessageID: 'root' }),
  m('!sl', 'r2', 6, { linkedMessageID: 'r1', senderID: '@me:beeper.com', isSender: true }),
];
const older: Record<string, ReturnType<typeof m>> = {
  r1: m('!sl', 'r1', 5, { linkedMessageID: 'root' }),
  root: m('!sl', 'root', 4),
};
let rootReads = 0;
const up = mockUpstream({
  'GET /v1/chats/!sl': () => [200, { id: '!sl', type: 'group', network: 'Slack', accountID: 'slackgo.T0001-U0001', capabilities: { thread: 2, reply: 0 } }],
  'GET /v1/chats/!wa': () => [200, { id: '!wa', type: 'group', network: 'WhatsApp', accountID: 'whatsapp', capabilities: { thread: -1, reply: 1 } }],
  'GET /v1/chats/!sl/messages': () => [200, { items: slackPage, hasMore: false }],
  'GET /v1/chats/!sl/messages/r1': () => [200, older.r1],
  'GET /v1/chats/!sl/messages/root': () => {
    rootReads++;
    return [200, older.root];
  },
  'GET /v1/chats/!sl/messages/r3': () => [200, slackPage[0]],
  'GET /v1/chats/!sl/messages/r2': () => [200, slackPage[3]],
  'GET /v1/chats/!wa/messages': () => [200, { items: [m('!wa', 'w2', 3, { linkedMessageID: 'w1', accountID: 'whatsapp' }), m('!wa', 'w1', 2, { accountID: 'whatsapp' })], hasMore: false }],
  'POST /v1/chats/!sl/messages': () => [200, { chatID: '!sl', pendingMessageID: 'p1' }],
  'POST /v1/chats/!wa/messages': () => [200, { chatID: '!wa', pendingMessageID: 'p2' }],
});
before(() => up.start());
after(() => up.stop());
beforeEach(() => {
  resetThreadsForTests();
  resetCore();
  rootReads = 0;
});

const app = new Hono().route('/api', relay);
const get = async <T>(path: string) => (await (await app.request(path)).json()) as T;

test('which chats have threads: Slack always; a network with threads and no replies; not one with replies', () => {
  assert.equal(chatHasThreads({ id: 'a', network: 'Slack' }), true);
  assert.equal(chatHasThreads({ id: 'a', accountID: 'slackgo.T1-U1' }), true);
  assert.equal(chatHasThreads({ id: 'a', network: 'Other', capabilities: { thread: 2, reply: 0 } }), true);
  assert.equal(chatHasThreads({ id: 'a', network: 'Other', capabilities: { thread: 2 } }), true);
  assert.equal(chatHasThreads({ id: 'a', network: 'Matrix', capabilities: { thread: 2, reply: 2 } }), false, 'replies and threads cannot be told apart');
  assert.equal(chatHasThreads({ id: 'a', network: 'WhatsApp', capabilities: { thread: -1, reply: 1 } }), false);
  assert.equal(chatHasThreads({ id: 'a', network: 'WhatsApp' }), undefined);
  // A chat upsert without capabilities keeps the flag learnt before.
  assert.equal(withThreadFlag<Partial<Chat>>({ id: '!x', network: 'Other', capabilities: { thread: 2, reply: 0 } }).threads, true);
  assert.equal(withThreadFlag<Partial<Chat>>({ id: '!x', title: 'renamed' }).threads, true);
  assert.equal(withThreadFlag<Partial<Chat>>({ id: '!y', title: 'unknown' }).threads, undefined);
});

test('a Slack page: replies get their root (links followed back, older ones read once), the root its summary', async () => {
  const chat = await get<{ threads?: boolean }>('/api/chats/!sl');
  assert.equal(chat.threads, true);
  const page = await get<{ items: Message[] }>('/api/chats/!sl/messages');
  const byID = new Map(page.items.map((x) => [x.id, x]));
  assert.equal(byID.get('r3')!.threadRootID, 'root');
  assert.equal(byID.get('r2')!.threadRootID, 'root');
  assert.equal(byID.get('top')!.threadRootID, undefined);
  assert.equal(byID.get('react')!.threadRootID, undefined, 'a reaction belongs to no thread');
  // The root itself is in an older page: once read, served with the two replies counted so far.
  const root = await get<Message>('/api/chats/!sl/messages/root');
  assert.equal(root.threadRootID, undefined);
  assert.equal(root.threadSummary!.count, 2);
  assert.equal(root.threadSummary!.participants[0]!.id, '@slack_u1:beeper.local', 'the latest replier first');
  // Read again: the links are remembered, nothing is read one by one twice.
  const before = up.calls.filter((c) => c.url.startsWith('/v1/chats/!sl/messages/r1')).length;
  await get('/api/chats/!sl/messages');
  assert.equal(up.calls.filter((c) => c.url.startsWith('/v1/chats/!sl/messages/r1')).length, before);
});

test('a chat whose links are plain replies (WhatsApp) is left as it is', async () => {
  await get('/api/chats/!wa');
  const page = await get<{ items: Message[] }>('/api/chats/!wa/messages');
  assert.ok(page.items.every((x) => x.threadRootID === undefined && x.threadSummary === undefined));
  const r = await app.request('/api/chats/!wa/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'x', threadRootID: 'w1' }) });
  assert.equal(r.status, 409, 'no thread to send into');
});

test('sending into a thread is a reply to its root (the bridge files it there)', async () => {
  const r = await app.request('/api/chats/!sl/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'in the thread', threadRootID: 'root' }) });
  assert.equal(r.status, 200);
  const call = up.calls.filter((c) => c.method === 'POST' && c.url.startsWith('/v1/chats/!sl/messages')).at(-1)!;
  assert.deepEqual(JSON.parse(call.body), { text: 'in the thread', replyToMessageID: 'root' });
});

test('live frames: a reply gets its root, a chat upsert its flag; other frames unchanged', async () => {
  await get('/api/chats/!sl');
  const reply = JSON.stringify({ type: 'message.upserted', chatID: '!sl', entries: [m('!sl', 'r4', 10, { linkedMessageID: 'r3' })] });
  const out = JSON.parse(await threadFrame(reply)) as { entries: Message[] };
  assert.equal(out.entries[0]!.threadRootID, 'root');
  const plain = JSON.stringify({ type: 'message.upserted', chatID: '!sl', entries: [m('!sl', 'n', 11)] });
  assert.equal(await threadFrame(plain), plain);
  const typing = '{"type":"typing","chatID":"!sl"}';
  assert.equal(await threadFrame(typing), typing);
  const upsert = JSON.stringify({ type: 'chat.upserted', entries: [{ id: '!sl', title: 'general' }] });
  assert.equal((JSON.parse(chatFrame(upsert)) as { entries: { threads?: boolean }[] }).entries[0]!.threads, true);
  const other = JSON.stringify({ type: 'chat.upserted', entries: [{ id: '!unknown', title: 'x' }] });
  assert.equal(chatFrame(other), other);
  assert.ok(rootReads <= 1);
});

test('a thread read through the core: root and replies, oldest first', async () => {
  await get('/api/chats/!sl');
  const th = await get<{ root: Message; items: Message[]; complete: boolean }>('/api/chats/!sl/threads/r3/messages');
  assert.equal(th.root.id, 'root');
  assert.deepEqual(th.items.map((x) => x.id), ['r2', 'r3']);
  // The page held no root and had no more: complete as far as the source goes.
  assert.equal(th.complete, true);
});
