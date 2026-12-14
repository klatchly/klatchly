import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LiveSession, LiveSink } from '../server/connector.js';
import { closeLiveOf, LiveFeeds, openLiveCount, READY_WAIT_MS, reopenDelay, REOPEN_MAX_MS, STABLE_MS, type LiveSource } from '../server/livefeeds.js';

// A browser socket's live feeds (livefeeds.ts; 2026-11-27: Beeper's upstream socket refused closed the browser's
// socket each time, and Zalo's live events with it): a feed that ends or stops answering is opened again with a
// backoff, the socket stays; the browser is told 'ready' once, when no feed is still opening (or after
// READY_WAIT_MS); a feed's 'ready' after that is forwarded (the browser reads again).

type Fake = LiveSource & { sinks: LiveSink[]; sessions: { subs: string[][]; closed: boolean; answers: boolean }[]; fail?: boolean };

function source(id: string): Fake {
  const k: Fake = {
    id,
    sinks: [],
    sessions: [],
    openLive(sink) {
      if (k.fail) throw new Error('cannot open');
      k.sinks.push(sink);
      const s = { subs: [] as string[][], closed: false, answers: true };
      k.sessions.push(s);
      const session: LiveSession = {
        subscribe: (ids) => void s.subs.push(ids),
        ping: () => s.answers,
        close: () => void (s.closed = true),
      };
      return session;
    },
  };
  return k;
}

function feeds(sources: LiveSource[], now = () => Date.now()) {
  const out: string[] = [];
  const f = new LiveFeeds(sources, { frame: (text) => void out.push(text), ready: () => void out.push('READY') }, now);
  return { f, out };
}

test('reopen backoff: 1 s doubling, at most a minute', () => {
  assert.deepEqual([0, 1, 2, 5, 6, 7, 40].map(reopenDelay), [1000, 2000, 4000, 32_000, REOPEN_MAX_MS, REOPEN_MAX_MS, REOPEN_MAX_MS]);
});

test("no live feed (a build without one): 'ready' at once", () => {
  const { f, out } = feeds([{ id: 'zalo' }]);
  f.start();
  assert.deepEqual(out, ['READY']);
  f.stop();
});

test("one feed down at the start: the browser is told 'ready' anyway, the other feed's frames go on, the dead one is reopened", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const beeper = source('beeper');
  const other = source('other');
  const { f, out } = feeds([beeper, other]);
  f.start();
  f.subscribe(['*']);
  assert.equal(out.length, 0);
  // Beeper's upstream refuses the socket (session lost): its feed ends.
  beeper.sinks[0]!.closed();
  assert.equal(out.length, 0, 'still waiting for the other feed');
  other.sinks[0]!.frame('{"type":"ready"}');
  assert.deepEqual(out, ['READY'], "one 'ready': the core's");
  other.sinks[0]!.frame('{"type":"chat.upserted","entries":[]}');
  assert.equal(out.at(-1), '{"type":"chat.upserted","entries":[]}');
  assert.deepEqual(f.states(), { beeper: 'down', other: 'ready' });
  // Reopened after 1 s, with the browser's subscriptions; refused again: 2 s, then 4 s.
  t.mock.timers.tick(999);
  assert.equal(beeper.sinks.length, 1);
  t.mock.timers.tick(1);
  assert.equal(beeper.sinks.length, 2);
  assert.deepEqual(beeper.sessions[1]!.subs, [['*']]);
  beeper.sinks[1]!.closed();
  t.mock.timers.tick(1999);
  assert.equal(beeper.sinks.length, 2);
  t.mock.timers.tick(1);
  assert.equal(beeper.sinks.length, 3);
  // A closed() of an earlier session changes nothing now.
  beeper.sinks[0]!.closed();
  beeper.sinks[0]!.frame('{"type":"chat.upserted","entries":[{"id":"stale"}]}');
  assert.ok(!out.some((x) => x.includes('stale')));
  // Back: its 'ready' reaches the browser (which reads again what it missed).
  beeper.sinks[2]!.frame('{"type":"ready"}');
  assert.equal(out.at(-1), '{"type":"ready"}');
  assert.deepEqual(f.states(), { beeper: 'ready', other: 'ready' });
  f.stop();
  assert.ok(beeper.sessions[2]!.closed && other.sessions[0]!.closed);
  assert.equal(openLiveCount(), 0);
});

test("a feed that neither readies nor ends: 'ready' after READY_WAIT_MS; its late 'ready' is forwarded", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = source('slow');
  const { f, out } = feeds([slow]);
  f.start();
  t.mock.timers.tick(READY_WAIT_MS - 1);
  assert.equal(out.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(out, ['READY']);
  slow.sinks[0]!.frame('{"type":"ready"}');
  assert.deepEqual(out, ['READY', '{"type":"ready"}']);
  f.stop();
});

test('a feed that stops answering its pings is closed and reopened; the others stay', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = source('a');
  const b = source('b');
  const { f, out } = feeds([a, b]);
  f.start();
  a.sinks[0]!.frame('{"type":"ready"}');
  b.sinks[0]!.frame('{"type":"ready"}');
  assert.deepEqual(out, ['READY']);
  a.sessions[0]!.answers = false;
  f.ping();
  assert.ok(a.sessions[0]!.closed && !b.sessions[0]!.closed);
  assert.deepEqual(f.states(), { a: 'down', b: 'ready' });
  t.mock.timers.tick(1000);
  assert.equal(a.sinks.length, 2);
  f.stop();
});

test('the backoff starts over only after a feed lasted STABLE_MS; one that cannot even open is retried too', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  const k = source('k');
  const { f } = feeds([k], () => clock);
  f.start();
  k.sinks[0]!.closed(); // attempt 1: 1 s
  t.mock.timers.tick(1000);
  k.sinks[1]!.frame('{"type":"ready"}');
  k.sinks[1]!.closed(); // ready but dropped at once: 2 s
  t.mock.timers.tick(1999);
  assert.equal(k.sinks.length, 2);
  t.mock.timers.tick(1);
  assert.equal(k.sinks.length, 3);
  k.sinks[2]!.frame('{"type":"ready"}');
  clock += STABLE_MS;
  k.sinks[2]!.closed(); // lasted: 1 s again
  t.mock.timers.tick(1000);
  assert.equal(k.sinks.length, 4);
  // openLive throwing: down, retried later.
  k.fail = true;
  k.sinks[3]!.closed();
  t.mock.timers.tick(2000);
  assert.deepEqual(f.states(), { k: 'down' });
  k.fail = false;
  t.mock.timers.tick(4000);
  assert.equal(k.sinks.length, 5);
  f.stop();
});

test("a connector whose package goes off: its feeds close and are not reopened; the browser still gets its 'ready'", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gone = source('gone');
  const { f, out } = feeds([gone]);
  f.start();
  closeLiveOf(gone);
  assert.ok(gone.sessions[0]!.closed);
  assert.deepEqual(out, ['READY']);
  assert.deepEqual(f.states(), { gone: 'off' });
  t.mock.timers.tick(REOPEN_MAX_MS);
  assert.equal(gone.sinks.length, 1);
  f.stop();
});

test('a package going off while its feed waits to reopen: no reopening, no frames, the others untouched', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gone = source('gone');
  const other = source('other');
  const { f, out } = feeds([gone, other]);
  f.start();
  other.sinks[0]!.frame('{"type":"ready"}');
  gone.sinks[0]!.closed(); // down, its reopening armed (1 s)
  assert.deepEqual(out, ['READY']);
  assert.deepEqual(f.states(), { gone: 'down', other: 'ready' });
  closeLiveOf(gone);
  assert.deepEqual(f.states(), { gone: 'off', other: 'ready' });
  t.mock.timers.tick(REOPEN_MAX_MS * 2);
  assert.equal(gone.sinks.length, 1, 'never opened again');
  gone.sinks[0]!.frame('{"type":"chat.upserted","entries":[{"id":"late"}]}');
  assert.ok(!out.some((x) => x.includes('late')));
  assert.ok(!other.sessions[0]!.closed);
  assert.equal(openLiveCount(), 1);
  f.stop();
  assert.equal(openLiveCount(), 0);
});

test("every connector keeps a feed (Beeper alone): no 'ready' while it is down, the socket closed as before", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const only = source('beeper');
  let allDown = 0;
  const out: string[] = [];
  const f = new LiveFeeds([only], { frame: (x) => void out.push(x), ready: () => void out.push('READY'), allDown: () => void allDown++ });
  f.start();
  t.mock.timers.tick(READY_WAIT_MS * 2);
  assert.equal(out.length, 0, 'waits for the feed, as it always did');
  only.sinks[0]!.closed();
  assert.equal(allDown, 1);
  assert.equal(out.length, 0, 'not connected');
  f.stop();
  // Up at first, then down: the same.
  const g = new LiveFeeds([only], { frame: (x) => void out.push(x), ready: () => void out.push('READY'), allDown: () => void allDown++ });
  g.start();
  only.sinks[1]!.frame('{"type":"ready"}');
  assert.deepEqual(out, ['READY']);
  only.sinks[1]!.closed();
  assert.equal(allDown, 2);
  g.stop();
  // With a connector that keeps none beside it (Zalo), Beeper down closes nothing.
  const b2 = source('beeper2');
  const h = new LiveFeeds([b2, { id: 'zalo' }], { frame: () => {}, ready: () => void out.push('READY2'), allDown: () => void allDown++ });
  h.start();
  b2.sinks[0]!.closed();
  assert.equal(allDown, 2);
  assert.equal(out.at(-1), 'READY2', "'ready' at once: Zalo is live without a feed");
  h.stop();
});
