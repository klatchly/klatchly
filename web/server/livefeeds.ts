import type { LiveSession, LiveSink } from './connector.js';
import { log } from './log.js';

// The live feeds of one browser socket (ws.ts): one per connector that keeps one (openLive; Beeper: an upstream
// socket of the Desktop API). A feed that ends or stops answering its pings is opened again later, with a backoff;
// the browser's socket stays, and with it every other connector's frames (2026-11-27: beeper-server lost its
// session, its upstream socket was refused, and the core closed the browser's socket each time, so Zalo's live
// events and the "connected" state went with it). The browser is told 'ready' once: when every feed is ready or
// down (or none is kept), or READY_WAIT_MS after the socket opened, whichever comes first. A feed's 'ready' after
// that (it came back, or came late) goes to the browser as it is: the browser reads again what may have changed.
// When every connector keeps a feed (a build of Beeper alone), nothing is live while they are all down: the browser
// socket is closed then, as before, and 'ready' waits for a feed that is (LiveOut.allDown).

/** How long the browser's 'ready' waits for the feeds still opening. */
export const READY_WAIT_MS = 5_000;
/** The longest wait before a feed that ended is opened again. */
export const REOPEN_MAX_MS = 60_000;
/** The backoff starts over only once a feed has lasted this long (a feed that opens then drops at once keeps growing). */
export const STABLE_MS = 2 * 60_000;

/** The wait before opening again a feed that ended, after `attempt` attempts in a row. */
export const reopenDelay = (attempt: number): number => Math.min(REOPEN_MAX_MS, 1000 * 2 ** Math.min(attempt, 16));

/** A connector as the feeds see it. */
export interface LiveSource {
  id: string;
  openLive?(sink: LiveSink): LiveSession;
}

/** Where a browser socket's feeds go: the frames to forward (with their type), and the socket's one 'ready'. */
export interface LiveOut {
  frame(text: string, type: string): void;
  ready(): void;
  /**
   * Every connector keeps a live feed and every one is down (a build of one connector, its upstream gone): nothing
   * is live, the browser socket is closed as before (the browser says it is not connected and connects again).
   */
  allDown?(): void;
}

type Feed = {
  source: LiveSource;
  session?: LiveSession;
  /** Each opening's own token: what an earlier session still says is ignored. */
  run?: object;
  state: 'opening' | 'ready' | 'down' | 'off';
  attempt: number;
  readyAt?: number;
  timer?: ReturnType<typeof setTimeout>;
};

// Every browser socket's feeds: a connector whose package goes off closes its own, the ones waiting to open again
// included (closeLiveOf).
const instances = new Set<LiveFeeds>();

/** Closes the live feeds of a connector whose package went off (registry.ts), open or waiting to reopen; the browsers' sockets stay. */
export function closeLiveOf(source: object): void {
  for (const x of instances) x.drop(source);
}

/** The live sessions open now (tests). */
export const openLiveCount = (): number => [...instances].reduce((n, x) => n + x.openCount(), 0);

export class LiveFeeds {
  private readonly feeds: Feed[];
  private told = false;
  private stopped = false;
  private wait?: ReturnType<typeof setTimeout>;
  private subs?: string[];
  /** Every connector keeps a live feed (none answers otherwise: LiveOut.allDown). */
  private readonly allLive: boolean;

  constructor(
    sources: readonly LiveSource[],
    private readonly out: LiveOut,
    private readonly now: () => number = Date.now,
  ) {
    this.feeds = sources.filter((k) => !!k.openLive).map((source) => ({ source, state: 'opening' as const, attempt: 0 }));
    this.allLive = this.feeds.length > 0 && this.feeds.length === sources.length;
  }

  start(): void {
    instances.add(this);
    for (const f of this.feeds) this.open(f);
    if (this.told || this.stopped) return;
    this.settle();
    // Every connector keeps a feed: the browser waits for one to be ready, as it always did (nothing else is live).
    if (!this.told && !(this.allLive && this.out.allDown)) {
      this.wait = setTimeout(() => this.tell(), READY_WAIT_MS);
      this.wait.unref?.();
    }
  }

  /** The browser's chat subscriptions: to every open feed, and to each one opened again later. */
  subscribe(chatIDs: string[]): void {
    this.subs = chatIDs;
    for (const f of this.feeds) f.session?.subscribe(chatIDs);
  }

  /** Keepalive (every PING_MS): a feed that counts as gone is closed and opened again later; the socket stays. */
  ping(): void {
    for (const f of this.feeds) {
      const s = f.session;
      if (!s || s.ping()) continue;
      log('ws', 'live feed unanswered', { id: f.source.id });
      const run = f.run;
      s.close();
      this.down(f, run);
    }
  }

  /** The browser's socket has gone: every feed closes, nothing opens again. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    instances.delete(this);
    clearTimeout(this.wait);
    for (const f of this.feeds) {
      clearTimeout(f.timer);
      const s = f.session;
      f.session = undefined;
      f.run = undefined;
      f.state = 'off';
      s?.close();
    }
  }

  /** The feeds of a connector whose package went off: closed, never opened again (closeLiveOf). */
  drop(source: object): void {
    let changed = false;
    for (const f of this.feeds) {
      if (f.source !== source || f.state === 'off') continue;
      changed = true;
      clearTimeout(f.timer);
      f.timer = undefined;
      const s = f.session;
      f.session = undefined;
      f.run = undefined;
      f.state = 'off';
      s?.close();
    }
    if (changed) this.settle();
  }

  /** The sessions open now. */
  openCount(): number {
    return this.feeds.filter((f) => !!f.session).length;
  }

  /** Each feed's state (tests, logs). */
  states(): Record<string, Feed['state']> {
    return Object.fromEntries(this.feeds.map((f) => [f.source.id, f.state]));
  }

  private open(f: Feed): void {
    f.timer = undefined;
    if (this.stopped || f.state === 'off') return;
    const run = {};
    f.run = run;
    f.state = 'opening';
    f.readyAt = undefined;
    let session: LiveSession;
    try {
      session = f.source.openLive!({
        frame: (text) => this.onFrame(f, run, text),
        closed: () => this.down(f, run),
      });
    } catch {
      log('ws', 'live feed failed to open', { id: f.source.id });
      this.down(f, run);
      return;
    }
    // It may have ended already (closed() during openLive).
    if (f.run !== run) {
      session.close();
      return;
    }
    f.session = session;
    if (this.subs) session.subscribe(this.subs);
  }

  private onFrame(f: Feed, run: object, text: string): void {
    if (f.run !== run || this.stopped) return;
    let type: unknown;
    try {
      type = (JSON.parse(text) as { type?: unknown }).type;
    } catch {
      return;
    }
    if (typeof type !== 'string') return;
    if (type === 'ready') {
      const back = f.attempt > 0;
      f.state = 'ready';
      f.readyAt = this.now();
      if (back) log('ws', 'live feed back', { id: f.source.id });
      // The browser's first 'ready' is the core's (settle); a later one is the feed's own: read again.
      if (this.told) this.out.frame(text, type);
      else this.settle();
      return;
    }
    this.out.frame(text, type);
  }

  private down(f: Feed, run: object | undefined): void {
    if (run === undefined || f.run !== run || this.stopped || f.state === 'off') return;
    f.session = undefined;
    f.run = undefined;
    if (f.readyAt !== undefined && this.now() - f.readyAt >= STABLE_MS) f.attempt = 0;
    f.state = 'down';
    const delay = reopenDelay(f.attempt++);
    log('ws', 'live feed down', { id: f.source.id, retryMs: delay });
    f.timer = setTimeout(() => this.open(f), delay);
    f.timer.unref?.();
    if (this.allLive && this.out.allDown && this.feeds.every((x) => x.state === 'down' || x.state === 'off')) {
      log('ws', 'every live feed down');
      this.out.allDown();
      return;
    }
    this.settle();
  }

  /** The browser's 'ready' once no feed is still opening (and one is up, when every connector keeps one). */
  private settle(): void {
    if (this.told || this.feeds.some((f) => f.state === 'opening')) return;
    if (this.allLive && this.out.allDown && !this.feeds.some((f) => f.state === 'ready')) return;
    this.tell();
  }

  private tell(): void {
    if (this.told || this.stopped) return;
    this.told = true;
    clearTimeout(this.wait);
    this.out.ready();
  }
}
