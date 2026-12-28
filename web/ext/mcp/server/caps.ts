import type { ChatActor, ChatReader, ChatSender, ChatSources, Payload } from '#core/sdk.js';
import type { PickChat } from '../shapes.js';
import type { ChatMeta } from './scope.js';
import type { Formatting } from './format.js';

// The core's capabilities, handed over at start by the two modules (the space: chat list, sends, push; the
// augmentation: reading messages, searching, chat details) and taken back at stop; and the chat catalogue the scope
// decisions read (every chat's connector, network, type, title), from the chat list, kept a minute (dropped when a
// profile or a connection's profile changes). A connector turned off may still show in list_chats for up to that
// minute (no event tells the package); reading or sending there is refused by the core, which asks only connectors
// that are on.

export interface Caps {
  sources?: ChatSources;
  sender?: ChatSender;
  push?: (p: Payload) => Promise<unknown>;
  reader?: ChatReader;
  actor?: ChatActor;
}
export const caps: Caps = {};

export interface CatalogChat extends ChatMeta {
  title: string;
  accountID: string;
  lastActivity?: string;
  unreadCount?: number;
  isReadOnly?: boolean;
  /** What the account's network displays (its capabilities), when the account says. */
  accountFormatting?: Formatting;
}

const TTL_MS = 60_000;
let cached: { at: number; chats: Map<string, CatalogChat> } | null = null;
let loading: Promise<Map<string, CatalogChat>> | null = null;

/** Every chat of every connector that is on, by id (a minute old at most). */
export async function catalog(now = Date.now()): Promise<Map<string, CatalogChat>> {
  if (cached && now - cached.at < TTL_MS) return cached.chats;
  if (loading) return loading;
  const sources = caps.sources;
  if (!sources) throw new Error('package off');
  loading = (async () => {
    const [{ accounts }, { chats, sources: asked }] = await Promise.all([sources.accounts(), sources.chats()]);
    const byAccount = new Map(accounts.map((a) => [a.accountID, a]));
    // Only the connectors that are on are asked; a chat whose account no connector that answered owns (its
    // connector just went off, or failed) is left out rather than shown with no connector to judge it by.
    const on = new Set(asked.filter((x) => x.ok).map((x) => x.id));
    const out = new Map<string, CatalogChat>();
    for (const c of chats) {
      const a = byAccount.get(c.accountID);
      if (!a || !on.has(a.source)) continue;
      const f = (a.capabilities as { formatting?: unknown } | undefined)?.formatting;
      out.set(c.id, {
        id: c.id,
        accountID: c.accountID,
        source: a.source,
        network: a.network ?? c.accountID,
        title: c.title ?? '',
        ...(c.type ? { type: c.type } : {}),
        ...(c.isArchived ? { isArchived: true } : {}),
        ...(c.lastActivity ? { lastActivity: c.lastActivity } : {}),
        ...(c.unreadCount ? { unreadCount: c.unreadCount } : {}),
        ...(c.isReadOnly ? { isReadOnly: true } : {}),
        ...(f && typeof f === 'object' && !Array.isArray(f) ? { accountFormatting: f as Record<string, number> } : {}),
      });
    }
    cached = { at: Date.now(), chats: out };
    return out;
  })();
  try {
    return await loading;
  } finally {
    loading = null;
  }
}

// Chats a title search found that the chat list does not hold (a connector's contacts with no conversation yet,
// e.g. Zalo's directory): kept 30 minutes so that the agent can open and write to the one it found. Judged by the
// same profile rules as the catalogue's (a profile that lists its chats never sees them).
const FOUND_TTL_MS = 30 * 60_000;
const FOUND_MAX = 500;
const found = new Map<string, { at: number; chat: CatalogChat }>();

/** A chat of the catalogue, or one a search found lately. */
export async function chatByID(chatID: string, now = Date.now()): Promise<CatalogChat | undefined> {
  const c = (await catalog(now)).get(chatID);
  if (c) return c;
  const f = found.get(chatID);
  if (f && now - f.at < FOUND_TTL_MS) return f.chat;
  if (f) found.delete(chatID);
  return undefined;
}

/**
 * The connectors' own chat searches for `query` (ChatSources.searchChats, API 2.11), the chats not in the catalogue
 * only, each with its account's connector and network. Nothing when the search fails.
 */
export async function searchCatalog(query: string, limit: number, now = Date.now()): Promise<CatalogChat[]> {
  const sources = caps.sources;
  if (!sources || !query) return [];
  try {
    const cat = await catalog(now);
    const [{ accounts }, { chats, sources: asked }] = await Promise.all([sources.accounts(), sources.searchChats(query, limit)]);
    const byAccount = new Map(accounts.map((a) => [a.accountID, a]));
    const on = new Set(asked.filter((x) => x.ok).map((x) => x.id));
    const out: CatalogChat[] = [];
    for (const c of chats) {
      const a = byAccount.get(c.accountID);
      if (cat.has(c.id) || !a || !on.has(a.source)) continue;
      const f = (a.capabilities as { formatting?: unknown } | undefined)?.formatting;
      const chat: CatalogChat = {
        id: c.id,
        accountID: c.accountID,
        source: a.source,
        network: a.network ?? c.accountID,
        title: c.title ?? '',
        ...(c.type ? { type: c.type } : {}),
        ...(c.isReadOnly ? { isReadOnly: true } : {}),
        ...(f && typeof f === 'object' && !Array.isArray(f) ? { accountFormatting: f as Record<string, number> } : {}),
      };
      out.push(chat);
      if (found.size >= FOUND_MAX && !found.has(c.id)) found.delete(found.keys().next().value!);
      found.set(c.id, { at: now, chat });
    }
    return out;
  } catch {
    return [];
  }
}

/** Forgets the catalogue: read afresh on the next call (a profile changed, the package restarted). */
export function resetCatalog(): void {
  cached = null;
  loading = null;
  found.clear();
}

/** The picker's list (Settings): every chat, most recent first. */
export async function pickList(): Promise<PickChat[]> {
  const all = [...(await catalog()).values()];
  all.sort((a, b) => (Date.parse(b.lastActivity ?? '') || 0) - (Date.parse(a.lastActivity ?? '') || 0));
  return all.map((c) => ({ id: c.id, title: c.title, network: c.network, source: c.source, type: c.type ?? 'single', ...(c.isArchived ? { isArchived: true } : {}) }));
}
