import { toPlainText } from '../../server/richtext.js';

// Which stored message is the copy of a message being sent (pending.ts): the rules, apart from the store and React.
// A native client can follow the same ones.

/**
 * Text compared loosely: the echo is rich text (HTML) rendered from our Markdown. Markdown structure dropped on both
 * sides too: quote marks, list markers, a link's URL (the echo shows its text). Composed (NFC): a network may give
 * back Vietnamese and other accented text decomposed (Zalo).
 */
export const looseText = (s: string | undefined) =>
  toPlainText(s ?? '')
    .normalize('NFC')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*(?:\d+[.)]|[-*+•])[ \t]+/gm, '')
    .replace(/[*_~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** How much earlier than the message being sent its stored copy may be dated (this device's and the network's clocks). */
export const SKEW_MS = 120_000;

/** What the rules read of a stored message. */
export interface StoredLike {
  id: string;
  timestamp: string;
  type?: string;
  text?: string;
  isSender?: boolean;
  attachments?: readonly unknown[];
  sendStatus?: { status: string };
  /** A thread's reply (Slack, threads.ts): the root it belongs to; alsoInChannel when it is in the main timeline too. */
  threadRootID?: string;
  alsoInChannel?: boolean;
}

/**
 * A reply shown in its thread only (threads.ts inThreadOnly): never the copy of a message sent from the main timeline
 * (its sends go there; one into a thread goes through the thread panel, ThreadPanel.tsx).
 */
const threadOnly = (m: StoredLike) => typeof m.threadRootID === 'string' && !!m.threadRootID && m.threadRootID !== m.id && !m.alsoInChannel;

/** What the rules read of a message being sent. */
export interface SendingLike {
  localId: string;
  text: string;
  attachment?: unknown;
  status: 'pending' | 'failed' | 'unknown';
  pendingID?: string;
  /** ISO 8601: when it was made. */
  createdAt: string;
  /** Our messages already stored when it was made: never its copy. */
  before?: readonly string[];
}

/**
 * Whether a message looked up by a send's pending ID is its stored copy: under another ID (the server resolved the
 * pending ID), or under the same one when the connector gives the stored ID as the pending ID (Zalo) and nothing says
 * it is still being sent or failed.
 */
export function isStoredCopy(m: StoredLike | null | undefined, pendingID: string): boolean {
  if (!m?.id) return false;
  if (m.id !== pendingID) return true;
  const status = m.sendStatus?.status?.toUpperCase() ?? '';
  return !!m.isSender && status !== 'PENDING' && !status.startsWith('FAIL');
}

const millis = (iso: string | undefined) => {
  const n = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/** Our messages stored since `since` (ms): the `before` of a message made now. */
export function ownSince(messages: readonly StoredLike[], since: number): string[] {
  return messages.filter((m) => m.isSender && m.type !== 'REACTION' && (millis(m.timestamp) ?? 0) >= since).map((m) => m.id);
}

/**
 * The messages being sent of a chat (`mine`, in the order they were made) whose stored copy is among `messages` (a
 * live event, a page loaded or reloaded, one looked up): local ID → stored ID. The copy is one of ours carrying its
 * pending ID; else (the echo often comes before the send's answer) the oldest of ours not taken yet (`claimed`: by an
 * earlier send) of the same kind and loosely the same text, stored at most SKEW_MS before it was made and not
 * already there then, never a thread's reply shown in its thread only. Two identical sends stay two. A failed one only
 * by its pending ID.
 */
export function matchStored(mine: readonly SendingLike[], messages: readonly StoredLike[], claimed: ReadonlySet<string> = new Set()): Map<string, string> {
  const out = new Map<string, string>();
  if (!mine.length) return out;
  const own = messages.filter((m) => m.isSender && m.type !== 'REACTION' && !!m.id);
  if (!own.length) return out;
  const taken = new Set<string>();
  for (const o of mine) {
    const m = o.pendingID ? own.find((x) => x.id === o.pendingID && !taken.has(x.id)) : undefined;
    if (!m) continue;
    taken.add(m.id);
    out.set(o.localId, m.id);
  }
  const byTime = own
    .filter((m) => !taken.has(m.id) && !claimed.has(m.id) && !threadOnly(m))
    .sort((a, b) => (millis(a.timestamp) ?? Infinity) - (millis(b.timestamp) ?? Infinity));
  for (const o of mine) {
    if (out.has(o.localId) || o.status === 'failed') continue;
    const text = looseText(o.text);
    const made = millis(o.createdAt);
    const withFile = !!o.attachment;
    const m = byTime.find((x) => {
      if (taken.has(x.id) || o.before?.includes(x.id)) return false;
      const at = millis(x.timestamp);
      if (made !== undefined && at !== undefined && at < made - SKEW_MS) return false;
      const withAtt = !!x.attachments?.length;
      return withFile === withAtt && (withAtt || looseText(x.text) === text);
    });
    if (!m) continue;
    taken.add(m.id);
    out.set(o.localId, m.id);
  }
  return out;
}
