import type { Context } from 'hono';
import { upgradeWebSocket } from '@hono/node-server';
import WebSocket from 'ws';
import { sessions } from './context.js';
import { onBrowserFrame } from './broadcast.js';
import { SOURCE_FRAMES } from './connector.js';
import { LiveFeeds } from './livefeeds.js';
import { connectors } from './sources.js';
import { PING_MS, PongWatch } from './keepalive.js';

// One live feed per browser socket from each connector that keeps one (openLive; Beeper: one upstream socket
// per browser socket, single user), plus the frames every browser gets (broadcast.ts: the connectors' and the
// packages'). Only domain events flow down (SOURCE_FRAMES); the browser may only send a
// validated subscriptions.set and its visibility. A connector's feed that ends never closes the socket: it is
// opened again later (livefeeds.ts), so one source down never cuts the others' events.

// Frame types of a live feed that reach the browser (connector.ts; message.delivered comes by broadcast only).
const FORWARD_TYPES = new Set([...SOURCE_FRAMES].filter((t) => t !== 'message.delivered'));
const MAX_CLIENT_MSG = 1024;
const MAX_IDS = 20;
const SESSION_CHECK_MS = 30_000;
const MAX_SOCKETS = 20;

type Closer = (code: number) => void;
const bySession = new Map<string, Set<Closer>>();
let socketCount = 0;

// What each open window shows, per session (= per device): used to suppress that device's pushes.
export interface ViewState {
  visible: boolean;
  focused: boolean;
  chatID: string | null;
  /** The package space shown (its id), if any. */
  space?: string | null;
}
const views = new Map<object, ViewState & { session: string }>();

export function setView(socket: object, session: string, v: ViewState | null): void {
  if (v) views.set(socket, { ...v, session });
  else views.delete(socket);
  presenceChanged();
}

/**
 * Whether anyone has Klatchly open now (API 2.9): the browser sockets open (`open`), and how many of them say their
 * window is visible (`visible`, their last visibility report). For a package that spends something on every check of
 * its source (a quota of calls): it can check often while someone looks, and seldom when nobody does. Counts only,
 * never a session or a chat.
 */
export interface BrowserPresence {
  open: number;
  visible: number;
}
const presenceListeners = new Set<(p: BrowserPresence) => void>();
let lastPresence = '0/0';

export function browserPresence(): BrowserPresence {
  let visible = 0;
  for (const v of views.values()) if (v.visible) visible++;
  return { open: socketCount, visible };
}

/** Called when the counts change (a socket opens or closes, a window is shown or hidden); returns the unsubscribe. */
export function onBrowserPresence(f: (p: BrowserPresence) => void): () => void {
  presenceListeners.add(f);
  return () => presenceListeners.delete(f);
}

function presenceChanged(): void {
  const p = browserPresence();
  const key = `${p.open}/${p.visible}`;
  if (key === lastPresence) return;
  lastPresence = key;
  for (const f of presenceListeners) {
    try {
      f(p);
    } catch {
      // A listener's failure is its own.
    }
  }
}

/**
 * Whether a push about `chatID` should be withheld from the device of `session`: one of its windows is
 * visible and focused (the user is in the app on that device), or visible and showing that very chat.
 * Other devices are not affected. Pure; exported for tests.
 */
export function suppressed(states: Iterable<ViewState>, chatID: string): boolean {
  for (const v of states) {
    if (!v.visible) continue;
    if (v.focused || v.chatID === chatID) return true;
  }
  return false;
}

export function suppressedFor(session: string, chatID: string): boolean {
  return suppressed([...views.values()].filter((v) => v.session === session), chatID);
}

/**
 * Whether the device of `session` is looking at a package's space right now (a visible, focused window showing
 * it): the space's own pushes are then withheld from that device (e.g. replies inside the space).
 */
export function spaceViewedBy(session: string, space: string): boolean {
  for (const v of views.values()) if (v.session === session && v.visible && v.focused && v.space === space) return true;
  return false;
}

export function closeSocketsForSession(hash: string): void {
  for (const close of bySession.get(hash) ?? []) close(4001);
  bySession.delete(hash);
}

type ClientMessage = { kind: 'subscriptions'; chatIDs: string[] } | ({ kind: 'visibility' } & ViewState);

export function parseClientMessage(data: unknown): ClientMessage | null {
  if (typeof data !== 'string' || data.length > MAX_CLIENT_MSG) return null;
  let m: unknown;
  try {
    m = JSON.parse(data);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const o = m as Record<string, unknown>;
  if (o.type === 'visibility') {
    if (Object.keys(o).some((k) => k !== 'type' && k !== 'visible' && k !== 'focused' && k !== 'chatID' && k !== 'space')) return null;
    if (typeof o.visible !== 'boolean' || (o.focused !== undefined && typeof o.focused !== 'boolean')) return null;
    const chatID = o.chatID ?? null;
    if (chatID !== null && (typeof chatID !== 'string' || !chatID || chatID.length > 512 || /[\u0000-\u001f\s]/.test(chatID))) return null;
    const space = o.space ?? null;
    if (space !== null && (typeof space !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(space))) return null;
    // Older clients only sent "visible", meaning visible and focused.
    return { kind: 'visibility', visible: o.visible, focused: typeof o.focused === 'boolean' ? o.focused : o.visible, chatID, space };
  }
  if (o.type !== 'subscriptions.set' || Object.keys(o).some((k) => k !== 'type' && k !== 'chatIDs')) return null;
  const ids = o.chatIDs;
  if (!Array.isArray(ids) || ids.length > MAX_IDS) return null;
  if (!ids.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 255 && !/[\u0000-\u001f]/.test(x))) {
    return null;
  }
  if (ids.includes('*') && ids.length !== 1) return null;
  return { kind: 'subscriptions', chatIDs: ids as string[] };
}

// A connector whose package goes off closes its own live sessions (livefeeds.ts); kept here for registry.ts.
export { closeLiveOf } from './livefeeds.js';

export function wsHandler(c: Context, sessionHash: string) {
  return upgradeWebSocket(() => {
    let feeds: LiveFeeds | undefined;
    const timers: NodeJS.Timeout[] = [];
    let closed = false;
    let counted = false;
    let closer: Closer | undefined;
    let offFrames: (() => void) | undefined;
    const token = {};

    const cleanup = () => {
      if (closed) return;
      closed = true;
      views.delete(token);
      offFrames?.();
      if (counted) socketCount--;
      presenceChanged();
      timers.forEach(clearInterval);
      if (closer) bySession.get(sessionHash)?.delete(closer);
      feeds?.stop();
    };

    return {
      onOpen(_evt, ws) {
        const raw = ws.raw as unknown as WebSocket;
        if (socketCount >= MAX_SOCKETS) {
          raw.close(1013);
          return;
        }
        socketCount++;
        counted = true;
        presenceChanged();
        closer = (code) => ws.close(code);
        let set = bySession.get(sessionHash);
        if (!set) bySession.set(sessionHash, (set = new Set()));
        set.add(closer);

        const send = (text: string) => {
          if (raw.readyState === WebSocket.OPEN) raw.send(text);
        };
        // A feed that ends is opened again later (livefeeds.ts): this socket stays, with every other source's frames.
        feeds = new LiveFeeds(connectors(), {
          frame: (text, type) => {
            if (FORWARD_TYPES.has(type)) send(text);
          },
          ready: () => send('{"type":"ready"}'),
          // Every connector's feed down (a build of one): nothing is live, the browser says so and connects again.
          allDown: () => {
            if (!closed) ws.close(1011);
          },
        });
        feeds.start();
        // The frames for every browser (broadcast.ts): the connectors' (Beeper's delivered ticks: a patch for
        // one cached message; the upserts of a source without a live feed per browser) and the packages'
        // "something changed" pings, no content.
        offFrames = onBrowserFrame((ev) => {
          if (raw.readyState === WebSocket.OPEN) raw.send(JSON.stringify(ev));
        });

        // Keepalive: protocol pings both ways (the live feeds' own), plus an app-level frame so the browser can
        // detect stalls. One pong late is tolerated (a busy phone, a slow upstream): the socket goes after two in a
        // row, since each drop costs the browser a reconnect and a refresh. A live feed that stops answering
        // (LiveSession.ping) is opened again on its own (livefeeds.ts); the socket stays.
        const pongs = new PongWatch();
        raw.on('pong', () => pongs.pong());
        timers.push(
          setInterval(() => {
            if (!pongs.ping()) {
              raw.terminate();
              return;
            }
            feeds?.ping();
            raw.ping();
            if (raw.readyState === WebSocket.OPEN) raw.send('{"type":"keepalive"}');
          }, PING_MS),
          setInterval(() => {
            if (!sessions.validateHash(sessionHash)) ws.close(4001);
          }, SESSION_CHECK_MS),
        );
      },
      onMessage(evt, ws) {
        const msg = parseClientMessage(evt.data);
        if (!msg) {
          ws.close(1008);
          return;
        }
        if (msg.kind === 'visibility') {
          setView(token, sessionHash, { visible: msg.visible, focused: msg.focused, chatID: msg.chatID, space: msg.space });
          return;
        }
        feeds?.subscribe(msg.chatIDs);
      },
      onClose: cleanup,
      onError: cleanup,
    };
  })(c, async () => {});
}
