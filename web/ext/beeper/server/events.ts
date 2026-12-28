import WebSocket from 'ws';
import { log, type Chat, type LiveSession, type LiveSink, type Message, type SourceFeed } from '#core/sdk.js';
import { notifyUnauthorized, upstreamToken, upstreamWs } from './upstream.js';
import { enrichFrame, onDeliveryEvent, trackDelivery } from './delivery.js';
import { localChats, localFrame } from './localread.js';
import { accountsPending } from './accounts.js';
import { desktop } from './desktop.js';
import { dropScan, patchScan } from './inbox.js';
import { chatFrame, frameNeedsRoots, threadFrame, withThreadFlag, withThreadRootsEntries } from './threads.js';

// The Desktop API's WebSocket, twice over (moved from the core's pushwatch.ts and ws.ts):
// - one persistent socket subscribed to every chat, independent of the browsers: its chat and message upserts go
//   to the core (badge, push notifications, the 'events' augmentations), and our own messages' upserts feed the
//   delivered-tick inference first (delivery.ts);
// - one socket per browser socket (openLive), with that browser's own chat subscriptions: its frames go to that
//   browser, our messages with the delivered ticks inferred so far (upstream copies never carry them).
// Both carry the token in use (upstream.ts). A handshake refused with 401 asks health.ts to check at once; while
// beeper-server is signed out (no token works) the persistent socket waits for the next change (restart(), from
// index.ts: the token changed, or health came back) instead of reconnecting blindly, and a browser socket gets a
// dormant feed: no upstream socket, never ended by itself, so the core's LiveFeeds (server/livefeeds.ts, which opens a
// feed that ended again with a backoff) does not reopen it in a loop, and the core tells the browser 'ready'
// at once (the dormant feed says 'ready': nothing is live from it, the banner says why). When the token changes or
// beeper-server works again, every feed is ended (closeLiveSessions): LiveFeeds opens it again after its backoff
// (a second or a few: the dormant feed never counted as a failure), with the new token.

const PING_MS = 25_000;
// Pings in a row left unanswered before an upstream socket counts as dead: one late pong (beeper-server busy) is
// tolerated, since each drop costs a reconnect, a badge recount and the browsers' refresh.
const MISSED_PONGS = 2;
// The reconnect backoff starts over only once a connection has lasted this long, not on each 'ready': beeper-server
// accepting the socket then missing its pongs (overloaded) would otherwise be reconnected to every second.
export const STABLE_MS = 2 * 60_000;

/** How long a live upsert may wait for its thread root before it goes on without (threads.ts). */
export const THREAD_WAIT_MS = 3000;

/** `p`, or `fallback` when it takes longer than THREAD_WAIT_MS or fails. */
function withinTime<T>(p: Promise<T>, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), THREAD_WAIT_MS);
    timer.unref?.();
  });
  return Promise.race([p.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

/** The attempt count to go on from once a socket closed that was up `upFor` ms (undefined: never ready). */
export const attemptAfter = (attempt: number, upFor: number | undefined): number => (upFor !== undefined && upFor >= STABLE_MS ? 0 : attempt);

/** A socket with the token in use, or null while there is none to use (signed out). */
function connect(): WebSocket | null {
  let token: string;
  try {
    token = upstreamToken();
  } catch {
    return null;
  }
  const ws = new WebSocket(upstreamWs(), {
    headers: { Authorization: `Bearer ${token}` },
    maxPayload: 32 * 1024 * 1024,
    handshakeTimeout: 10_000,
  });
  // A refused handshake: a 401 is the token refused (health.ts checks at once); the socket is dropped either way.
  ws.on('unexpected-response', (_req, res) => {
    res.resume();
    if (res.statusCode === 401) notifyUnauthorized();
    ws.terminate();
  });
  return ws;
}

export class BeeperEvents {
  private ws?: WebSocket;
  private timer?: NodeJS.Timeout;
  private ping?: NodeJS.Timeout;
  private attempt = 0;
  private readyAt?: number;
  private stopped = false;
  private offDelivery?: () => void;
  /** Each socket's generation: the close of one replaced by restart() schedules nothing. */
  private gen = 0;
  /** No socket: signed out, it waits for restart(). */
  waiting = false;
  /** Message upserts, each after the one before (their thread roots may need a read). */
  private order: Promise<void> = Promise.resolve();
  private waitingRoots = 0;

  constructor(
    private readonly feed: SourceFeed,
    /** Whether to try now (health.ts: not while no token works); a refused socket then waits for restart(). */
    private readonly mayConnect: () => boolean = () => true,
  ) {}

  start(): void {
    if (this.stopped) return;
    // Delivered ticks inferred by delivery.ts: a patch for one cached message, to every browser.
    this.offDelivery ??= onDeliveryEvent((ev) => this.feed.toBrowsers(ev));
    const ws = this.mayConnect() ? connect() : null;
    if (!ws) {
      this.waiting = true;
      log('pushwatch', 'waiting for a working token');
      return;
    }
    this.waiting = false;
    const gen = ++this.gen;
    this.ws = ws;
    let missed = 0;
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'subscriptions.set', chatIDs: ['*'] }));
      this.ping = setInterval(() => {
        if (missed >= MISSED_PONGS) return ws.terminate();
        missed++;
        ws.ping();
      }, PING_MS);
      this.ping.unref();
    });
    ws.on('pong', () => (missed = 0));
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let ev: { type?: unknown; entries?: unknown };
      try {
        ev = JSON.parse(data.toString()) as typeof ev;
      } catch {
        return;
      }
      if (ev.type === 'ready') {
        this.readyAt = Date.now();
        // Events may have been missed while it was away: the shared chat scan is read again (inbox.ts).
        dropScan();
        log('pushwatch', 'connected');
        // First start: learns the accounts now that beeper-server answers (accounts.ts), without waiting for a list.
        if (accountsPending()) desktop.accounts().catch(() => log('beeper', 'accounts listing failed'));
        this.feed.event({ type: 'ready' });
        return;
      }
      if (!Array.isArray(ev.entries)) return;
      if (ev.type === 'chat.upserted') {
        // The shared chat scan takes them as upstream gives them (discreet reads are applied on the way out).
        patchScan(ev.entries as Chat[]);
        this.feed.event({ type: 'chat.upserted', entries: localChats((ev.entries as Chat[]).map(withThreadFlag)) });
      }
      else if (ev.type === 'message.upserted') {
        // Delivered ticks inferred from the upsert sequence of our own messages (delivery.ts).
        try {
          void trackDelivery(ev.entries);
        } catch {
          log('pushwatch', 'delivery tracker error');
        }
        // Thread replies with their root (threads.ts), in the order they came; at once when none may be one.
        const entries = ev.entries as Message[];
        if (!this.waitingRoots && !entries.some((m) => typeof m?.linkedMessageID === 'string')) {
          this.feed.event({ type: 'message.upserted', entries });
          return;
        }
        this.waitingRoots++;
        this.order = this.order
          .then(() => withinTime(withThreadRootsEntries(entries), entries))
          .then((list) => this.feed.event({ type: 'message.upserted', entries: list }))
          .catch(() => log('pushwatch', 'thread roots error'))
          .finally(() => this.waitingRoots--);
      }
    });
    ws.on('close', () => {
      if (gen !== this.gen) return;
      clearInterval(this.ping);
      dropScan();
      this.feed.event({ type: 'closed' });
      this.attempt = attemptAfter(this.attempt, this.readyAt === undefined ? undefined : Date.now() - this.readyAt);
      this.readyAt = undefined;
      this.ws = undefined;
      if (this.stopped) return;
      if (!this.mayConnect()) {
        this.waiting = true;
        log('pushwatch', 'waiting for a working token');
        return;
      }
      const delay = Math.min(60_000, 1000 * 2 ** this.attempt++);
      // Unref'd: the app's server keeps the process; a stopped or test registry does not wait for it.
      this.timer = setTimeout(() => this.start(), delay).unref();
    });
    ws.on('error', () => log('pushwatch', 'upstream error'));
  }

  /**
   * Starts over now, with the token in use and the backoff reset: the token changed, or beeper-server works again.
   * The socket open (or waiting to reconnect) is dropped first.
   */
  restart(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.attempt = 0;
    const old = this.ws;
    if (old) {
      this.gen++;
      this.ws = undefined;
      clearInterval(this.ping);
      this.readyAt = undefined;
      old.terminate();
      dropScan();
      this.feed.event({ type: 'closed' });
    }
    this.start();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.ping);
    this.offDelivery?.();
    this.ws?.close();
  }
}

// What makes each browser's feed end (its browser then reconnects): closeLiveSessions.
const liveClosers = new Set<() => void>();

/** Ends every browser's live feed (the token changed): each browser reconnects, and gets one with the new token. */
export function closeLiveSessions(): void {
  for (const close of [...liveClosers]) close();
}

/** The connector's `openLive`: one upstream socket for one browser socket (a dormant feed while signed out). */
export function openLive(sink: LiveSink): LiveSession {
  const upstream = connect();
  if (!upstream) return dormant(sink);
  const queue: string[] = [];
  const closer = () => upstream.terminate();
  liveClosers.add(closer);
  let missed = 0;
  let closed = false;
  upstream.on('open', () => {
    for (const m of queue.splice(0)) upstream.send(m);
  });
  // Frames in the order they came: a message upsert may wait for its thread root (threads.ts), at most THREAD_WAIT_MS;
  // the others go at once unless one waits before them.
  let order: Promise<void> = Promise.resolve();
  let waiting = 0;
  // Our messages keep the delivered ticks inferred so far; chats, their unread counts and thread flag as Klatchly shows them.
  const out = (t: string) => {
    if (!closed) sink.frame(localFrame(chatFrame(enrichFrame(t))));
  };
  upstream.on('message', (data, isBinary) => {
    if (isBinary) return;
    const text = data.toString();
    if (!waiting && !frameNeedsRoots(text)) return out(text);
    waiting++;
    order = order
      .then(() => withinTime(threadFrame(text), text))
      .then(out)
      .catch(() => log('ws', 'thread frame error'))
      .finally(() => waiting--);
  });
  upstream.on('close', () => {
    liveClosers.delete(closer);
    if (!closed) sink.closed();
  });
  upstream.on('error', () => {
    log('ws', 'upstream error');
  });
  upstream.on('pong', () => (missed = 0));
  return {
    subscribe(chatIDs) {
      const text = JSON.stringify({ type: 'subscriptions.set', chatIDs });
      if (upstream.readyState === WebSocket.OPEN) upstream.send(text);
      else if (queue.length < 4) queue.push(text);
    },
    ping() {
      if (missed >= MISSED_PONGS) return false;
      if (upstream.readyState === WebSocket.OPEN) {
        missed++;
        upstream.ping();
      }
      return true;
    },
    close() {
      closed = true;
      liveClosers.delete(closer);
      if (upstream.readyState <= WebSocket.OPEN) upstream.terminate();
    },
  };
}

/** A feed with nothing behind it (no token works now): ended by closeLiveSessions once one does. */
function dormant(sink: LiveSink): LiveSession {
  let closed = false;
  const closer = () => {
    liveClosers.delete(closer);
    if (!closed) sink.closed();
  };
  liveClosers.add(closer);
  // Nothing to wait for: the core tells the browser 'ready' at once instead of after READY_WAIT_MS.
  sink.frame('{"type":"ready"}');
  return {
    subscribe() {},
    ping: () => true,
    close() {
      closed = true;
      liveClosers.delete(closer);
    },
  };
}
