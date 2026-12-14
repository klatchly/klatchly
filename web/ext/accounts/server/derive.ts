import type { SourceAccount as ReadAccount } from '#core/sdk.js';
import type {
  AccountStats,
  AccountStatus,
  AccountView,
  AttachmentKind,
  BridgeProvider,
  Capability,
  CapabilityKey,
  Health,
  RecentChat,
  SourceAccount,
  StatsResult,
} from '../shapes.js';

// What the dashboard derives from what the sources list, without any I/O: cleaned accounts, their health and
// since when (and those no longer listed: missing), per-account figures from the chat list, capabilities in plain
// terms. The core's chatSources
// already keeps only declared fields of the right types; display strings are cleaned here, capabilities read
// field by field.

const PROVIDERS = new Set<BridgeProvider>(['cloud', 'self-hosted', 'local', 'platform-sdk']);
// Desktop API account ids (matrix, slackgo.TEAM-USER, local-whatsapp_ba_…) and other sources' plain ones.
const ACCOUNT_ID = /^[A-Za-z0-9._:@=+-]{1,200}$/;
// Bridge ids (Desktop API bridgeID).
const BRIDGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
/** A display string: trimmed, control characters out, bounded. */
function text(v: unknown, max = 200): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.replace(/\p{Cc}/gu, ' ').trim();
  return t ? t.slice(0, max) : undefined;
}

/** An account as the core's chatSources gives it (its declared fields, checked), cleaned for display; null for an id it would not show. */
export function cleanAccount(raw: ReadAccount): SourceAccount | null {
  if (!ACCOUNT_ID.test(raw.accountID)) return null;
  const type = text(raw.bridge?.type, 60);
  const provider = PROVIDERS.has(raw.bridge?.provider as BridgeProvider) ? (raw.bridge!.provider as BridgeProvider) : undefined;
  const bridgeID = raw.bridge?.id && BRIDGE_ID.test(raw.bridge.id) ? raw.bridge.id : undefined;
  const user: SourceAccount['user'] = {};
  for (const k of ['fullName', 'username', 'phoneNumber', 'email'] as const) {
    const v = text(raw.user[k], 120);
    if (v) user[k] = v;
  }
  const statusText = text(raw.statusText, 300);
  return {
    accountID: raw.accountID,
    source: raw.source,
    network: text(raw.network, 60) ?? type ?? raw.accountID,
    ...(type ? { bridge: { type, ...(provider ? { provider } : {}), ...(bridgeID ? { id: bridgeID } : {}) } } : {}),
    user,
    status: raw.status ?? 'unknown',
    ...(statusText ? { statusText } : {}),
    ...(raw.capabilities ? { capabilities: raw.capabilities } : {}),
  };
}

/**
 * Past this, an account still connecting is stuck: in trouble. Backfilling may take long and stays busy; a status
 * the source does not give ('unknown') is never trouble.
 */
export const STUCK_MS = 15 * 60_000;

export function healthOf(status: AccountStatus, sinceMs: number, now: number): Health {
  switch (status) {
    case 'connected':
      return 'ok';
    case 'backfilling':
    case 'unknown':
      return 'busy';
    case 'connecting':
      return now - sinceMs > STUCK_MS ? 'trouble' : 'busy';
    case 'disabled':
      return 'off';
    default:
      return 'trouble';
  }
}

/**
 * Per account: the last status seen, since when, when it was last listed, and its source; what shows it once it is
 * no longer listed (its network's name, its bridge: no identity); whether it was ever seen connected (`ok`);
 * `away`: since when its source answers without it (not missing yet: MISSING_AFTER_MS); and `missing`: its source has
 * answered without it for that long (or says it lost it).
 */
export interface SinceEntry {
  status: AccountStatus;
  since: number;
  seen: number;
  source?: string;
  net?: string;
  bridge?: { type?: string; provider?: BridgeProvider; id?: string };
  ok?: true;
  away?: number;
  missing?: true;
}
export type SinceMap = Record<string, SinceEntry>;

/**
 * An entry no source listed for this long is forgotten, even when its source never answers again; so is a missing
 * account (unless the user forgets it first: forgetMissing).
 */
export const FORGET_MS = 30 * 24 * 3600_000;

/**
 * An account seen connected that its source no longer lists is missing once it has not been listed for this long:
 * a source that restarts or syncs may list part of its accounts for a few minutes (the zero-listed guard alone does
 * not cover a partial list). A source that says it lost the account (addLost) makes it missing at once.
 */
export const MISSING_AFTER_MS = 10 * 60_000;

const STATUSES = new Set<AccountStatus>(['connected', 'connecting', 'backfilling', 'connection_required', 'reconnect_required', 'attention_required', 'disconnected', 'disabled', 'unknown']);

/** A map read back from the data volume: entries of the right shape only (anything else is dropped). */
export function parseSince(raw: unknown): SinceMap {
  const out: SinceMap = {};
  const map = isObj(raw) && isObj(raw.since) ? raw.since : {};
  for (const [id, e] of Object.entries(map)) {
    if (!ACCOUNT_ID.test(id) || !isObj(e) || !STATUSES.has(e.status as AccountStatus)) continue;
    if (!Number.isFinite(e.since) || (e.seen !== undefined && !Number.isFinite(e.seen))) continue;
    const since = e.since as number;
    const net = text(e.net, 60);
    const b = isObj(e.bridge) ? e.bridge : undefined;
    const bridge = b ? bridgeOf(text(b.type, 60), b.provider, b.id) : undefined;
    out[id] = {
      status: e.status as AccountStatus,
      since,
      seen: (e.seen as number | undefined) ?? since,
      ...(typeof e.source === 'string' && e.source.length <= 64 ? { source: e.source } : {}),
      ...(net ? { net } : {}),
      ...(bridge ? { bridge } : {}),
      ...(e.ok === true ? { ok: true as const } : {}),
      ...(Number.isFinite(e.away) && e.missing !== true ? { away: e.away as number } : {}),
      ...(e.missing === true ? { missing: true as const } : {}),
    };
  }
  return out;
}

function bridgeOf(type: string | undefined, provider: unknown, id: unknown): SinceEntry['bridge'] | undefined {
  const p = PROVIDERS.has(provider as BridgeProvider) ? (provider as BridgeProvider) : undefined;
  const i = typeof id === 'string' && BRIDGE_ID.test(id) ? id : undefined;
  return type || p || i ? { ...(type ? { type } : {}), ...(p ? { provider: p } : {}), ...(i ? { id: i } : {}) } : undefined;
}

/** What an entry keeps of a listed account, besides its status and times. */
function shownOf(a: SourceAccount): Pick<SinceEntry, 'net' | 'bridge'> {
  const bridge = a.bridge ? bridgeOf(a.bridge.type, a.bridge.provider, a.bridge.id) : undefined;
  return { net: a.network.slice(0, 60), ...(bridge ? { bridge } : {}) };
}

const sameBridge = (x: SinceEntry['bridge'], y: SinceEntry['bridge']) => !!x && !!y && (x.id || y.id ? x.id === y.id : !!x.type && x.type === y.type);

/**
 * The statuses seen now against the previous map: an unchanged status keeps its time, a new one starts now.
 * Accounts gone from the list:
 * - of a source that did not answer (`down`): kept as they were (a source down for a minute does not restart their
 *   "since"), until they were not listed for FORGET_MS;
 * - seen connected once, of a source that answered (`answered`; absent: any source not down): away, then missing
 *   once not listed for MISSING_AFTER_MS (a partial list while a source restarts or syncs makes nothing missing),
 *   kept until FORGET_MS after they were last listed, unless a new account of the same source and bridge took their
 *   place (a network signed in again), or their source listed none of its several accounts this time (a source that
 *   has just restarted, or is syncing: not even away);
 * - others: dropped.
 * `changed`: something to save. `gone`: the accounts seen connected dropped for good (FORGET_MS ran out, or a new
 * account took their place), which a source that still says it lost them must not bring back (addLost).
 */
export function trackSince(prev: SinceMap, accounts: readonly SourceAccount[], down: ReadonlySet<string>, now: number, answered?: ReadonlySet<string>): { next: SinceMap; changed: boolean; gone: string[] } {
  const next: SinceMap = {};
  const gone: string[] = [];
  let changed = false;
  for (const a of accounts) {
    const p = prev[a.accountID];
    const shown = shownOf(a);
    const ok = a.status === 'connected' || p?.ok ? { ok: true as const } : {};
    if (p && p.status === a.status && (p.source ?? a.source) === a.source) {
      const { missing: _, away: __, ...kept } = p;
      next[a.accountID] = { ...kept, ...shown, ...ok, seen: now };
      if (p.missing || p.away !== undefined || p.net !== shown.net || JSON.stringify(p.bridge) !== JSON.stringify(shown.bridge) || (!p.ok && ok.ok)) changed = true;
    } else {
      next[a.accountID] = { status: a.status, since: now, seen: now, source: a.source, ...shown, ...ok };
      changed = true;
    }
  }
  const listedBy = (src: string) => accounts.filter((a) => a.source === src).length;
  const heldBy = (src: string) => Object.values(prev).filter((p) => p.source === src && p.ok && !p.missing).length;
  const isAnswered = (src: string | undefined) => !!src && !down.has(src) && (answered ? answered.has(src) : true);
  for (const [id, p] of Object.entries(prev)) {
    if (id in next) continue;
    const kept = now - p.seen < FORGET_MS;
    if (p.source && down.has(p.source) && kept) {
      next[id] = p;
      continue;
    }
    if ((p.ok || p.missing) && kept && isAnswered(p.source)) {
      // Its source listed none of its several accounts: not believed, the entry stays as it was.
      if (!p.missing && listedBy(p.source!) === 0 && heldBy(p.source!) >= 2) {
        next[id] = p;
        continue;
      }
      const replaced = accounts.some((a) => a.source === p.source && !prev[a.accountID] && sameBridge(shownOf(a).bridge, p.bridge));
      if (!replaced) {
        if (p.missing) next[id] = p;
        else if (p.away === undefined) {
          next[id] = { ...p, away: now };
          changed = true;
        } else if (now - p.away >= MISSING_AFTER_MS) {
          const { away: _, ...rest } = p;
          next[id] = { ...rest, missing: true };
          changed = true;
        } else next[id] = p;
        continue;
      }
    }
    // A missing account whose source is off (not asked at all) waits, hidden, until FORGET_MS.
    if (p.missing && kept && p.source && !answered?.has(p.source) && !down.has(p.source) && answered) {
      next[id] = p;
      continue;
    }
    if ((p.ok || p.missing) && (!kept || isAnswered(p.source))) gone.push(id);
    changed = true;
  }
  // Seen times are saved now and then (with a status change), not on every read.
  return { next, changed, gone };
}

/**
 * The accounts a source says it lost (LoginTarget.lostAccountIDs: it remembers them, it no longer lists them), as
 * missing entries (one away already: missing at once), unless Klatchly already has them, the user forgot them, or
 * they are listed. One per target: its
 * latest (the last id), and none while Klatchly already holds an account of that target (a card, or one listed):
 * older ids are accounts the target replaced, not more accounts lost. Since when: when Klatchly first heard of it
 * (the source does not say). Whether anything was added.
 */
export function addLost(
  map: SinceMap,
  targets: readonly { source: string; id: string; name: string; provider?: string; lostAccountIDs?: string[] }[],
  answered: ReadonlySet<string>,
  listed: ReadonlySet<string>,
  forgotten: ReadonlySet<string>,
  now: number,
): boolean {
  let added = false;
  for (const t of targets) {
    if (!answered.has(t.source)) continue;
    const id = t.lostAccountIDs?.at(-1);
    if (!id || !ACCOUNT_ID.test(id) || listed.has(id) || forgotten.has(id)) continue;
    const p = map[id];
    if (p) {
      // Not listed for a moment (away), and its source says it lost it: missing now.
      if (p.away !== undefined && !p.missing) {
        const { away: _, ...rest } = p;
        map[id] = { ...rest, missing: true };
        added = true;
      }
      continue;
    }
    if (Object.values(map).some((e) => e.source === t.source && e.bridge?.id === t.id)) continue;
    const bridge = bridgeOf(text(t.name, 60)?.toLowerCase(), t.provider, t.id);
    map[id] = { status: 'connected', since: now, seen: now, source: t.source, net: t.name.slice(0, 60), ...(bridge ? { bridge } : {}), ok: true, missing: true };
    added = true;
  }
  return added;
}

/** The user forgets a missing account (its card goes): whether there was one. */
export function forgetMissing(map: SinceMap, accountID: string): boolean {
  if (!map[accountID]?.missing) return false;
  delete map[accountID];
  return true;
}

const ORDER: Record<Health, number> = { trouble: 0, busy: 1, ok: 2, off: 3 };

/**
 * The accounts as the dashboard shows them, with the missing ones of the sources that answered (`answered`; absent:
 * all of them), whose "since" is when they were last listed: in trouble first, then by network and name.
 */
export function viewsOf(accounts: readonly SourceAccount[], since: SinceMap, now: number, answered?: ReadonlySet<string>): AccountView[] {
  const listed = new Set(accounts.map((a) => a.accountID));
  const missing = Object.entries(since)
    .filter(([id, p]) => p.missing && !listed.has(id) && p.source && (!answered || answered.has(p.source)))
    .map(([id, p]): AccountView => {
      const bridge = p.bridge?.type ? { type: p.bridge.type, ...(p.bridge.provider ? { provider: p.bridge.provider } : {}), ...(p.bridge.id ? { id: p.bridge.id } : {}) } : undefined;
      return { accountID: id, source: p.source!, network: p.net ?? p.bridge?.type ?? id, ...(bridge ? { bridge } : {}), user: {}, status: 'missing', health: 'trouble', since: new Date(p.seen).toISOString(), missing: true };
    });
  return [
    ...accounts.map(({ capabilities: _, ...a }): AccountView => {
      const at = since[a.accountID]?.since ?? now;
      return { ...a, health: healthOf(a.status, at, now), since: new Date(at).toISOString() };
    }),
    ...missing,
  ].sort((x, y) => ORDER[x.health] - ORDER[y.health] || x.network.localeCompare(y.network) || x.accountID.localeCompare(y.accountID));
}

const emptyStats = (): AccountStats => ({ chats: 0, groups: 0, unreadChats: 0, unreadMessages: 0, lowPriority: 0, archived: 0, muted: 0, lastActivity: null });

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), 1e6) : 0);
const iso = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : undefined);

/** Adds chats (the core's SourceChat: the Desktop API Chat's fields) to the figures of their accounts. */
export function addChats(stats: Record<string, AccountStats>, chats: readonly unknown[]): void {
  for (const c of chats) {
    if (!isObj(c) || typeof c.accountID !== 'string' || typeof c.id !== 'string') continue;
    const s = (stats[c.accountID] ??= emptyStats());
    s.chats++;
    if (c.type === 'group') s.groups++;
    const unread = count(c.unreadCount);
    if (unread || c.isMarkedUnread === true) s.unreadChats++;
    s.unreadMessages += unread;
    // Archived wins over low priority, as in the chat lists.
    if (c.isArchived === true) s.archived++;
    else if (c.isLowPriority === true) s.lowPriority++;
    if (c.isMuted === true) s.muted++;
    const at = iso(c.lastActivity);
    if (at && (!s.lastActivity || at > s.lastActivity)) s.lastActivity = at;
  }
}

/**
 * An account's figures in a count: zeros when its source answered without naming it (no chats), null (unknown) when
 * its source could not be counted (StatsResult.failed), as the Networks page's cards read them.
 */
export function statsOf(s: StatsResult, accountID: string, source: string): AccountStats | null {
  return s.byAccount[accountID] ?? (s.failed?.includes(source) ? null : emptyStats());
}

/** Chats as an account's recent list (newest first, at most n): ids, titles and flags, no message content. */
export function recentOf(chats: readonly unknown[], n: number): RecentChat[] {
  const out: RecentChat[] = [];
  for (const c of chats) {
    if (!isObj(c) || typeof c.id !== 'string' || c.id.length > 512) continue;
    const at = iso(c.lastActivity);
    out.push({
      id: c.id,
      title: text(c.title, 120) ?? '',
      type: c.type === 'group' ? 'group' : 'single',
      ...(at ? { lastActivity: at } : {}),
      unreadCount: count(c.unreadCount),
      isArchived: c.isArchived === true,
      isLowPriority: c.isLowPriority === true,
      isMuted: c.isMuted === true,
    });
  }
  return out.sort((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? '')).slice(0, n);
}

// Chat and message features of Desktop API ChatCapabilities, in the order shown. Levels (CapabilitySupportLevel,
// -2…2) count from 1; booleans as given.
const LEVELS: CapabilityKey[] = ['reply', 'edit', 'delete', 'reaction', 'thread', 'poll', 'locationMessage'];
const FLAGS: CapabilityKey[] = ['readReceipts', 'typingNotifications', 'archive', 'markAsUnread', 'deleteChat'];
const KINDS: Record<string, AttachmentKind> = {
  'm.image': 'image',
  'm.video': 'video',
  'm.audio': 'audio',
  'org.matrix.msc3245.voice': 'voice',
  'm.file': 'file',
  'm.sticker': 'sticker',
  'fi.mau.gif': 'gif',
};

/** An account's capabilities in plain terms; empty when it reports none. */
export function capabilitiesOf(raw: Readonly<Record<string, unknown>> | undefined): Capability[] {
  if (!raw || !Object.keys(raw).length) return [];
  const out: Capability[] = [];
  for (const key of LEVELS) if (typeof raw[key] === 'number') out.push({ key, supported: (raw[key] as number) >= 1 });
  for (const key of FLAGS) if (typeof raw[key] === 'boolean') out.push({ key, supported: raw[key] as boolean });
  if (isObj(raw.disappearingTimer)) {
    const types = raw.disappearingTimer.types;
    out.push({ key: 'disappearingTimer', supported: Array.isArray(types) ? types.length > 0 : true });
  }
  if (isObj(raw.attachments)) {
    const kinds = new Set<AttachmentKind>();
    let max = 0;
    for (const [type, c] of Object.entries(raw.attachments)) {
      const kind = KINDS[type];
      if (!kind || !isObj(c)) continue;
      kinds.add(kind);
      if (typeof c.maxSize === 'number' && c.maxSize > max) max = c.maxSize;
    }
    const order = Object.values(KINDS);
    out.push({ key: 'attachments', supported: kinds.size > 0, kinds: [...kinds].sort((a, b) => order.indexOf(a) - order.indexOf(b)), ...(max ? { limit: max } : {}) });
  }
  if (typeof raw.maxTextLength === 'number' && raw.maxTextLength > 0) out.push({ key: 'maxTextLength', supported: true, limit: raw.maxTextLength });
  return out;
}
