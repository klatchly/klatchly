import { ConnectorError, log, type Chat, type Message } from '#core/sdk.js';
import { api } from './upstream.js';

// Threads in Beeper's chats (extension API 2.20.0). The Desktop API (checked up to beeper-server 4.3.366) gives no
// thread field: beeper-server keeps a message's thread root internally, but its /v1 message drops it. What it does
// give is `linkedMessageID`, the message's m.in_reply_to, kept even when it is only a thread's reply fallback. A
// bridge built on mautrix bridgev2 sends each thread message of its network with m.thread and, as the fallback, an
// m.in_reply_to to the previous message of the thread (the root for the first reply); and where its network has
// threads but no replies (its room features: `thread` supported, `reply` not; Slack), it turns a Matrix reply into a
// reply in the thread of the message replied to. In such a chat every linkedMessageID is a thread link: following
// them back reaches the root, the first message without one. Elsewhere a linkedMessageID may be a real reply (and
// native Matrix threads cannot be told from the Desktop API): no threads there.
//
// Sending into a thread: a reply to its root (the bridge files it in the thread). Slack's "Also send to channel"
// cannot be told from the Desktop API: such a reply counts as in its thread only.

const enc = encodeURIComponent;

/** Whether a chat has threads from what it says of itself; undefined: it does not say (no capabilities). */
export function chatHasThreads(c: Partial<Chat> | null | undefined): boolean | undefined {
  if (!c || typeof c !== 'object') return undefined;
  // Slack has no replies: whatever the capabilities say, a reply there is a thread reply.
  if (/^slack/i.test(String(c.network ?? '')) || /^slack/i.test(String(c.accountID ?? ''))) return true;
  const caps = c.capabilities as Record<string, unknown> | null | undefined;
  if (!caps || typeof caps !== 'object' || typeof caps.thread !== 'number') return undefined;
  return caps.thread >= 1 && !(typeof caps.reply === 'number' && caps.reply >= 1);
}

// chat id → threads or not, learnt from the chats that go by (or read once).
const MAX_CHATS = 5000;
const flags = new Map<string, boolean>();

function learn(id: string, v: boolean): void {
  flags.delete(id);
  flags.set(id, v);
  if (flags.size > MAX_CHATS) flags.delete(flags.keys().next().value as string);
}

/** A chat as it leaves: `threads: true` where it has them (remembered for its messages). */
export function withThreadFlag<T extends Partial<Chat>>(c: T): T {
  if (!c || typeof c !== 'object' || typeof c.id !== 'string') return c;
  const own = chatHasThreads(c);
  if (own !== undefined) learn(c.id, own);
  const v = own ?? flags.get(c.id);
  return v ? { ...c, threads: true } : c;
}

export function withThreadFlags<P extends { items?: unknown }>(p: P): P {
  return p && Array.isArray(p.items) ? { ...p, items: (p.items as Chat[]).map(withThreadFlag) } : p;
}

/** Whether a chat has threads: what was learnt, else read once (a chat that cannot be read: none, not remembered). */
export async function threadsIn(chatID: string): Promise<boolean> {
  const known = flags.get(chatID);
  if (known !== undefined) return known;
  try {
    const c = (await api().chats.retrieve(chatID, { maxParticipantCount: 0 })) as unknown as Chat;
    const v = !!chatHasThreads({ ...c, id: chatID });
    learn(chatID, v);
    return v;
  } catch {
    return false;
  }
}

// chat id + message id → its linkedMessageID (null: none, a thread's root or a plain message), and → its thread root
// once known (null: none). Both kept a while: a message's link never changes.
const MAX_LINKS = 100_000;
const links = new Map<string, string | null>();
const roots = new Map<string, string | null>();
const key = (chatID: string, id: string) => `${chatID}\n${id}`;

function keep(m: Map<string, string | null>, k: string, v: string | null): void {
  m.set(k, v);
  if (m.size > MAX_LINKS) m.delete(m.keys().next().value as string);
}

const linkOf = (m: Message): string | null => (typeof m.linkedMessageID === 'string' && m.linkedMessageID && m.linkedMessageID !== m.id ? m.linkedMessageID : null);
// Reactions point at their target through linkedMessageID too: they belong to no thread.
const counts = (m: Message) => m.type !== 'REACTION' && !m.isHidden;

/** How far one read goes back to find roots: messages read one by one, and links followed. */
export const FETCH_BUDGET = 60;
const MAX_DEPTH = 2000;

async function fetchLink(chatID: string, id: string): Promise<string | null | undefined> {
  try {
    const m = (await api().get(`/v1/chats/${enc(chatID)}/messages/${enc(id)}`)) as Message;
    if (!m || typeof m !== 'object') return undefined;
    const l = linkOf(m);
    keep(links, key(chatID, id), l);
    return l;
  } catch {
    return undefined;
  }
}

/** The root of a message's thread (null: none), or undefined when its links could not all be read now. */
async function rootOf(chatID: string, m: Message, local: Map<string, Message>, budget: { fetches: number }): Promise<string | null | undefined> {
  const first = linkOf(m);
  keep(links, key(chatID, m.id), first);
  if (!first) return null;
  const known = roots.get(key(chatID, m.id));
  if (known !== undefined) return known;
  const chain = [m.id];
  let cur = first;
  let root: string | undefined;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const r = roots.get(key(chatID, cur));
    if (r !== undefined) {
      root = r ?? cur;
      break;
    }
    const inPage = local.get(cur);
    let next: string | null | undefined = inPage ? linkOf(inPage) : links.get(key(chatID, cur));
    if (inPage) keep(links, key(chatID, cur), next ?? null);
    if (next === undefined) {
      if (budget.fetches <= 0) return undefined;
      budget.fetches--;
      next = await fetchLink(chatID, cur);
      if (next === undefined) return undefined;
    }
    if (next === null) {
      keep(roots, key(chatID, cur), null);
      root = cur;
      break;
    }
    chain.push(cur);
    cur = next;
  }
  if (!root) return undefined;
  for (const id of chain) keep(roots, key(chatID, id), root);
  return root;
}

/**
 * These messages of a chat with their `threadRootID` where they are thread replies (a chat without threads: as
 * they are). A message whose root cannot be found now (its links not read within the budget) stays as it is.
 */
export async function withThreadRoots<T extends Message>(chatID: string, msgs: T[], budget = { fetches: FETCH_BUDGET }): Promise<T[]> {
  if (!msgs.some((m) => m && linkOf(m) && counts(m))) return msgs;
  if (!(await threadsIn(chatID))) return msgs;
  const local = new Map<string, Message>();
  for (const m of msgs) if (m && typeof m.id === 'string') local.set(m.id, m);
  const out: T[] = [];
  let missed = 0;
  // Oldest first: a reply's previous message, often in the same page, is resolved first.
  const order = msgs.map((m, i) => [m, i] as const).sort(([a], [b]) => (Date.parse(a?.timestamp ?? '') || 0) - (Date.parse(b?.timestamp ?? '') || 0));
  const result = new Map<number, T>();
  for (const [m, i] of order) {
    if (!m || typeof m.id !== 'string' || !counts(m) || !linkOf(m)) {
      result.set(i, m);
      continue;
    }
    const root = await rootOf(chatID, m, local, budget);
    if (root === undefined) missed++;
    result.set(i, root && root !== m.id ? { ...m, threadRootID: root } : m);
  }
  for (let i = 0; i < msgs.length; i++) out.push(result.get(i)!);
  if (missed) log('beeper', 'thread roots not found yet', { missed });
  return out;
}

export async function withThreadRootsPage<P extends { items?: unknown }>(chatID: string, p: P): Promise<P> {
  if (!p || !Array.isArray(p.items)) return p;
  const items = await withThreadRoots(chatID, p.items as Message[]);
  return items === p.items ? p : { ...p, items };
}

/** Upserted messages, any chat (a socket's entries): grouped by chat. */
export async function withThreadRootsEntries(entries: Message[]): Promise<Message[]> {
  if (!entries.some((m) => m && linkOf(m) && counts(m))) return entries;
  const byChat = new Map<string, Message[]>();
  for (const m of entries) if (m && typeof m.chatID === 'string') byChat.set(m.chatID, [...(byChat.get(m.chatID) ?? []), m]);
  const done = new Map<Message, Message>();
  for (const [chatID, list] of byChat) {
    const r = await withThreadRoots(chatID, list, { fetches: 20 });
    list.forEach((m, i) => done.set(m, r[i]!));
  }
  return entries.map((m) => done.get(m) ?? m);
}

/** Whether a raw frame of the Desktop API's socket may hold thread replies to look up (threadFrame). */
export const frameNeedsRoots = (text: string): boolean => text.includes('"message.upserted"') && text.includes('"linkedMessageID"');

function parseFrame(text: string): { type?: unknown; entries?: unknown[] } | null {
  try {
    const ev = JSON.parse(text) as { type?: unknown; entries?: unknown };
    return ev && Array.isArray(ev.entries) ? (ev as { type?: unknown; entries?: unknown[] }) : null;
  } catch {
    return null;
  }
}

/** A raw frame on its way to a browser: chat upserts with their thread flag. The same string when nothing changes. */
export function chatFrame(text: string): string {
  if (!text.includes('"chat.upserted"')) return text;
  const ev = parseFrame(text);
  if (!ev || ev.type !== 'chat.upserted') return text;
  const list = (ev.entries as Chat[]).map(withThreadFlag);
  return list.some((c, i) => c !== ev.entries![i]) ? JSON.stringify({ ...ev, entries: list }) : text;
}

/** A raw frame on its way to a browser: message upserts with their thread roots. The same string when nothing changes. */
export async function threadFrame(text: string): Promise<string> {
  if (!frameNeedsRoots(text)) return text;
  const ev = parseFrame(text);
  if (!ev || ev.type !== 'message.upserted') return text;
  const list = await withThreadRootsEntries(ev.entries as Message[]);
  return list.some((m, i) => m !== ev.entries![i]) ? JSON.stringify({ ...ev, entries: list }) : text;
}

/** Sending into a thread: a reply to its root, which the bridge files in the thread (a chat without: 409 unsupported). */
export async function threadReplyTarget(chatID: string, rootID: string): Promise<string> {
  if (!(await threadsIn(chatID))) throw new ConnectorError(409, 'unsupported');
  return rootID;
}

/** Tests: forgets what was learnt. */
export function resetThreadsForTests(): void {
  flags.clear();
  links.clear();
  roots.clear();
}
