import { log } from './log.js';
import { ConnectorError, type Account, type AccountStatus, type Chat, type LoginField, type LoginQR, type LoginSession, type LoginStep, type LoginTarget } from './connector.js';
import type { ConnectorModule } from './registry.js';
import { ms } from './merge.js';
import { connectorForAccount, connectors, failureOf, from } from './sources.js';

// What a space that shows the user's accounts (ext/accounts) reads of the chat sources: every connector's accounts
// with their status, every chat's figures (unread count, flags), an account's latest chats. Handed out by the
// registry to the spaces that declare it (ServerSpace.chatSources), bound to their package: every call is logged
// with its id and counts, never with names, numbers or ids. Read-only and content-free: no message, no preview,
// no avatar, no user id; nothing here sends or changes anything. Only the connectors that are on are asked.

/** An account as the space reads it: the declared fields of the connector's Account, checked. */
export interface SourceAccount {
  /** The connector it comes from (its module id). */
  source: string;
  accountID: string;
  network?: string;
  /** Absent when the source does not say. */
  status?: AccountStatus;
  statusText?: string;
  /** Its bridge: type, where it runs, and its id (since 2.7: what ConnectorShape.login reconnects it through). */
  bridge?: { type?: string; provider?: string; id?: string };
  /** The account's own name and handles (shown to the signed-in user; never logged). */
  user: { fullName?: string; username?: string; phoneNumber?: string; email?: string };
  /** What the network allows (chat and message features), as the source gives it. */
  capabilities?: Readonly<Record<string, unknown>>;
}

/** A chat as the space reads it: its account, title, type, time and flags. No message content. */
export interface SourceChat {
  id: string;
  accountID: string;
  title?: string;
  type?: string;
  lastActivity?: string;
  unreadCount?: number;
  isMarkedUnread?: boolean;
  isArchived?: boolean;
  isLowPriority?: boolean;
  isMuted?: boolean;
  /** Nothing can be sent there (an announcement channel, a group left). Since API 1.24. */
  isReadOnly?: boolean;
}

/** A connector that was asked: its id, its package's name (Settings), its reconnect hint, and whether it answered. */
export interface SourceInfo {
  id: string;
  name?: Readonly<Record<string, string>>;
  /** ConnectorShape.reconnectHint, when it has one. */
  hint?: Readonly<Record<string, string>>;
  /** It can show a sign-in QR code (ConnectorShape.loginQR, ChatSources.loginQR). (1.10.0) */
  qr?: boolean;
  /** It can connect and reconnect accounts step by step (ConnectorShape.login, ChatSources.startLogin…). (2.7.0) */
  login?: boolean;
  ok: boolean;
}

/** A login target as the space reads it (ConnectorShape.login's LoginTarget, checked), with its connector's id. (2.7.0) */
export interface SourceLoginTarget extends LoginTarget {
  source: string;
}

export interface ChatSources {
  /** Every account of every connector that is on (one that fails is left out: `ok` false). Throws when all fail. */
  accounts(): Promise<{ accounts: SourceAccount[]; sources: SourceInfo[] }>;
  /**
   * Every chat of every connector that is on, CHATS_MAX a source at most. `complete` false when a source gave
   * CHATS_MAX or more (exactly CHATS_MAX may be all of them: the figures may then be higher, not are). Throws when
   * all fail.
   */
  chats(): Promise<{ chats: SourceChat[]; complete: boolean; sources: SourceInfo[] }>;
  /**
   * A connector's sign-in QR code (by its id), checked: a known state, and the picture only as a bounded PNG in
   * base64. Null when it has none. Throws its errors. (1.10.0)
   */
  loginQR(sourceID: string): Promise<LoginQR | null>;
  /**
   * The latest chats of an account, newest activity first (its connector's chat list, whatever order or length the
   * connector gives, sorted here; at most `limit`, 1 to 50). Throws upstream errors.
   */
  recentChats(accountID: string, limit: number): Promise<SourceChat[]>;
  /**
   * Chats whose title matches `query`, from every connector that is on (each one's own chat search, which may find
   * chats its chat list does not hold: a contact with no conversation yet), at most `limit` (1 to 50) per connector.
   * One that fails is left out (`ok` false); throws when all fail. (2.11.0)
   */
  searchChats(query: string, limit: number): Promise<{ chats: SourceChat[]; sources: SourceInfo[] }>;
  /**
   * What the connectors that can sign accounts in (ConnectorShape.login) can (re)connect now, checked (one that fails
   * is left out: `ok` false). (2.7.0)
   */
  loginTargets(): Promise<{ targets: SourceLoginTarget[]; sources: SourceInfo[] }>;
  /**
   * A login session on a connector (by its id), checked: known statuses and steps, bounded strings (a QR code's
   * payload is passed on, never logged). Null when the connector has no login. Throws its errors. `target` or
   * `accountID`, at least one. (2.7.0)
   */
  startLogin(sourceID: string, req: { target?: string; accountID?: string; flowID?: string }): Promise<LoginSession | null>;
  /** A session now (as startLogin). (2.7.0) */
  loginState(sourceID: string, id: string): Promise<LoginSession | null>;
  /** A form step's values (as startLogin; at most 10 fields of 1000 characters). (2.7.0) */
  submitLogin(sourceID: string, id: string, stepID: string, fields: Record<string, string>): Promise<LoginSession | null>;
  /** Cancels a session (false: the connector has no login). (2.7.0) */
  cancelLogin(sourceID: string, id: string): Promise<boolean>;
}

/** Chats counted at most per source (like the badge's seeding): past this, figures are lower bounds. */
export const CHATS_MAX = 5000;

// Bridge and login target ids (Desktop API bridgeID: letters, digits, '_' and '-').
const TARGET_ID = /^[A-Za-z0-9_-]{1,64}$/;
const STATUSES = new Set<string>(['connected', 'connecting', 'backfilling', 'connection_required', 'reconnect_required', 'attention_required', 'disconnected', 'disabled']);
const USER = ['fullName', 'username', 'phoneNumber', 'email'] as const;
const CHAT_STRINGS = ['title', 'type', 'lastActivity'] as const;
const CHAT_FLAGS = ['isMarkedUnread', 'isArchived', 'isLowPriority', 'isMuted', 'isReadOnly'] as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined);

/** The declared fields of a connector's account; null without an account id. */
export function projectAccount(raw: Account | unknown, source: string): SourceAccount | null {
  if (!isObj(raw)) return null;
  const accountID = str(raw.accountID, 200);
  if (!accountID) return null;
  const out: SourceAccount = { source, accountID, user: {} };
  const network = str(raw.network, 100);
  if (network) out.network = network;
  if (typeof raw.status === 'string' && STATUSES.has(raw.status)) out.status = raw.status as AccountStatus;
  const statusText = str(raw.statusText, 1000);
  if (statusText) out.statusText = statusText;
  if (isObj(raw.bridge)) {
    const type = str(raw.bridge.type, 100);
    const provider = str(raw.bridge.provider, 40);
    const id = typeof raw.bridge.id === 'string' && TARGET_ID.test(raw.bridge.id) ? raw.bridge.id : undefined;
    if (type || provider || id) out.bridge = { ...(type ? { type } : {}), ...(provider ? { provider } : {}), ...(id ? { id } : {}) };
  }
  if (isObj(raw.user)) for (const k of USER) if (str(raw.user[k], 300)) out.user[k] = raw.user[k] as string;
  if (isObj(raw.capabilities) && Object.keys(raw.capabilities).length) out.capabilities = raw.capabilities;
  return out;
}

/** The declared fields of a connector's chat; null without a chat id and an account id. */
export function projectChat(raw: Chat | unknown): SourceChat | null {
  if (!isObj(raw)) return null;
  const id = str(raw.id, 512);
  const accountID = str(raw.accountID, 200);
  if (!id || !accountID) return null;
  const out: SourceChat = { id, accountID };
  for (const k of CHAT_STRINGS) if (str(raw[k], 500)) out[k] = raw[k] as string;
  if (typeof raw.unreadCount === 'number' && Number.isFinite(raw.unreadCount)) out.unreadCount = raw.unreadCount;
  for (const k of CHAT_FLAGS) if (typeof raw[k] === 'boolean') out[k] = raw[k] as boolean;
  return out;
}

/**
 * Asks every connector that is on, together: what each answered, and which did not (logged with their answer's
 * status). All failing: the first failure, tagged with its connector (the route's answer asks that one).
 */
async function everyConnector<T>(what: string, call: (k: ConnectorModule) => Promise<T>, nameOf: (k: ConnectorModule) => SourceInfo['name']) {
  const list = connectors();
  const got = await Promise.allSettled(list.map((k) => from(k, () => call(k))));
  const sources: SourceInfo[] = list.map((k, i) => ({
    id: k.id,
    ...(nameOf(k) ? { name: nameOf(k) } : {}),
    ...(k.reconnectHint ? { hint: k.reconnectHint } : {}),
    ...(k.loginQR ? { qr: true } : {}),
    ...(k.login ? { login: true } : {}),
    ok: got[i]!.status === 'fulfilled',
  }));
  got.forEach((r, i) => {
    if (r.status === 'rejected') log('chatsources', `${what} failed`, { id: list[i]!.id, status: failureOf(r.reason, list[i]).status });
  });
  const bad = got.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (bad && sources.every((s) => !s.ok)) throw bad.reason;
  const answers = got.flatMap((r, i) => (r.status === 'fulfilled' ? [{ k: list[i]!, v: r.value }] : []));
  return { answers, sources };
}

const QR_STATES: readonly LoginQR['status'][] = ['generating', 'waiting', 'scanned', 'logged_in', 'expired', 'declined', 'none'];
const QR_MAX = 400_000;

/** A connector's QR answer, checked: a known state; the picture only as a PNG in base64 of bounded size. */
export function checkQR(q: unknown): LoginQR {
  const src = (q && typeof q === 'object' ? q : {}) as Record<string, unknown>;
  const status = QR_STATES.find((x) => x === src.status) ?? 'none';
  const img = src.image;
  const png = typeof img === 'string' && img.length <= QR_MAX && img.startsWith('iVBORw0KGgo') && /^[A-Za-z0-9+/]+={0,2}$/.test(img);
  return { status, ...(png && status === 'waiting' ? { image: img } : {}) };
}

// ── Logins (2.7.0) ──

const SESSION_ID = /^[^\s\p{Cc}]{1,200}$/u;
const STEP_ID = /^[^\p{Cc}]{1,200}$/u;
const FIELD_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const LOGIN_STATUSES = new Set<LoginSession['status']>(['waiting_for_input', 'waiting_for_display', 'waiting_for_cookies', 'complete', 'cancelled', 'failed']);
/** A QR code's payload (a sign-in link) and a code to type: bounded. */
const QR_DATA_MAX = 4096;
const CODE_MAX = 64;
const FIELDS_MAX = 10;
const VALUE_MAX = 1000;
const LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

/** A display string: control characters out, bounded; undefined when empty. */
function line(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.replace(/\p{Cc}/gu, ' ').trim();
  return t ? t.slice(0, max) : undefined;
}
/** The same, keeping line breaks. */
function lines(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.replace(/[^\P{Cc}\n]/gu, ' ').trim();
  return t ? t.slice(0, max) : undefined;
}
function byLang(v: unknown): Record<string, string> | undefined {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    const t = line(x, 300);
    if (LANG.test(k) && t) out[k] = t;
  }
  return Object.keys(out).length ? out : undefined;
}

/** A connector's login target, checked; null without a valid id and a name. */
export function checkTarget(raw: unknown, source: string): SourceLoginTarget | null {
  if (!isObj(raw) || typeof raw.id !== 'string' || !TARGET_ID.test(raw.id)) return null;
  const name = line(raw.name, 80);
  if (!name) return null;
  const network = line(raw.network, 80);
  const provider = line(raw.provider, 40);
  const ids = Array.isArray(raw.accountIDs) ? raw.accountIDs.filter((x): x is string => typeof x === 'string' && SESSION_ID.test(x)).slice(0, 50) : [];
  const lost = Array.isArray(raw.lostAccountIDs) ? raw.lostAccountIDs.filter((x): x is string => typeof x === 'string' && SESSION_ID.test(x)).slice(0, 20) : [];
  const hint = byLang(raw.hint);
  const life = typeof raw.codeLifetime === 'number' && Number.isFinite(raw.codeLifetime) && raw.codeLifetime > 0 ? Math.min(Math.round(raw.codeLifetime), 3600) : undefined;
  return {
    source,
    id: raw.id,
    name,
    ...(network ? { network } : {}),
    ...(provider ? { provider } : {}),
    ...(ids.length ? { accountIDs: ids } : {}),
    ...(lost.length ? { lostAccountIDs: lost } : {}),
    available: raw.available === true,
    ...(hint ? { hint } : {}),
    ...(life ? { codeLifetime: life } : {}),
  };
}

function checkFields(raw: unknown): LoginField[] {
  if (!Array.isArray(raw)) return [];
  const out: LoginField[] = [];
  for (const f of raw.slice(0, FIELDS_MAX)) {
    if (!isObj(f) || typeof f.id !== 'string' || !FIELD_ID.test(f.id)) continue;
    const type = typeof f.type === 'string' && /^[a-z-]{1,20}$/.test(f.type) ? f.type : undefined;
    const label = line(f.label, 120);
    const placeholder = line(f.placeholder, 120);
    out.push({ id: f.id, ...(type ? { type } : {}), ...(label ? { label } : {}), ...(placeholder ? { placeholder } : {}), ...(f.optional === true ? { optional: true } : {}) });
  }
  return out;
}

function checkStep(raw: unknown): LoginStep | undefined {
  if (!isObj(raw)) return undefined;
  const instructions = lines(raw.instructions, 1000);
  const ins = instructions ? { instructions } : {};
  if (raw.type === 'complete') return { type: 'complete', ...ins };
  const stepID = typeof raw.stepID === 'string' && STEP_ID.test(raw.stepID) ? raw.stepID : undefined;
  if (!stepID) return undefined;
  if (raw.type === 'user_input') return { type: 'user_input', stepID, ...ins, fields: checkFields(raw.fields) };
  if (raw.type === 'cookies') return { type: 'cookies', stepID, ...ins };
  if (raw.type !== 'display_and_wait') return undefined;
  const d = isObj(raw.display) ? raw.display : {};
  const data = typeof d.data === 'string' ? d.data : '';
  const display =
    d.type === 'qr' && data && data.length <= QR_DATA_MAX && !/\p{Cc}/u.test(data)
      ? ({ type: 'qr', data } as const)
      : d.type === 'code' && data && data.length <= CODE_MAX && !/\p{Cc}/u.test(data)
        ? ({ type: 'code', data } as const)
        : d.type === 'emoji'
          ? ({ type: 'emoji' } as const)
          : ({ type: 'nothing' } as const);
  return { type: 'display_and_wait', stepID, ...ins, display };
}

/** A connector's login session, checked: a known status and step, bounded strings (a 502 without an id or target). */
export function checkLogin(raw: unknown): LoginSession {
  const src = isObj(raw) ? raw : {};
  const id = typeof src.id === 'string' && SESSION_ID.test(src.id) ? src.id : null;
  const target = typeof src.target === 'string' && TARGET_ID.test(src.target) ? src.target : null;
  if (!id || !target) throw new ConnectorError(502, 'bad_login');
  const status = LOGIN_STATUSES.has(src.status as LoginSession['status']) ? (src.status as LoginSession['status']) : 'failed';
  const step = checkStep(src.step);
  const accountID = typeof src.accountID === 'string' && SESSION_ID.test(src.accountID) ? src.accountID : undefined;
  const e = isObj(src.error) ? src.error : undefined;
  const code = e ? (typeof e.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(e.code) ? e.code : 'failed') : undefined;
  const message = e ? line(e.message, 300) : undefined;
  // Checking (2.8): only while under way.
  const verifying = src.verifying === true && status.startsWith('waiting_for_');
  return { id, target, status, ...(step ? { step } : {}), ...(accountID ? { accountID } : {}), ...(verifying ? { verifying: true } : {}), ...(code ? { error: { code, ...(message ? { message } : {}) } } : {}) };
}

/** A form's values for submitLogin: field ids of the expected shape, strings, bounded (400 bad_fields otherwise). */
export function checkValues(raw: Record<string, string>): Record<string, string> {
  const entries = Object.entries(raw ?? {});
  if (entries.length > FIELDS_MAX) throw new ConnectorError(400, 'bad_fields');
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!FIELD_ID.test(k) || typeof v !== 'string' || v.length > VALUE_MAX) throw new ConnectorError(400, 'bad_fields');
    out[k] = v;
  }
  return out;
}

/**
 * The capability of one package's space. `active`: whether the package is on (a call after it went off reads
 * nothing). `nameOf`: a connector's package name.
 */
export function chatSources(pkg: string, active: () => boolean, nameOf: (k: ConnectorModule) => SourceInfo['name']): ChatSources {
  const loginOf = (sourceID: string) => (active() ? connectors().find((x) => x.id === sourceID && x.login) : undefined);
  return {
    async accounts() {
      if (!active()) return { accounts: [], sources: [] };
      const { answers, sources } = await everyConnector('accounts', (k) => (k.accountStatus ? k.accountStatus() : k.accounts()), nameOf);
      const accounts = answers.flatMap(({ k, v }) => (Array.isArray(v) ? v : []).flatMap((a) => projectAccount(a, k.id) ?? []));
      log('chatsources', 'accounts', { pkg, count: accounts.length });
      return { accounts, sources };
    },
    async chats() {
      if (!active()) return { chats: [], complete: true, sources: [] };
      const { answers, sources } = await everyConnector('chats', (k) => k.unreadChats(), nameOf);
      let complete = true;
      const chats = answers.flatMap(({ v }) => {
        const list = Array.isArray(v) ? v : [];
        if (list.length >= CHATS_MAX) complete = false;
        return list.slice(0, CHATS_MAX).flatMap((c) => projectChat(c) ?? []);
      });
      log('chatsources', 'chats', { pkg, count: chats.length });
      return { chats, complete, sources };
    },
    async loginQR(sourceID) {
      if (!active()) return null;
      const k = connectors().find((x) => x.id === sourceID);
      if (!k?.loginQR) return null;
      const q = await from(k, () => k.loginQR!());
      log('chatsources', 'login qr', { pkg, id: k.id, status: q?.status });
      return checkQR(q);
    },
    async recentChats(accountID, limit) {
      if (!active()) return [];
      const k = connectorForAccount(accountID);
      if (!k) return [];
      const n = Math.max(1, Math.min(50, Math.floor(limit) || 1));
      const page = await from(k, () => k.listChats({ accountIDs: [accountID], limit: n }));
      const chats = (page.items ?? [])
        .flatMap((c) => projectChat(c) ?? [])
        .filter((c) => c.accountID === accountID)
        .sort((a, b) => ms(b.lastActivity) - ms(a.lastActivity))
        .slice(0, n);
      log('chatsources', 'recent', { pkg, count: chats.length });
      return chats;
    },
    async searchChats(query, limit) {
      const q = typeof query === 'string' ? query.trim().slice(0, 200) : '';
      if (!active() || !q) return { chats: [], sources: [] };
      const n = Math.max(1, Math.min(50, Math.floor(limit) || 1));
      const { answers, sources } = await everyConnector('search chats', (k) => k.searchChats({ query: q, limit: n }), nameOf);
      const chats = answers.flatMap(({ v }) => (Array.isArray(v?.items) ? v.items.slice(0, n) : []).flatMap((c) => projectChat(c) ?? []));
      log('chatsources', 'search chats', { pkg, count: chats.length });
      return { chats, sources };
    },
    async loginTargets() {
      if (!active()) return { targets: [], sources: [] };
      const list = connectors().filter((k) => k.login);
      const got = await Promise.allSettled(list.map((k) => from(k, () => k.login!.targets())));
      const sources: SourceInfo[] = list.map((k, i) => ({ id: k.id, ...(nameOf(k) ? { name: nameOf(k) } : {}), login: true, ok: got[i]!.status === 'fulfilled' }));
      got.forEach((r, i) => {
        if (r.status === 'rejected') log('chatsources', 'login targets failed', { id: list[i]!.id, status: failureOf(r.reason, list[i]).status });
      });
      const targets = got.flatMap((r, i) => (r.status === 'fulfilled' && Array.isArray(r.value) ? r.value.slice(0, 100).flatMap((t) => checkTarget(t, list[i]!.id) ?? []) : []));
      log('chatsources', 'login targets', { pkg, count: targets.length });
      return { targets, sources };
    },
    async startLogin(sourceID, req) {
      const k = loginOf(sourceID);
      if (!k) return null;
      const ok = (v: string | undefined, re: RegExp) => v === undefined || re.test(v);
      if (!ok(req.target, TARGET_ID) || !ok(req.accountID, SESSION_ID) || !ok(req.flowID, TARGET_ID) || (!req.target && !req.accountID)) throw new ConnectorError(400, 'bad_target');
      const { target, accountID, flowID } = req;
      const s = checkLogin(await from(k, () => k.login!.start({ ...(target ? { target } : {}), ...(accountID ? { accountID } : {}), ...(flowID ? { flowID } : {}) })));
      log('chatsources', 'login started', { pkg, id: k.id, status: s.status, step: s.step?.type ?? 'none' });
      return s;
    },
    async loginState(sourceID, id) {
      const k = loginOf(sourceID);
      if (!k) return null;
      if (!SESSION_ID.test(id)) throw new ConnectorError(404, 'no_login');
      return checkLogin(await from(k, () => k.login!.state(id)));
    },
    async submitLogin(sourceID, id, stepID, fields) {
      const k = loginOf(sourceID);
      if (!k) return null;
      if (!SESSION_ID.test(id)) throw new ConnectorError(404, 'no_login');
      if (!STEP_ID.test(stepID)) throw new ConnectorError(400, 'bad_step');
      const values = checkValues(fields);
      const s = checkLogin(await from(k, () => k.login!.submit(id, stepID, values)));
      log('chatsources', 'login step', { pkg, id: k.id, status: s.status, step: s.step?.type ?? 'none' });
      return s;
    },
    async cancelLogin(sourceID, id) {
      const k = loginOf(sourceID);
      if (!k) return false;
      if (SESSION_ID.test(id)) await from(k, () => k.login!.cancel(id));
      log('chatsources', 'login cancelled', { pkg, id: k.id });
      return true;
    },
  };
}
