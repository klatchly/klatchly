import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { log, readPrivateJson, writePrivateJson } from '#core/sdk.js';
import { MAX_PROFILES, slugFrom, slugOK, type GrantView, type Profile, type ProfileDraft, type TokenView } from '../shapes.js';
import { parseProfile, PROFILE_KEYS } from './scope.js';

// The package's state in the data volume, mcp.json (0600): the profiles, the tokens made in Settings, the OAuth
// clients that registered and the connections (grants) the owner consented to. Secrets are never kept: a token or a
// refresh token is stored as its SHA-256 only, shown once. Access tokens (1 h) live in memory only: after a restart a
// client refreshes. Read once, written whole (the sdk's private files: 0600, replaced atomically).

const FILE = 'mcp.json';
export const MAX_TOKENS = 20;
export const MAX_CLIENTS = 50;
export const MAX_GRANTS = 50;
/**
 * A client with no connection is forgotten this long after it registered or last got a code (registration is open
 * to anyone: an unused client must not hold a slot for long).
 */
export const CLIENT_TTL_MS = 86_400_000;
export const ACCESS_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TTL_MS = 30 * 86_400_000;
const TOUCH_MS = 60_000;

export interface StoredToken {
  id: string;
  name: string;
  profileID: string;
  hash: string;
  createdAt: number;
  lastUsedAt?: number;
}
export interface StoredClient {
  id: string;
  name: string;
  redirectURIs: string[];
  createdAt: number;
  /** When the owner last consented through it (a code issued): a client in the middle of connecting is kept. */
  lastCodeAt?: number;
}
export interface StoredGrant {
  id: string;
  name: string;
  clientID: string;
  profileID: string;
  /**
   * Consented at its profile's own address (the authorization request's `resource`): its profile stays that one, so
   * the client's address keeps answering it (Settings cannot move it to another profile).
   */
  bound?: true;
  /** The refresh token's hash and when it ends (rotated at each use). */
  refreshHash: string;
  refreshExpiresAt: number;
  /**
   * The refresh token it replaced (its hash) and until when a second use of it is a retry (a client that refreshed
   * twice at once) rather than a replay. Kept until the next rotation, so a replay after the grace is still caught.
   */
  prevRefreshHash?: string;
  prevRefreshUntil?: number;
  createdAt: number;
  lastUsedAt?: number;
}
interface State {
  profiles: Profile[];
  tokens: StoredToken[];
  clients: StoredClient[];
  grants: StoredGrant[];
}

let state: State | null = null;

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
export const secret = (prefix: string): string => prefix + randomBytes(32).toString('base64url');
export const newID = (prefix: string): string => `${prefix}-${randomBytes(4).toString('hex')}`;

const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
const str = (v: unknown, re?: RegExp) => typeof v === 'string' && (!re || re.test(v));
const HASH = /^[a-f0-9]{64}$/;

function load(): State {
  if (state) return state;
  try {
    const read = readPrivateJson(FILE);
    if (read === undefined) return (state = { profiles: [], tokens: [], clients: [], grants: [] });
    const v = (read ?? {}) as Partial<Record<keyof State, unknown>>;
    const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
    const drafts = arr(v.profiles).flatMap((p) => {
      // A slug that is no longer valid (a word reserved since) is made afresh, never the profile lost. A key this
      // version does not know (written by a later one) is dropped, never the profile with it.
      const { id, slug, ...rest } = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>;
      const known = Object.fromEntries(Object.entries(rest).filter(([k]) => PROFILE_KEYS.includes(k)));
      const parsed = typeof id === 'string' && /^p-[a-f0-9]{8}$/.test(id) ? parseProfile(known, id) : null;
      return parsed ? [slugOK(slug) ? { ...parsed, slug } : parsed] : [];
    });
    const profiles = withSlugs(drafts.slice(0, MAX_PROFILES));
    const tokens = arr(v.tokens).filter((t): t is StoredToken => {
      const x = t as StoredToken;
      return !!x && str(x.id, /^t-[a-f0-9]{8}$/) && str(x.name) && str(x.profileID) && str(x.hash, HASH) && num(x.createdAt);
    });
    const clients = arr(v.clients).filter((c): c is StoredClient => {
      const x = c as StoredClient;
      return !!x && str(x.id, /^c-[A-Za-z0-9_-]{16,64}$/) && str(x.name) && Array.isArray(x.redirectURIs) && x.redirectURIs.every((u) => typeof u === 'string') && num(x.createdAt);
    }).map((c) => {
      if (c.lastCodeAt === undefined || num(c.lastCodeAt)) return c;
      const { lastCodeAt: _l, ...rest } = c;
      return rest;
    });
    const grants = arr(v.grants).filter((g): g is StoredGrant => {
      const x = g as StoredGrant;
      return !!x && str(x.id, /^g-[a-f0-9]{8}$/) && str(x.name) && str(x.clientID) && str(x.profileID) && str(x.refreshHash, HASH) && num(x.refreshExpiresAt) && num(x.createdAt);
    }).map((g) => {
      const { bound, ...kept } = g;
      const out: StoredGrant = bound === true ? { ...kept, bound: true } : kept;
      if (str(out.prevRefreshHash, HASH) && num(out.prevRefreshUntil)) return out;
      const { prevRefreshHash: _h, prevRefreshUntil: _u, ...rest } = out;
      return rest;
    });
    state = { profiles, tokens, clients, grants };
  } catch {
    log('mcp', 'state unreadable', { file: FILE });
    state = { profiles: [], tokens: [], clients: [], grants: [] };
  }
  return state;
}

/**
 * Every profile with an address name: its own when it has a valid one no profile before it took, else one made from
 * its name (profiles saved before addresses existed). Written with the next save.
 */
function withSlugs(list: (ProfileDraft & { id: string })[]): Profile[] {
  const taken: string[] = [];
  const kept = list.map((p) => {
    if (p.slug && !taken.includes(p.slug)) {
      taken.push(p.slug);
      return p.slug;
    }
    return undefined;
  });
  return list.map((p, i) => {
    let slug = kept[i];
    if (!slug) {
      slug = slugFrom(p.name, [...taken, ...kept.filter((x): x is string => !!x)]);
      taken.push(slug);
    }
    return { ...p, slug };
  });
}

function save(next: State): void {
  writePrivateJson(FILE, next);
  state = next;
}

/** Forgets what was read and every access token (the package went off, a test changed the file). */
export function resetStore(): void {
  state = null;
  access.clear();
}

/** Changes the state with `f` (on a copy) and saves it; returns what `f` returned. */
export function update<T>(f: (s: State) => T): T {
  const s = load();
  const copy: State = { profiles: [...s.profiles], tokens: [...s.tokens], clients: [...s.clients], grants: [...s.grants] };
  const out = f(copy);
  save(copy);
  return out;
}

export const profiles = (): Profile[] => load().profiles;
export const profile = (id: string): Profile | undefined => load().profiles.find((p) => p.id === id);
/** The profile whose address this is, or undefined (an address nobody made yet). */
export const profileBySlug = (slug: string): Profile | undefined => load().profiles.find((p) => p.slug === slug);
export const client = (id: string): StoredClient | undefined => load().clients.find((c) => c.id === id);
export const grant = (id: string): StoredGrant | undefined => load().grants.find((g) => g.id === id);

const iso = (t: number) => new Date(t).toISOString();
export const tokenViews = (): TokenView[] =>
  load().tokens.map((t) => ({ id: t.id, name: t.name, profileID: t.profileID, createdAt: iso(t.createdAt), ...(t.lastUsedAt ? { lastUsedAt: iso(t.lastUsedAt) } : {}) }));
export const grantViews = (): GrantView[] =>
  load().grants.map((g) => {
    const c = client(g.clientID);
    let host = '';
    try {
      host = c?.redirectURIs[0] ? new URL(c.redirectURIs[0]).host || new URL(c.redirectURIs[0]).protocol : '';
    } catch {
      host = '';
    }
    return { id: g.id, name: g.name, clientName: c?.name ?? '?', redirectHost: host, profileID: g.profileID, ...(g.bound ? { bound: true as const } : {}), createdAt: iso(g.createdAt), ...(g.lastUsedAt ? { lastUsedAt: iso(g.lastUsedAt) } : {}) };
  });

/** When a client was last of use: registered, or a code issued through it. */
const clientActiveAt = (c: StoredClient): number => Math.max(c.createdAt, c.lastCodeAt ?? 0);

/** Clients with no connection, unused for a day: dropped from `s` (in place). */
function dropStaleClients(s: State, now: number): void {
  const used = new Set(s.grants.map((g) => g.clientID));
  s.clients = s.clients.filter((c) => used.has(c.id) || now - clientActiveAt(c) < CLIENT_TTL_MS);
}

/** Clients with no connection unused for a day: forgotten (registration is open to anyone). */
export function pruneClients(now = Date.now()): void {
  const s = load();
  const used = new Set(s.grants.map((g) => g.clientID));
  if (s.clients.every((c) => used.has(c.id) || now - clientActiveAt(c) < CLIENT_TTL_MS)) return;
  update((x) => dropStaleClients(x, now));
}

/**
 * Stores a new client. Stale clients go first; when the table is still full, the client with no connection unused
 * the longest makes room (a flood of registrations only ever replaces other unused registrations). False only when
 * every slot holds a client with a connection.
 */
export function addClient(c: StoredClient, now = Date.now()): boolean {
  return update((s) => {
    dropStaleClients(s, now);
    if (s.clients.length >= MAX_CLIENTS) {
      const used = new Set(s.grants.map((g) => g.clientID));
      let oldest: StoredClient | undefined;
      for (const x of s.clients) if (!used.has(x.id) && (!oldest || clientActiveAt(x) < clientActiveAt(oldest))) oldest = x;
      if (!oldest) return false;
      const drop = oldest.id;
      s.clients = s.clients.filter((x) => x.id !== drop);
    }
    s.clients.push(c);
    return true;
  });
}

/** A code was issued through this client: it is in use (kept a day more even before its connection exists). */
export function touchClient(id: string, now = Date.now()): void {
  update((s) => {
    s.clients = s.clients.map((c) => (c.id === id ? { ...c, lastCodeAt: now } : c));
  });
}

/** How many registered clients hold no connection (Settings offers to forget them). */
export function unusedClientCount(): number {
  const s = load();
  const used = new Set(s.grants.map((g) => g.clientID));
  return s.clients.filter((c) => !used.has(c.id)).length;
}

/** Settings: forgets every client with no connection; how many went. */
export function forgetUnusedClients(): number {
  return update((s) => {
    const used = new Set(s.grants.map((g) => g.clientID));
    const n = s.clients.length;
    s.clients = s.clients.filter((c) => used.has(c.id));
    return n - s.clients.length;
  });
}

// ── Who is asking: a Settings token, or an OAuth access token ──

/** An agent the server answers: its name (logs, activity), its profile, and what made it (token or grant). */
export interface Agent {
  name: string;
  profile: Profile;
  kind: 'token' | 'grant';
  id: string;
}

/** Access tokens in memory: hash → grant and end. */
const access = new Map<string, { grantID: string; expiresAt: number }>();

export function issueAccess(grantID: string, now = Date.now()): string {
  const token = secret('kmat_');
  access.set(sha256(token), { grantID, expiresAt: now + ACCESS_TTL_MS });
  // Ended ones go when a new one is made.
  for (const [h, a] of access) if (a.expiresAt <= now) access.delete(h);
  return token;
}

/** Forgets the access tokens of a connection (revoked, its refresh used). */
export function dropAccess(grantID: string): void {
  for (const [h, a] of access) if (a.grantID === grantID) access.delete(h);
}

/** Forgets one access token (RFC 7009 revocation). */
export function dropAccessToken(token: string): void {
  access.delete(sha256(token));
}

const eq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

/** The agent behind an Authorization header, or null (unknown, ended, revoked, profile gone). */
export function agentOf(header: string | undefined, now = Date.now()): Agent | null {
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(header ?? '');
  if (!m) return null;
  const token = m[1]!;
  const h = sha256(token);
  const s = load();
  if (token.startsWith('kmcp_')) {
    // Every stored hash compared, in constant time each.
    let found: StoredToken | undefined;
    for (const t of s.tokens) if (eq(t.hash, h)) found = t;
    const p = found && profile(found.profileID);
    if (!found || !p) return null;
    if (!found.lastUsedAt || now - found.lastUsedAt > TOUCH_MS) {
      const id = found.id;
      try {
        update((x) => {
          x.tokens = x.tokens.map((t) => (t.id === id ? { ...t, lastUsedAt: now } : t));
        });
      } catch {
        log('mcp', 'state not saved');
      }
    }
    return { name: found.name, profile: p, kind: 'token', id: found.id };
  }
  if (token.startsWith('kmat_')) {
    const a = access.get(h);
    if (!a || a.expiresAt <= now) return null;
    const g = grant(a.grantID);
    const p = g && profile(g.profileID);
    if (!g || !p) return null;
    if (!g.lastUsedAt || now - g.lastUsedAt > TOUCH_MS) {
      try {
        update((x) => {
          x.grants = x.grants.map((y) => (y.id === g.id ? { ...y, lastUsedAt: now } : y));
        });
      } catch {
        log('mcp', 'state not saved');
      }
    }
    return { name: g.name, profile: p, kind: 'grant', id: g.id };
  }
  return null;
}

/** The connection a refresh token opens (its hash compared with each), or undefined. */
export function grantByRefresh(token: string, now = Date.now()): StoredGrant | undefined {
  if (!/^kmrt_[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  const h = sha256(token);
  let found: StoredGrant | undefined;
  for (const g of load().grants) if (eq(g.refreshHash, h)) found = g;
  return found && found.refreshExpiresAt > now ? found : undefined;
}

/** The connection whose previous refresh token this is (already rotated away), or undefined. */
export function grantByPreviousRefresh(token: string): StoredGrant | undefined {
  if (!/^kmrt_[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  const h = sha256(token);
  let found: StoredGrant | undefined;
  for (const g of load().grants) if (g.prevRefreshHash && eq(g.prevRefreshHash, h)) found = g;
  return found;
}

// ── Settings: profiles and tokens ──

/**
 * A new profile (or the one `id` names, replaced). Its slug: the one given (refused when another profile has it), or
 * on a change the one it had, or one made from its name. Null: too many, or the one to replace is gone.
 */
export function saveProfile(p: ProfileDraft, id?: string): Profile | null | 'slug_taken' {
  const s0 = load();
  if (p.slug && s0.profiles.some((x) => x.slug === p.slug && x.id !== id)) return 'slug_taken';
  if (id && !s0.profiles.some((x) => x.id === id)) return null;
  if (!id && s0.profiles.length >= MAX_PROFILES) return null;
  return update((s) => {
    const others = s.profiles.filter((x) => x.id !== id).map((x) => x.slug);
    if (id) {
      const at = s.profiles.findIndex((x) => x.id === id);
      const next: Profile = { ...p, id, slug: p.slug ?? s.profiles[at]!.slug };
      s.profiles[at] = next;
      return next;
    }
    const next: Profile = { ...p, id: newID('p'), slug: p.slug ?? slugFrom(p.name, others) };
    s.profiles.push(next);
    return next;
  });
}

/** Deletes a profile no token and no connection uses: 'gone', 'in_use' or 'ok'. */
export function deleteProfile(id: string): 'ok' | 'gone' | 'in_use' {
  const s = load();
  if (!s.profiles.some((p) => p.id === id)) return 'gone';
  if (s.tokens.some((t) => t.profileID === id) || s.grants.some((g) => g.profileID === id)) return 'in_use';
  update((x) => {
    x.profiles = x.profiles.filter((p) => p.id !== id);
  });
  return 'ok';
}

/** A token for an agent with this profile, shown once (its hash kept). Null: too many, or no such profile. */
export function createToken(name: string, profileID: string, now = Date.now()): { token: string; item: TokenView } | null {
  if (!profile(profileID)) return null;
  const token = secret('kmcp_');
  const id = newID('t');
  const ok = update((s) => {
    if (s.tokens.length >= MAX_TOKENS) return false;
    s.tokens.push({ id, name, profileID, hash: sha256(token), createdAt: now });
    return true;
  });
  return ok ? { token, item: { id, name, profileID, createdAt: iso(now) } } : null;
}

export function revokeToken(id: string): boolean {
  return update((s) => {
    const n = s.tokens.length;
    s.tokens = s.tokens.filter((t) => t.id !== id);
    return s.tokens.length !== n;
  });
}

/**
 * Changes a connection's profile (and its name): what the agent sees from its next call on. 'bound': it was made at
 * its profile's own address and keeps that profile (its client knows that address only); its name may still change.
 */
export function updateGrant(id: string, profileID: string, name?: string): boolean | 'bound' {
  if (!profile(profileID)) return false;
  const g = grant(id);
  if (g?.bound && g.profileID !== profileID) return 'bound';
  return update((s) => {
    const at = s.grants.findIndex((x) => x.id === id);
    if (at < 0) return false;
    s.grants[at] = { ...s.grants[at]!, profileID, ...(name ? { name } : {}) };
    return true;
  });
}
