import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isStoredCopy, looseText, matchStored, ownSince, SKEW_MS, type SendingLike, type StoredLike } from '../client/src/outbox.js';
import { memberCount } from '../client/src/members.js';

// Which stored message is the copy of a message being sent (client/src/outbox.ts): a sent message must not stay
// shown twice, its pending bubble next to its stored copy.

const t = (s: number) => new Date(Date.UTC(2026, 11, 18, 10, 0, s)).toISOString();
const sending = (localId: string, text: string, at: number, o: Partial<SendingLike> = {}): SendingLike => ({ localId, text, status: 'pending', createdAt: t(at), ...o });
const stored = (id: string, text: string, at: number, o: Partial<StoredLike> = {}): StoredLike => ({ id, text, timestamp: t(at), isSender: true, ...o });

test('texts compare composed: Vietnamese given back decomposed (NFD) is the same text', () => {
  const composed = 'Chào cả nhà, mai gặp nhé'.normalize('NFC');
  const decomposed = composed.normalize('NFD');
  assert.notEqual(composed, decomposed);
  assert.equal(looseText(decomposed), looseText(composed));
  assert.equal(looseText('**bold** [link](https://example.com)\n- item'), 'bold link item', 'the loose rules still hold');
});

test('a message looked up by the pending ID: its stored copy under another ID, or under the same when no longer sent', () => {
  assert.equal(isStoredCopy(stored('final', 'hi', 0), 'pending-1'), true, 'the server resolved the pending ID');
  assert.equal(isStoredCopy(stored('77001', 'hi', 0), '77001'), true, 'Zalo: the stored ID given as the pending one');
  assert.equal(isStoredCopy(stored('77001', 'hi', 0, { sendStatus: { status: 'SENT' } }), '77001'), true);
  assert.equal(isStoredCopy(stored('p', 'hi', 0, { sendStatus: { status: 'PENDING' } }), 'p'), false, 'still being sent');
  assert.equal(isStoredCopy(stored('p', 'hi', 0, { sendStatus: { status: 'FAILED_TO_SEND' } }), 'p'), false);
  assert.equal(isStoredCopy(stored('p', 'hi', 0, { isSender: false }), 'p'), false);
  assert.equal(isStoredCopy(undefined, 'p'), false);
  assert.equal(isStoredCopy({ id: '', timestamp: t(0) }, 'p'), false);
});

test('matched by the pending ID first, even under the same ID and another text', () => {
  const out = matchStored([sending('l1', 'xin chào', 10, { pendingID: '77001' })], [stored('77001', 'xin chao (edited by the network)', 11)]);
  assert.deepEqual([...out], [['l1', '77001']]);
});

test('matched by text on one of ours: decomposed text, a page loaded later, reactions and others ignored', () => {
  const mine = [sending('l1', 'Cảm ơn bạn'.normalize('NFC'), 10)];
  const page = [
    stored('r', 'Cảm ơn bạn', 12, { type: 'REACTION' }),
    stored('theirs', 'Cảm ơn bạn', 12, { isSender: false }),
    stored('s1', 'Cảm ơn bạn'.normalize('NFD'), 11),
  ];
  assert.deepEqual([...matchStored(mine, page)], [['l1', 's1']]);
});

test('two identical sends stay two: each takes its own copy, an earlier copy is never taken again', () => {
  const mine = [sending('l1', 'ok', 10), sending('l2', 'ok', 12)];
  assert.deepEqual([...matchStored(mine, [stored('s1', 'ok', 11)])], [['l1', 's1']], 'the second waits for its own copy');
  assert.deepEqual([...matchStored([mine[1]!], [stored('s1', 'ok', 11)], new Set(['s1']))], [], 's1 claimed by the first send');
  assert.deepEqual([...matchStored([mine[1]!], [stored('s1', 'ok', 11), stored('s2', 'ok', 13)], new Set(['s1']))], [['l2', 's2']]);
  assert.deepEqual(
    [...matchStored(mine, [stored('s2', 'ok', 13), stored('s1', 'ok', 11)])],
    [
      ['l1', 's1'],
      ['l2', 's2'],
    ],
    'in order of time',
  );
});

test('never an older message of ours: dated more than 2 min before, or already stored when the send began', () => {
  const at = 200;
  const old = stored('old', 'ok', at - SKEW_MS / 1000 - 1);
  assert.deepEqual([...matchStored([sending('l1', 'ok', at)], [old])], []);
  const recent = stored('recent', 'ok', at - 30);
  assert.deepEqual([...matchStored([sending('l1', 'ok', at)], [recent])], [['l1', 'recent']], 'within the clocks skew');
  assert.deepEqual([...matchStored([sending('l1', 'ok', at, { before: ['recent'] })], [recent])], [], 'already there before');
  assert.deepEqual(ownSince([recent, old, stored('theirs', 'ok', at, { isSender: false })], Date.parse(t(at)) - SKEW_MS), ['recent']);
});

test('a failed send only by its pending ID; an attachment only with an attachment', () => {
  assert.deepEqual([...matchStored([sending('l1', 'ok', 10, { status: 'failed' })], [stored('s1', 'ok', 11)])], []);
  assert.deepEqual([...matchStored([sending('l1', 'ok', 10, { status: 'failed', pendingID: 's1' })], [stored('s1', 'ok', 11)])], [['l1', 's1']]);
  const photo = sending('l2', '', 10, { attachment: { name: 'a.jpg' } });
  assert.deepEqual([...matchStored([photo], [stored('s2', '', 11)])], []);
  assert.deepEqual([...matchStored([photo], [stored('s3', '', 11, { attachments: [{}] })])], [['l2', 's3']]);
});

test('a reply in a thread only is never the copy of a send from the main timeline; one also in the channel may be', () => {
  const mine = [sending('l1', 'ok', 10)];
  assert.deepEqual([...matchStored(mine, [stored('reply', 'ok', 11, { threadRootID: 'root' })])], [], 'the same text, sent in a thread');
  assert.deepEqual([...matchStored(mine, [stored('reply', 'ok', 11, { threadRootID: 'root' }), stored('main', 'ok', 12)])], [['l1', 'main']]);
  assert.deepEqual([...matchStored(mine, [stored('both', 'ok', 11, { threadRootID: 'root', alsoInChannel: true })])], [['l1', 'both']]);
  assert.deepEqual([...matchStored(mine, [stored('root', 'ok', 11, { threadRootID: 'root' })])], [['l1', 'root']], 'a root names itself');
});

test('member count: the total, else a whole list; nothing for a partial list without a total', () => {
  assert.equal(memberCount({ items: [{}, {}], hasMore: true, total: 42 }), 42);
  assert.equal(memberCount({ items: [{}, {}, {}], hasMore: false }), 3);
  assert.equal(memberCount({ items: [{}], hasMore: true }), undefined, 'a Zalo group: only the members seen writing');
  assert.equal(memberCount({ items: [] }), undefined);
  assert.equal(memberCount(undefined), undefined);
});
