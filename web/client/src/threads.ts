import type { Chat, Message, ThreadPage } from './types.js';

// Threads (Slack): which messages leave the main timeline, and how live replies join an open thread. Pure (unit-tested
// in test/threads.test.ts); the panel is ThreadPanel.tsx, the summary row under a root is in MessageItem.tsx.

export const hasThreads = (chat: Chat | undefined): boolean => chat?.threads === true;

/** A reply that lives in its thread only: not drawn in the chat's main timeline. */
export const inThreadOnly = (chat: Chat | undefined, m: Message): boolean =>
  hasThreads(chat) && typeof m.threadRootID === 'string' && m.threadRootID !== m.id && !m.alsoInChannel;

/** The thread a message opens: its own when it is a reply, else the one it starts. */
export const threadOf = (m: Message): string => (typeof m.threadRootID === 'string' && m.threadRootID ? m.threadRootID : m.id);

const ts = (s?: string) => Date.parse(s ?? '') || 0;

/**
 * An open thread with these upserted messages: its replies added or replaced (a deleted one removed), the root
 * replaced (its summary kept when the new copy has none), oldest first. The same page when none is about it.
 */
export function mergeThread(page: ThreadPage | undefined, msgs: readonly Message[]): ThreadPage | undefined {
  if (!page) return page;
  const rootID = page.root.id;
  let root = page.root;
  const items = new Map(page.items.map((m) => [m.id, m]));
  let changed = false;
  for (const m of msgs) {
    if (m.id === rootID) {
      root = { ...m, ...(m.threadSummary || !root.threadSummary ? {} : { threadSummary: root.threadSummary }) };
      changed = true;
    } else if (m.threadRootID === rootID) {
      if (m.isDeleted && !items.has(m.id)) continue;
      items.set(m.id, m);
      changed = true;
    }
  }
  if (!changed) return page;
  const list = [...items.values()].filter((m) => m.type !== 'REACTION' && !m.isHidden).sort((a, b) => ts(a.timestamp) - ts(b.timestamp));
  return { ...page, root, items: list };
}

/**
 * A live copy of a cached message: the thread fields the server adds when it serves a message (the root's summary)
 * or may not have had time to add (a reply's root) are kept when the copy lacks them.
 */
export function keepThread(old: Message, m: Message): Message {
  const summary = m.threadSummary === undefined && old.threadSummary !== undefined && m.threadRootID === undefined;
  const root = m.threadRootID === undefined && old.threadRootID !== undefined;
  if (!summary && !root) return m;
  return { ...m, ...(summary ? { threadSummary: old.threadSummary } : {}), ...(root ? { threadRootID: old.threadRootID } : {}) };
}
