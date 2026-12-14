import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatReader, project, READ_MEDIA_MAX } from '../server/chatread.js';
import { fakeSource, withFake } from './fakesource.js';

// On-demand chat reads for augmentations (ModuleContext.chats): the declared fields only, each call logged with
// the package id and no content.

const msg = { id: 'm1', chatID: '!c:x', text: 'hello', isSender: false, senderName: 'Sam', timestamp: '2026-11-01T00:00:00Z', type: 'TEXT', attachments: [{ srcURL: 'mxc://x' }], senderID: '@sam:x', reactions: [] };
// The chat's connector reads (a fake one).
const src = fakeSource();
src.messages.set('!c:x', [msg, { ...msg, id: 'm0', text: null, isDeleted: true }]);
withFake(src);

test('project: the fields of ReadMessage, type-checked; nothing else', () => {
  assert.deepEqual(project(msg), { id: 'm1', text: 'hello', isSender: false, senderName: 'Sam', timestamp: '2026-11-01T00:00:00Z', type: 'TEXT', media: [{ index: 0, type: 'file' }] });
  assert.deepEqual(project({ text: 42, isSender: 'yes', senderName: { x: 1 }, isHidden: true }), { isHidden: true });
  assert.deepEqual(project(null), {});
});

test('project: attachments described by kind and declared metadata, never their URL or ids; at most READ_MEDIA_MAX', () => {
  const m = {
    id: 'm2',
    attachments: [
      { id: 'a1', type: 'img', srcURL: 'mxc://x/1', mimeType: 'image/JPEG; q=1', fileName: 'IMG_1.jpg', fileSize: 1234, size: { width: 800, height: 600 } },
      { type: 'img', isSticker: true, srcURL: 'mxc://x/2' },
      { type: 'video', isGif: true, mimeType: 'video/mp4', duration: 3.5 },
      { type: 'audio', isVoiceNote: true, mimeType: 'audio/ogg', duration: 'long' },
      { type: 'unknown', fileName: 'report\u0000.pdf', mimeType: 'application/pdf', fileSize: -1 },
      { mimeType: 'image/png' },
      null,
    ],
  };
  const r = project(m);
  assert.deepEqual(r.media, [
    { index: 0, type: 'image', mimeType: 'image/jpeg', fileName: 'IMG_1.jpg', size: 1234, width: 800, height: 600 },
    { index: 1, type: 'sticker' },
    { index: 2, type: 'video', mimeType: 'video/mp4', duration: 3.5, isGif: true },
    { index: 3, type: 'audio', mimeType: 'audio/ogg', isVoiceNote: true },
    { index: 4, type: 'file', mimeType: 'application/pdf', fileName: 'report.pdf' },
    { index: 5, type: 'image', mimeType: 'image/png' },
    { index: 6, type: 'file' },
  ]);
  assert.ok(!JSON.stringify(r).includes('mxc://') && !JSON.stringify(r).includes('a1'), 'no URL, no attachment id');
  assert.equal(project({ attachments: [] }).media, undefined);
  assert.equal(project({ attachments: Array.from({ length: 30 }, () => ({ type: 'img' })) }).media!.length, READ_MEDIA_MAX);
});

test('a package reader: projected results, one log line per call with the package id and no content', async () => {
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string) => (lines.push(String(s)), true)) as typeof process.stdout.write;
  try {
    const r = chatReader('demo');
    assert.deepEqual(await r.readMessage('!c:x', 'm1'), project(msg));
    const recent = await r.recentMessages('!c:x');
    assert.deepEqual(recent.map((m) => Object.keys(m).sort().join(',')), ['id,isSender,media,senderName,text,timestamp,type', 'id,isDeleted,isSender,media,senderName,text,timestamp,type']);
  } finally {
    process.stdout.write = write;
  }
  const reads = lines.filter((l) => l.includes(' chatread '));
  assert.equal(reads.length, 2);
  assert.match(reads[0]!, / chatread message pkg=demo\n$/);
  assert.match(reads[1]!, / chatread recent pkg=demo count=2\n$/);
  assert.ok(!lines.join('').includes('hello') && !lines.join('').includes('Sam'), 'no content in the logs');
});

test('readRange: a period read page by page backwards, oldest first, capped', async () => {
  // A paging source: 25 messages a minute apart, 10 a page, newest page first (cursor = index of the oldest).
  const all = Array.from({ length: 25 }, (_, i) => ({ id: `r${i}`, chatID: '!r:x', text: `t${i}`, isSender: i === 5, senderName: 'Sam', timestamp: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString() }));
  const paging = fakeSource(
    {
      async messages(_chatID, q) {
        const end = q.cursor ? Number(q.cursor) : all.length;
        const start = Math.max(0, end - 10);
        return { items: all.slice(start, end).reverse(), hasMore: start > 0, oldestCursor: start > 0 ? String(start) : null, newestCursor: null };
      },
    },
    'paging',
  );
  withFake(paging);
  const r = chatReader('demo');
  const texts = (x: { messages: { text?: string | null }[] }) => x.messages.map((m) => m.text).join(',');

  const since = await r.readRange('!r:x', { since: all[18]!.timestamp });
  assert.equal(texts(since), 't18,t19,t20,t21,t22,t23,t24');
  assert.deepEqual([since.truncated, since.reached], [false, true]);

  const between = await r.readRange('!r:x', { since: all[2]!.timestamp, until: all[4]!.timestamp });
  assert.equal(texts(between), 't2,t3,t4');

  const from = await r.readRange('!r:x', { fromMessageID: 'r21' });
  assert.equal(texts(from), 't21,t22,t23,t24');
  assert.equal(from.reached, true);

  const afterOwn = await r.readRange('!r:x', { afterOwn: true });
  assert.equal(afterOwn.messages.length, 19);
  assert.equal(afterOwn.messages[0]!.text, 't6');

  const capped = await r.readRange('!r:x', { since: all[0]!.timestamp, max: 4 });
  assert.equal(texts(capped), 't21,t22,t23,t24');
  assert.deepEqual([capped.truncated, capped.reached], [true, false]);

  const missing = await r.readRange('!r:x', { fromMessageID: 'nope' });
  assert.equal(missing.messages.length, 25);
  assert.equal(missing.reached, false);
  withFake(src);
});
