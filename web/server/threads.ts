import type { ConnectorModule } from './registry.js';
import type { Message, ThreadPage, ThreadSummary } from './connector.js';

// Threads (extension API 2.20.0). A connector marks the replies of its chats' threads (Message.threadRootID); the
// core keeps, in memory, the replies it has seen go by (pages, single messages, live upserts, threads read) and adds
// to each root it serves what a client shows under it (Message.threadSummary). Nothing is written to disk: after a
// restart the summaries fill again as the pages are read (the newest first, so a root's later replies are usually
// seen before the root). A thread is read (readThread) through the connector's own `threads.replies`, else by going
// back through the chat's pages from the newest until the root, bounded.

type Reply = { at: string; senderID?: string; name?: string; isSelf?: boolean; unread?: boolean };

const MAX_CHATS = 400;
const MAX_ROOTS = 2000;
const MAX_REPLIES = 5000;
const MAX_PARTICIPANTS = 5;
/** readThread without the connector's own: at most this many pages, and messages, read back. */
export const SCAN_PAGES = 40;
export const SCAN_MESSAGES = 2000;
const SCAN_LIMIT = 100;

// chat → root → reply id → what the summary needs; maps re-inserted on use (the oldest dropped first).
const index = new Map<string, Map<string, Map<string, Reply>>>();

function touch<K, V>(m: Map<K, V>, k: K, v: V, max: number): void {
  m.delete(k);
  m.set(k, v);
  if (m.size > max) m.delete(m.keys().next().value as K);
}

const shown = (m: Message) => m.type !== 'REACTION' && !m.isHidden;

/** Notes the thread replies among these messages of a chat (a deleted one leaves its thread). */
export function noteThreadReplies(chatID: string, msgs: readonly Message[]): void {
  for (const m of msgs) {
    if (!m || typeof m.id !== 'string' || typeof m.threadRootID !== 'string' || m.threadRootID === m.id) continue;
    const roots = index.get(chatID) ?? new Map<string, Map<string, Reply>>();
    touch(index, chatID, roots, MAX_CHATS);
    const replies = roots.get(m.threadRootID) ?? new Map<string, Reply>();
    touch(roots, m.threadRootID, replies, MAX_ROOTS);
    if (m.isDeleted || !shown(m)) {
      replies.delete(m.id);
      continue;
    }
    replies.set(m.id, {
      at: typeof m.timestamp === 'string' ? m.timestamp : '',
      ...(typeof m.senderID === 'string' ? { senderID: m.senderID } : {}),
      ...(typeof m.senderName === 'string' && m.senderName ? { name: m.senderName } : {}),
      ...(m.isSender === true ? { isSelf: true } : {}),
      ...(typeof m.isUnread === 'boolean' ? { unread: m.isUnread } : {}),
    });
    if (replies.size > MAX_REPLIES) replies.delete(replies.keys().next().value as string);
  }
}

/** The events of a source's feed (message.upserted entries, any chat). */
export function noteThreadEntries(entries: readonly Message[]): void {
  const byChat = new Map<string, Message[]>();
  for (const m of entries) {
    if (!m || typeof m.chatID !== 'string' || typeof m.threadRootID !== 'string') continue;
    byChat.set(m.chatID, [...(byChat.get(m.chatID) ?? []), m]);
  }
  for (const [chatID, list] of byChat) noteThreadReplies(chatID, list);
}

/** A root's summary from the replies known, or undefined when none is. */
export function threadSummary(chatID: string, rootID: string): ThreadSummary | undefined {
  const replies = index.get(chatID)?.get(rootID);
  if (!replies?.size) return undefined;
  return summarize(replies.values());
}

export function summarize(replies: Iterable<Reply>): ThreadSummary | undefined {
  const list = [...replies].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  if (!list.length) return undefined;
  const participants: ThreadSummary['participants'] = [];
  const seen = new Set<string>();
  for (const r of list) {
    const id = r.senderID ?? '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    participants.push({ id, ...(r.name ? { name: r.name } : {}), ...(r.isSelf ? { isSelf: true } : {}) });
    if (participants.length >= MAX_PARTICIPANTS) break;
  }
  const told = list.filter((r) => r.unread !== undefined);
  return {
    count: list.length,
    ...(list[0]!.at ? { lastReplyAt: list[0]!.at } : {}),
    participants,
    ...(told.length ? { unread: told.filter((r) => r.unread).length } : {}),
  };
}

/** A message as served: noted if a reply, with its summary if a root (a connector's own summary is replaced). */
export function withThread<T extends Message>(chatID: string, m: T): T {
  if (!m || typeof m !== 'object' || typeof m.id !== 'string') return m;
  noteThreadReplies(chatID, [m]);
  const summary = typeof m.threadRootID === 'string' ? undefined : threadSummary(chatID, m.id);
  if (!summary && m.threadSummary === undefined) return m;
  const { threadSummary: _drop, ...rest } = m;
  return (summary ? { ...rest, threadSummary: summary } : rest) as T;
}

/** A page as served: its replies noted first (a root and its replies may share the page), then the roots summed up. */
export function withThreads<P extends { items?: unknown }>(chatID: string, page: P): P {
  if (!page || !Array.isArray(page.items)) return page;
  const items = page.items as Message[];
  noteThreadReplies(chatID, items);
  if (!index.get(chatID)?.size && !items.some((m) => m?.threadSummary !== undefined)) return page;
  return { ...page, items: items.map((m) => withThread(chatID, m)) };
}

const byTime = (a: Message, b: Message) => {
  const ta = Date.parse(a.timestamp ?? '') || 0;
  const tb = Date.parse(b.timestamp ?? '') || 0;
  if (ta !== tb) return ta - tb;
  return (a.sortKey ?? '') < (b.sortKey ?? '') ? -1 : (a.sortKey ?? '') > (b.sortKey ?? '') ? 1 : 0;
};

/**
 * A thread, its root and replies oldest first. A message id that is itself a reply reads its thread. Through the
 * connector's `threads.replies`, else read back from the chat's newest page until the root (SCAN_PAGES pages and
 * SCAN_MESSAGES messages at most: `complete` false beyond), with the replies already known added.
 */
export async function readThread(source: ConnectorModule, chatID: string, id: string): Promise<ThreadPage> {
  let root = await source.message(chatID, id);
  if (typeof root.threadRootID === 'string' && root.threadRootID !== root.id) root = await source.message(chatID, root.threadRootID);
  const rootID = root.id;
  let page: ThreadPage;
  if (source.threads?.replies) page = await source.threads.replies(chatID, rootID);
  else {
    const found = new Map<string, Message>();
    const rootAt = Date.parse(root.timestamp ?? '') || 0;
    let cursor: string | undefined;
    let read = 0;
    let complete = false;
    for (let n = 0; n < SCAN_PAGES && read < SCAN_MESSAGES; n++) {
      const p = await source.messages(chatID, cursor ? { cursor, direction: 'before', limit: SCAN_LIMIT } : { limit: SCAN_LIMIT });
      const items = Array.isArray(p?.items) ? p.items : [];
      read += items.length;
      noteThreadReplies(chatID, items);
      let reached = false;
      for (const m of items) {
        if (m.threadRootID === rootID && m.id !== rootID) found.set(m.id, m);
        if (m.id === rootID || (rootAt && (Date.parse(m.timestamp ?? '') || Infinity) < rootAt)) reached = true;
      }
      if (reached || !p.hasMore || !p.oldestCursor) {
        complete = reached || !p.hasMore;
        break;
      }
      cursor = p.oldestCursor;
    }
    page = { root, items: [...found.values()], complete };
  }
  const items = page.items.filter((m) => m && m.threadRootID === rootID && m.id !== rootID && !m.isDeleted && shown(m)).sort(byTime);
  // What this read did not reach stays out of the summary only if the read was complete.
  const known = index.get(chatID)?.get(rootID);
  if (page.complete && known) for (const k of [...known.keys()]) if (!items.some((m) => m.id === k)) known.delete(k);
  noteThreadReplies(chatID, items);
  return { root: withThread(chatID, page.root), items, complete: page.complete };
}

/** Tests: forgets every reply. */
export function resetThreadsForTests(): void {
  index.clear();
}
