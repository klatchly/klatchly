import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dataPath } from './config.js';
import { ConnectorError, type Chat, type ChatFlag, type ChatSearchQuery, type ConnectorShape, type LocalFlag, type Page, type SourceEvent, type SourceFeed } from './connector.js';
import { log } from './log.js';
import type { BrowserFrame } from './broadcast.js';
import type { ConnectorModule } from './registry.js';

// Chat flags kept by Klatchly for networks that keep none (API 2.5.0): a connector lists in `localFlags` the flags
// its network lacks (pinned, muted, archived, low priority), and the core keeps them for its chats in the data
// volume (chatflags.json: chat ids and `true` flags, nothing else). The registry wraps such a connector
// (localFlagged) so that every reader of the core sees its chats with these flags, as if the network had them: the
// lists (an archived or low-priority chat leaves the chat list; the inbox searches filter by them), one chat, the
// searches' chats, unreadChats (the badge, an accounts page's figures), its feed's chat upserts (browsers, badge,
// notifications); PATCH /api/chats/:id and /archive change them here, and "mark all read" in the low-priority inbox
// reads its low-priority chats. Flags a connector keeps itself stay its own (Beeper's low priority is Beeper's).
// Its per-browser live feed (openLive), if any, is not rewritten.

type Flags = Partial<Record<LocalFlag, true>>;

export const LOCAL_FLAGS: readonly LocalFlag[] = ['isPinned', 'isMuted', 'isArchived', 'isLowPriority'];
const MAX_CHATS = 20_000;
const file = () => dataPath('chatflags.json');
// As relay.ts validId (not imported: relay.ts imports the registry, which imports this file).
const validId = (id: string) => id.length > 0 && id.length <= 512 && !/[\u0000-\u001f\u007f\s]/.test(id);

let kept: Record<string, Flags> | undefined;

function load(): Record<string, Flags> {
  if (kept) return kept;
  kept = {};
  try {
    const raw = JSON.parse(readFileSync(file(), 'utf8')) as { chats?: unknown };
    const chats = raw.chats && typeof raw.chats === 'object' && !Array.isArray(raw.chats) ? (raw.chats as Record<string, unknown>) : {};
    for (const [id, v] of Object.entries(chats).slice(0, MAX_CHATS)) {
      if (!validId(id) || !v || typeof v !== 'object') continue;
      const f: Flags = {};
      for (const k of LOCAL_FLAGS) if ((v as Record<string, unknown>)[k] === true) f[k] = true;
      if (Object.keys(f).length) kept[id] = f;
    }
  } catch {
    // First run, or unreadable: no flags.
  }
  return kept;
}

function save(): void {
  try {
    const tmp = `${file()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ v: 1, chats: load() })}\n`, { mode: 0o600 });
    renameSync(tmp, file());
  } catch {
    log('localflags', 'state write failed');
  }
}

/** Tests: read the data file again at the next use. */
export function resetLocalFlags(): void {
  kept = undefined;
}

/** A chat's flags kept here (only `true` ones). */
export const localFlagsOf = (chatID: string): Flags => load()[chatID] ?? {};

/** Sets (or clears) one of a chat's flags, written at once. */
export function setLocalFlag(chatID: string, flag: LocalFlag, on: boolean): void {
  if (!validId(chatID)) return;
  const all = load();
  const f = { ...all[chatID] };
  if (on) f[flag] = true;
  else delete f[flag];
  if (Object.keys(f).length) all[chatID] = f;
  else delete all[chatID];
  if (Object.keys(all).length > MAX_CHATS) return log('localflags', 'too many chats: not kept');
  save();
}

/** A chat with the connector's local flags as kept here (each one false unless set). */
export function withFlags<C extends Chat>(c: C, local: readonly LocalFlag[]): C {
  if (!c || typeof c !== 'object' || typeof c.id !== 'string') return c;
  const f = localFlagsOf(c.id);
  const out: Chat = { ...c };
  for (const k of local) out[k] = f[k] === true;
  return out as C;
}

/** The inbox a search asks for, as a test on a chat's flags: undefined when that inbox does not depend on local flags. */
function inboxTest(inbox: ChatSearchQuery['inbox'], local: readonly LocalFlag[]): ((c: Chat) => boolean) | undefined {
  if (!inbox) return undefined;
  const uses = inbox === 'archive' ? ['isArchived'] : inbox === 'low-priority' ? ['isArchived', 'isLowPriority'] : ['isArchived', 'isLowPriority'];
  if (!uses.some((k) => local.includes(k as LocalFlag))) return undefined;
  if (inbox === 'archive') return (c) => !!c.isArchived;
  if (inbox === 'low-priority') return (c) => !c.isArchived && !!c.isLowPriority;
  return (c) => !c.isArchived && !c.isLowPriority;
}

const ms = (c: Chat) => Date.parse(c.lastActivity ?? '') || 0;
/** Pinned chats first, in the order they came (a stable sort): what a network that keeps pins gives, and mergePages. */
const pinnedFirst = (items: Chat[]): Chat[] => [...items.filter((c) => c.isPinned), ...items.filter((c) => !c.isPinned)];
type ReadAll = { total: number; read: string[]; failed: number; complete: boolean };

/**
 * The connector as the core uses it when it declares `localFlags`: its readers see the flags kept here, and its
 * flag changes land here. Unchanged without `localFlags`.
 */
export function localFlagged(m: ConnectorModule): ConnectorModule {
  const local = LOCAL_FLAGS.filter((k) => m.localFlags?.includes(k));
  if (!local.length) return m;
  const has = (k: LocalFlag) => local.includes(k);
  const over = <C extends Chat>(c: C): C => withFlags(c, local);
  const overPage = (p: Page<Chat>): Page<Chat> => ({ ...p, items: p.items.map(over) });
  const overFeed = (feed: SourceFeed): SourceFeed => ({
    event: (ev: SourceEvent) => feed.event(ev.type === 'chat.upserted' ? { ...ev, entries: ev.entries.map(over) } : ev),
    toBrowsers: (frame: BrowserFrame) =>
      feed.toBrowsers(frame.type === 'chat.upserted' && Array.isArray(frame.entries) ? { ...frame, entries: (frame.entries as Chat[]).map(over) } : frame),
  });
  let feed: SourceFeed | undefined;
  /** The chat as it is now, told to the browsers and the badge (a change made here has no upstream event). */
  const told = async (chatID: string): Promise<Chat> => {
    const c = over(await m.chat(chatID, 0));
    feed?.toBrowsers({ type: 'chat.upserted', chatID, entries: [c] });
    feed?.event({ type: 'chat.upserted', entries: [c] });
    return c;
  };
  const nativeFlags = m.capabilities.flags.filter((k) => !has(k));
  const flags: ChatFlag[] = [...nativeFlags, ...(['isPinned', 'isMuted', 'isLowPriority'] as const).filter((k) => has(k))];

  // "Mark all read" in the low-priority inbox, when it is kept here: its unread low-priority chats, each read the way
  // a plain read goes (quietly where the chat or its account reads discreetly).
  const lowPriorityChats = async () => (await m.unreadChats()).map(over).filter((c) => !c.isArchived && c.isLowPriority && (c.unreadCount ?? 0) > 0);
  const readEach = async (read: (c: Chat) => Promise<void>, onRead?: (chatID: string) => void): Promise<ReadAll> => {
    const list = await lowPriorityChats();
    const out: ReadAll = { total: list.length, read: [], failed: 0, complete: true };
    for (const c of list) {
      try {
        await read(c);
        out.read.push(c.id);
        onRead?.(c.id);
      } catch {
        out.failed++;
        out.complete = false;
      }
    }
    return out;
  };
  const receipts = m.receipts && has('isLowPriority')
    ? (({ readAllLowPriority: _a, readAllLowPriorityByChat: _b, ...r }) => ({
        ...r,
        readAllLowPriorityByChat: (onRead: (chatID: string) => void, quiet: (chatID: string, accountID: string | undefined) => boolean) =>
          readEach((c) => (quiet(c.id, c.accountID) ? m.receipts!.readQuietly(c.id) : m.markRead(c.id)), onRead),
      }))(m.receipts)
    : m.receipts;

  const wrapped: ConnectorModule = {
    ...m,
    capabilities: { ...m.capabilities, flags },
    ...(receipts ? { receipts } : {}),
    start(ctx) {
      feed = ctx.feed ? overFeed(ctx.feed) : undefined;
      return m.start?.({ ...ctx, ...(feed ? { feed } : {}) });
    },
    stop() {
      feed = undefined;
      return m.stop?.();
    },
    async listChats(q) {
      const p = overPage(await m.listChats(q));
      // An archived or low-priority chat, as kept here, is not in the chat list (its own inbox has it). A chat pinned
      // here comes first, as a network's own pins do (a single source's page is shown as it is: relay.ts listPage).
      const items = p.items.filter((c) => !(has('isArchived') && c.isArchived) && !(has('isLowPriority') && c.isLowPriority));
      return { ...p, items: has('isPinned') ? pinnedFirst(items) : items };
    },
    async searchChats(q) {
      const test = inboxTest(q.inbox, local);
      if (!test) return overPage(await m.searchChats(q));
      // An inbox the network does not know: every chat (or the text's matches), filtered by the flags kept here.
      const { inbox: _, ...rest } = q;
      const found = rest.query ? (await m.searchChats(rest)).items : await m.unreadChats();
      const items = found.map(over).filter(test).sort((a, b) => ms(b) - ms(a));
      return { items: has('isPinned') ? pinnedFirst(items) : items, hasMore: false, oldestCursor: null, newestCursor: null };
    },
    async searchMessages(q) {
      const r = await m.searchMessages(q);
      return r.chats ? { ...r, chats: Object.fromEntries(Object.entries(r.chats).map(([id, c]) => [id, over(c)])) } : r;
    },
    chat: async (chatID, max) => over(await m.chat(chatID, max)),
    unreadChats: async () => (await m.unreadChats()).map(over),
    ...(has('isArchived') || m.archive
      ? {
          async archive(chatID: string, archived: boolean) {
            if (!has('isArchived')) return m.archive!(chatID, archived);
            await m.chat(chatID, 0);
            setLocalFlag(chatID, 'isArchived', archived);
            await told(chatID);
          },
        }
      : {}),
    ...(flags.length
      ? {
          async update(chatID: string, patch: Partial<Record<ChatFlag, boolean>>) {
            const mine = Object.entries(patch).filter(([k]) => has(k as LocalFlag)) as [ChatFlag, boolean][];
            const theirs = Object.fromEntries(Object.entries(patch).filter(([k]) => !has(k as LocalFlag)));
            if (Object.keys(theirs).length && !m.update) throw new ConnectorError(409, 'unsupported');
            // The chat must be one of its own (a ConnectorError 404 otherwise) before anything is kept.
            const upstream = Object.keys(theirs).length ? await m.update!(chatID, theirs) : { chat: await m.chat(chatID, 0), applied: {} };
            for (const [k, v] of mine) setLocalFlag(chatID, k, v);
            const chat = mine.length ? await told(chatID) : over(upstream.chat);
            return { chat, applied: { ...upstream.applied, ...Object.fromEntries(mine) } };
          },
        }
      : {}),
    ...(has('isLowPriority') && !receipts?.readAllLowPriorityByChat ? { readAllLowPriority: (onRead?: (chatID: string) => void) => readEach((c) => m.markRead(c.id), onRead) } : {}),
  };
  return wrapped;
}

/** What a connector declares (for the registry's check): only known flags. */
export const validLocalFlags = (m: Pick<ConnectorShape, 'localFlags'>): boolean => !m.localFlags || m.localFlags.every((k) => LOCAL_FLAGS.includes(k));
