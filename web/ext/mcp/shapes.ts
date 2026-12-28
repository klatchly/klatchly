// The shapes both halves share (server/routes.ts answers, client/api.ts reads). Pure types and limits, and the view
// rule itself (visible: the server decides with it, Settings previews a profile with it).

export type Permission = 'search' | 'draft' | 'send';
export const PERMISSIONS: readonly Permission[] = ['search', 'draft', 'send'];

/** What an agent sees and may do. A chat is in view when listed in `chats`, or when it passes every filter given
 * (`all`, or `connectors` / `networks` / `types`), and is not in `exclude`. */
export interface Profile {
  id: string;
  name: string;
  /** Its own MCP address: {origin}/api/public/mcp/<slug> (SLUG_RE, not RESERVED_SLUGS, unique). */
  slug: string;
  /** Every chat of every connector. */
  all?: boolean;
  /** Connector ids (beeper, zalo…). */
  connectors?: string[];
  /** Network names as the accounts give them (WhatsApp, Slack…). */
  networks?: string[];
  /** 'single' and/or 'group'. */
  types?: ('single' | 'group')[];
  /** Chats added by id, whatever the filters. */
  chats?: string[];
  /** Chats left out by id. */
  exclude?: string[];
  /** Archived chats are in view (default: no). */
  archived?: boolean;
  /** Only messages of the last N days are read (1 to 3650; absent: all). */
  sinceDays?: number;
  permissions: Permission[];
}

/** A profile as written (Settings, the consent page): no id yet, the slug maybe not (one is made from the name). */
export type ProfileDraft = Omit<Profile, 'id' | 'slug'> & { slug?: string };

export const MAX_PROFILES = 20;
export const MAX_PROFILE_CHATS = 500;
export const MAX_NAME = 40;

/** A profile's address name: a lower-case letter, then 1 to 30 letters, digits or dashes. */
export const SLUG_RE = /^[a-z][a-z0-9-]{1,30}$/;
/** Names that are not a profile's address: the generic endpoint and the API's own paths (and future versions). */
export const RESERVED_SLUGS: readonly string[] = ['v1', 'oauth', 'well-known', 'api', 'mcp', 'public', 'auth', 'authorize', 'token', 'register', 'revoke', 'admin', 'settings', 'static', 'assets', 'health', 'metadata'];
/** Whether `s` can name a profile's address (its form, not taken: the store checks that). */
export const slugOK = (s: unknown): s is string => typeof s === 'string' && SLUG_RE.test(s) && !RESERVED_SLUGS.includes(s) && !/^v\d+$/.test(s);

/**
 * An address name made from a profile's name (accents dropped, anything else a dash), unlike any of `taken`: a
 * number is added when needed ("avery", "avery-2"…).
 */
export function slugFrom(name: string, taken: readonly string[] = []): string {
  let base = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(base)) base = base ? `agent-${base}` : 'agent';
  base = base.slice(0, 31).replace(/-+$/, '');
  if (base.length < 2) base = `${base}-agent`.slice(0, 31);
  const free = (s: string) => slugOK(s) && !taken.includes(s);
  if (free(base)) return base;
  for (let i = 2; ; i++) {
    const tail = `-${i}`;
    const s = `${base.slice(0, 31 - tail.length).replace(/-+$/, '')}${tail}`;
    if (free(s)) return s;
  }
}

export interface TokenView {
  id: string;
  name: string;
  profileID: string;
  createdAt: string;
  lastUsedAt?: string;
}

/** An agent connected through OAuth (a client and its consent). */
export interface GrantView {
  id: string;
  /** The name given at consent. */
  name: string;
  /** The client's own name and where it returns (from its registration: untrusted). */
  clientName: string;
  redirectHost: string;
  profileID: string;
  /** Made at its profile's own address: its profile stays that one (it works there and at the generic endpoint). */
  bound?: true;
  createdAt: string;
  lastUsedAt?: string;
}

export interface ActivityItem {
  at: string;
  agent: string;
  tool: string;
  chatID?: string;
  ok: boolean;
}

export interface DraftView {
  id: string;
  agent: string;
  chatID: string;
  chatTitle: string;
  text: string;
  createdAt: string;
}

export interface McpState {
  profiles: Profile[];
  tokens: TokenView[];
  grants: GrantView[];
  activity: ActivityItem[];
  drafts: DraftView[];
  /** The MCP endpoint to give agents (the generic one: the profile is chosen at consent or by the token). */
  endpoint: string;
  /** What a profile's own address starts with ({origin}/api/public/mcp/): its slug follows. */
  addressBase: string;
  /** Apps that registered (OAuth) and hold no connection: forgotten after a day, or at once from Settings. */
  unusedClients: number;
}

/** A chat for the profile editor's picker: id, title, network, connector, type (a ChatMeta: the editor previews). */
export interface PickChat {
  id: string;
  title: string;
  network: string;
  source: string;
  type: string;
  isArchived?: boolean;
}

export interface ConsentInfo {
  clientName: string;
  redirectHost: string;
  /** Whether the redirect goes to this machine for sure (a loopback http address: a desktop or command-line client). */
  local: boolean;
  /** The redirect opens an app by its own scheme (redirectHost: scheme://host): whichever app claimed that scheme. */
  app?: true;
  /** The request is for a profile's own address (its `resource`): that address. */
  address?: string;
  /** …and that profile, fixed (the owner cannot pick another one here). */
  profile?: { id: string; name: string; slug: string };
  /** …or no profile has that address yet: the slug the owner may create one with, here. */
  newSlug?: string;
}

/** What a view decision reads of a chat: its id, connector (source), network, type and archived flag. */
export interface ChatMeta {
  id: string;
  source: string;
  network: string;
  type?: string;
  isArchived?: boolean;
}

/** Whether a profile has any filter (else only its listed chats are in view). */
const filtered = (p: ProfileDraft) => !!(p.all || p.connectors?.length || p.networks?.length || p.types?.length);

/** Whether the chat is in the profile's view: listed, or passing every filter given; never when excluded. */
export function visible(p: ProfileDraft, c: ChatMeta): boolean {
  if (p.exclude?.includes(c.id)) return false;
  if (p.chats?.includes(c.id)) return true;
  if (!filtered(p)) return false;
  if (c.isArchived && !p.archived) return false;
  if (p.connectors?.length && !p.connectors.includes(c.source)) return false;
  if (p.networks?.length && !p.networks.some((n) => n.toLowerCase() === c.network.toLowerCase())) return false;
  if (p.types?.length && !p.types.includes(c.type === 'group' ? 'group' : 'single')) return false;
  return true;
}
