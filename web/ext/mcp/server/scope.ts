import { MAX_NAME, MAX_PROFILE_CHATS, PERMISSIONS, slugOK, type Permission, type Profile, type ProfileDraft } from '../shapes.js';

export { visible, type ChatMeta } from '../shapes.js';

// A profile's view, checked and applied. Pure (tested without the core): the server's every tool call goes through
// visible() with what the core says of the chat and its account; a chat out of view answers as an unknown one.

const ID_RE = /^[\x21-\x7e]{1,255}$/;
const strings = (v: unknown, max: number, ok: (s: string) => boolean): string[] | undefined | null => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string' || !ok(x))) return null;
  return [...new Set(v as string[])];
};

export const cleanName = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, MAX_NAME);
  return s || null;
};

/** The keys a profile has (a request body with any other is refused; the file loader drops the others). */
export const PROFILE_KEYS: readonly string[] = ['name', 'slug', 'all', 'connectors', 'networks', 'types', 'chats', 'exclude', 'archived', 'sinceDays', 'permissions'];

/**
 * A profile from a request or the file (id given by the caller), or null when anything is off (an unknown key too:
 * the file loader drops those first, so a file written by a later version still loads). The slug, when given,
 * is checked for its form only (whether another profile has it is the store's to say); absent, the store makes one.
 */
export function parseProfile(v: unknown, id: string): (ProfileDraft & { id: string }) | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const b = v as Record<string, unknown>;
  if (Object.keys(b).some((k) => !PROFILE_KEYS.includes(k))) return null;
  const name = cleanName(b.name);
  if (!name) return null;
  if (b.slug !== undefined && !slugOK(b.slug)) return null;
  if (b.all !== undefined && typeof b.all !== 'boolean') return null;
  if (b.archived !== undefined && typeof b.archived !== 'boolean') return null;
  const connectors = strings(b.connectors, 20, (s) => /^[a-z][a-z0-9-]{0,31}$/.test(s));
  const networks = strings(b.networks, 50, (s) => s.length > 0 && s.length <= 60);
  const types = strings(b.types, 2, (s) => s === 'single' || s === 'group');
  const chats = strings(b.chats, MAX_PROFILE_CHATS, (s) => ID_RE.test(s));
  const exclude = strings(b.exclude, MAX_PROFILE_CHATS, (s) => ID_RE.test(s));
  const permissions = strings(b.permissions, PERMISSIONS.length, (s) => (PERMISSIONS as readonly string[]).includes(s));
  if (connectors === null || networks === null || types === null || chats === null || exclude === null || permissions === null) return null;
  let sinceDays: number | undefined;
  if (b.sinceDays !== undefined && b.sinceDays !== null) {
    if (typeof b.sinceDays !== 'number' || !Number.isInteger(b.sinceDays) || b.sinceDays < 1 || b.sinceDays > 3650) return null;
    sinceDays = b.sinceDays;
  }
  return {
    id,
    name,
    ...(typeof b.slug === 'string' ? { slug: b.slug } : {}),
    ...(b.all === true ? { all: true } : {}),
    ...(connectors?.length ? { connectors } : {}),
    ...(networks?.length ? { networks } : {}),
    ...(types?.length ? { types: types as ('single' | 'group')[] } : {}),
    ...(chats?.length ? { chats } : {}),
    ...(exclude?.length ? { exclude } : {}),
    ...(b.archived === true ? { archived: true } : {}),
    ...(sinceDays ? { sinceDays } : {}),
    permissions: (permissions ?? []) as Permission[],
  };
}

export const can = (p: Profile, what: Permission): boolean => p.permissions.includes(what);

/** The earliest time a profile reads (sinceDays), as ISO; undefined: no limit. */
export function sinceOf(p: Profile, now = Date.now()): string | undefined {
  return p.sinceDays ? new Date(now - p.sinceDays * 86_400_000).toISOString() : undefined;
}
