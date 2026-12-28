import { createHash, randomBytes } from 'node:crypto';
import { log, readPrivateJson, toPlainText, writePrivateJson } from '#core/sdk.js';

// What each connection sent (send_message), so that it may edit or delete those messages and nothing else: the
// connection (a token's or a grant's id), the chat, the ids the message went by (the send's pending id first, then
// its stored one once read back) and a hash of its text, never the text. In mcp-sent.json (0600), apart from the
// credentials of mcp.json; bounded: the last MAX_PER_AGENT sends of each connection, none older than SENT_TTL_MS;
// forgotten with the connection (a token revoked, a connection ended).
//
// The id a send returns is not always the stored message's: Beeper answers a pending id the stored message gets
// another id for, read back by asking the message by its pending id (the Desktop API resolves it, as the composer's
// outbox does); Zalo answers the stored id. An edit on Zalo recalls the message and sends its text again under a new
// id: found again among the chat's latest messages (our own, sent around then, with the same text).

const FILE = 'mcp-sent.json';
export const MAX_PER_AGENT = 50;
export const SENT_TTL_MS = 7 * 86_400_000;
/** Ids a send may go by (pending, stored, those of its resends). */
const MAX_IDS = 8;

export interface SentRecord {
  /** Its own id (s-…). */
  id: string;
  /** The connection that sent it (Agent.id). */
  agent: string;
  chatID: string;
  /** Every id it went by, the pending one first. */
  ids: string[];
  /** Its stored id, once known: the one edits and deletes go to. */
  messageID?: string;
  /** When it was sent (ms). */
  at: number;
  /** SHA-256 of its text, normalized (textKey): to find it again when its id changed. */
  textHash: string;
  /** Edited by sending it again (the network has no edit): its new id is still to find. */
  resentAt?: number;
  deletedAt?: number;
}

let records: SentRecord[] | null = null;

const ID_RE = /^[\x21-\x7e]{1,512}$/;
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** A text as compared across networks: plain, without Markdown marks, spaces collapsed, lower case. */
export const textKey = (s: string | null | undefined): string =>
  toPlainText(s ?? '')
    .replace(/[*_~`\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
export const textHash = (s: string | null | undefined): string => createHash('sha256').update(textKey(s)).digest('hex');

function valid(r: unknown): r is SentRecord {
  const x = r as SentRecord;
  return (
    !!x &&
    typeof x.id === 'string' &&
    typeof x.agent === 'string' &&
    typeof x.chatID === 'string' &&
    ID_RE.test(x.chatID) &&
    Array.isArray(x.ids) &&
    x.ids.length > 0 &&
    x.ids.length <= MAX_IDS &&
    x.ids.every((i) => typeof i === 'string' && ID_RE.test(i)) &&
    (x.messageID === undefined || (typeof x.messageID === 'string' && x.ids.includes(x.messageID))) &&
    num(x.at) &&
    typeof x.textHash === 'string' &&
    /^[a-f0-9]{64}$/.test(x.textHash) &&
    (x.resentAt === undefined || num(x.resentAt)) &&
    (x.deletedAt === undefined || num(x.deletedAt))
  );
}

function load(now = Date.now()): SentRecord[] {
  if (records) return records;
  try {
    const v = (readPrivateJson(FILE) ?? {}) as { sent?: unknown };
    records = Array.isArray(v.sent) ? v.sent.filter(valid).filter((r) => now - r.at < SENT_TTL_MS) : [];
  } catch {
    log('mcp', 'state unreadable', { file: FILE });
    records = [];
  }
  return records;
}

function save(list: SentRecord[]): void {
  writePrivateJson(FILE, { sent: list });
  records = list;
}

/** Keeps what is still of use: not too old, the last MAX_PER_AGENT of each connection (newest first). */
function bounded(list: SentRecord[], now: number): SentRecord[] {
  const per = new Map<string, number>();
  return list.filter((r) => {
    if (now - r.at >= SENT_TTL_MS) return false;
    const n = (per.get(r.agent) ?? 0) + 1;
    per.set(r.agent, n);
    return n <= MAX_PER_AGENT;
  });
}

/** Records a send of this connection (newest first). */
export function recordSend(agent: string, chatID: string, pendingID: string, text: string, now = Date.now()): SentRecord {
  const r: SentRecord = { id: `s-${randomBytes(4).toString('hex')}`, agent, chatID, ids: [pendingID], at: now, textHash: textHash(text) };
  save(bounded([r, ...load(now)], now));
  return r;
}

const live = (r: SentRecord, now: number) => now - r.at < SENT_TTL_MS;

/** The send of this connection in this chat that went by this id (pending, stored or an earlier one), if any. */
export function findSend(agent: string, chatID: string, messageID: string, now = Date.now()): SentRecord | undefined {
  return load(now).find((r) => r.agent === agent && r.chatID === chatID && live(r, now) && r.ids.includes(messageID));
}

/** This connection's sends in this chat whose stored id is still unknown (newest first), not deleted. */
export function unresolved(agent: string, chatID: string, now = Date.now()): SentRecord[] {
  return load(now).filter((r) => r.agent === agent && r.chatID === chatID && live(r, now) && !r.deletedAt && !r.messageID);
}

/** Whether any send (of any connection) already goes by this stored id: never claimed twice. */
export function claimed(chatID: string, messageID: string): boolean {
  return load().some((r) => r.chatID === chatID && r.messageID === messageID);
}

/** Changes a record (by its id); the record as it is now, or undefined when it is gone. */
export function updateSend(id: string, f: (r: SentRecord) => SentRecord): SentRecord | undefined {
  const list = load();
  const at = list.findIndex((r) => r.id === id);
  if (at < 0) return undefined;
  const next = f(list[at]!);
  const copy = [...list];
  copy[at] = next;
  save(copy);
  return next;
}

/** The record with its stored id known (added to the ids it went by). */
export const withStoredID = (r: SentRecord, messageID: string): SentRecord => {
  const { resentAt: _r, ...rest } = r;
  const ids = rest.ids.includes(messageID) ? rest.ids : [...rest.ids, messageID];
  // The pending id kept first; the oldest stored ids go when there are too many.
  return { ...rest, ids: ids.length > MAX_IDS ? [ids[0]!, ...ids.slice(ids.length - MAX_IDS + 1)] : ids, messageID };
};

/**
 * Forgets every send of a connection (a token revoked, a connection ended). A failed write is only logged: its ids
 * are never given again, so records left behind serve nobody, and they go with SENT_TTL_MS.
 */
export function forgetSends(agent: string): void {
  try {
    const list = load();
    if (!list.some((r) => r.agent === agent)) return;
    save(list.filter((r) => r.agent !== agent));
  } catch {
    log('mcp', 'state not saved', { file: FILE });
  }
}

/** Forgets what was read (the package went off, a test changed the file). */
export function resetSent(): void {
  records = null;
}
