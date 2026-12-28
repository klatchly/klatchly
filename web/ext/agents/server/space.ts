import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import {
  clientIp,
  contentDisposition,
  dataPath,
  INBOUND_LIMITS,
  jsonObject,
  log,
  pick,
  pushAll,
  RateLimiter,
  readPrivateJson,
  removePrivate,
  spaceViewedBy,
  writePrivateJson,
  CLARIFY_LIMITS,
  type AgentRuntime,
  type BrowserFrame,
  type ConversationItem,
  type Env,
  type InboundAttachment,
  type InboundMessage,
  type InboundPriority,
  type InboundResult,
  type ModuleContext,
  type Payload,
  type RunClarifyAnswer,
  type RunClarifyChoice,
  type RunClarifyEvent,
  type RunEvent,
  type RuntimeConversation,
  type RuntimeConversations,
  type RuntimeFollowUp,
  type RuntimeJob,
  type RuntimeRun,
} from '#core/sdk.js';
import { agentsSpace } from '../package.js';
import { agentsPushText } from '../locales/index.js';
import { entryOf, manifestOf } from './manifest.js';
import { agentList, agentsStatus, liveRuntimes, mainAgent, runtimeOf, statusError } from './runtimes.js';

// The Agents space: conversations with the agents of runtimes that keep them (the core's AgentRuntime, capability
// `conversations`: Hermes today), inside Klatchly. Its URLs (/agents, /api/agents/*) and its file (data/agents-space.json)
// were /hermes, /api/hermes/* and data/hermes.json before agents 3.0 (when Hermes was the only runtime): the file is
// moved on the first start (migrateStateFile), the old URLs are no longer served.
//
// Browser -> /api/agents/* (passkey session) -> the agent's runtime. Conversations created by Klatchly (ids "klatchly_…")
// are relayed both ways. A conversation belongs to the agent it was created with; that owner is remembered
// (data/agents-space.json) and every later call for it goes to that agent's runtime. Conversations started
// elsewhere (capability `otherSources`: Telegram, a terminal…) are listed with their source under "ext_<runtime's
// id>" and are READ-ONLY here: their history can be read, nothing is sent, renamed, pinned or deleted (403
// read_only); "Continue in Klatchly" is a new Klatchly conversation the browser seeds with their context. Unread counts
// stay Klatchly's (for those, messages since last seen); with `readSync` Klatchly tells the runtime its read state, best
// effort, never waited for. Scheduled tasks (capability `jobs`) are listed (GET /jobs), never as conversations; with
// `jobsControl` (agents 3.2) a listed task can be paused or resumed (POST /jobs/:id/pause|resume), nothing more.
// Several conversations can be archived (capability `archive`: the runtime keeps them, unlisted) or deleted at once
// (agents 3.6: POST /sessions/bulk, at most MAX_BULK, a few at a time); those started elsewhere are skipped.
//
// The space shows only while a runtime that is on keeps conversations and offers an agent in it (spaceShown: the
// core's ServerSpace.shown): otherwise no button, no page, no route.
//
// A turn is owned by this server, not by the browser: klatchly follows the runtime's run (text so far, tools,
// pending approval, its questions) and lets any browser (re)attach to it with its own SSE (snapshot first, then live
// events). An approval request, a question or a finished reply also sends a Web Push to devices not looking at the
// Agents space. What the runtime can do (stop, approvals, questions, images, rename and pin, helpers) is what the space
// offers. A question (capability `clarify`, agents 3.5: Hermes' clarify tool) is answered with one of its choices
// (several for a multi-select), a text of the user's own or a skip (POST /runs/:key/clarify); the run keeps every
// question it asked, answered or not, until it ends.
//
// Agent -> Klatchly (capability `inbound`): what an agent posts is stored here (data/agents-space.json), shown in the
// conversation it targets and pushed. An agent with an `inbox` posts to its own pinned conversation (made on the
// first message, remade if deleted or archived, here or in the runtime's own interface, pinned again when found unpinned); the runtime's main agent, without one, to the current conversation. Since
// agents 3.3 a message may carry a priority (how loudly it is pushed: `quiet` not at all), buttons (actions: one tap
// sends its reply as the user's message, once) and files (attachments: pictures and PDFs, checked by their first
// bytes, kept in data/agents-file-<id>.json for FILE_KEEP_MS at most and served at /api/agents/files/<id>); a
// scheduled task's "[SILENT]" alone is dropped.
//
// Logs: route, status, sizes, durations; never message text, never keys.

export const MAX_TEXT = 20_000;
export const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// Below the CrowdSec appsec limit (10 MiB) and the api_server's own (10 MB).
const MAX_CHAT_BODY = 9 * 1024 * 1024;
const RUN_KEEP_MS = 10 * 60 * 1000;
const MAX_INBOX = 500;
/** How long a posted file is kept, and how many bytes of them in all (the oldest go first). */
const FILE_KEEP_MS = 30 * 24 * 3600 * 1000;
const MAX_FILES_BYTES = 200 * 1024 * 1024;
const MAX_FILES = 300;

// ── Start and stop ───────────────────────────────────────────────────────────

let started = false;
let frames: ((f: BrowserFrame) => void) | undefined;
let pushFn: ModuleContext['push'] | undefined;
/** Runtimes that hand this space what their agents post and their helpers' late results. */
let listening: AgentRuntime[] = [];
/** Web Push of the space: the package's (nothing once it is off); none at all while stopped. */
const push: ModuleContext['push'] = (payload) => (pushFn ? pushFn(payload) : Promise.resolve({ sent: 0, failed: 0, skipped: 0 }));

/**
 * Start / stop of the space (index.ts), and tests: the way to the browsers and the package's push (tests: the sdk's
 * pushAll). The runtimes come from runtimes.ts (setRuntimes).
 */
export function setSpace(on: boolean, toBrowsers?: (f: BrowserFrame) => void, pushTo?: ModuleContext['push']): void {
  for (const rt of listening) {
    rt.onInbound?.(undefined);
    rt.onFollowUp?.(undefined);
  }
  listening = [];
  if (!on) {
    // Stopped: turns still streaming end now (their browsers see the end), and nothing they do afterwards
    // notifies anyone.
    pushFn = undefined;
    for (const r of [...runs.values()]) {
      if (r.status === 'running') finish(r, 'failed', 'stopped');
      clearTimeout(r.dropTimer);
    }
    runs.clear();
    bySession.clear();
  }
  started = on;
  frames = on ? toBrowsers : undefined;
  pushFn = on ? (pushTo ?? pushAll) : undefined;
  if (on) {
    listen();
    // Posted files past their time, and any no message names any more.
    pruneFiles(Date.now(), true);
  }
}

/** The runtimes that are on now hand this space what their agents post (inbound) and helpers' late results. */
export function listen(): void {
  for (const { rt } of liveRuntimes()) {
    if (listening.includes(rt)) continue;
    if (rt.features.inbound && rt.onInbound) rt.onInbound((m) => receiveInbound(m));
    if (rt.features.helpers && rt.onFollowUp) rt.onFollowUp((f) => receiveFollowUp(f));
    listening.push(rt);
  }
}

const unavailable = () => statusError(503);
/** Upstream status of a runtime error (0: not an upstream answer). */
export function upstreamStatus(e: unknown): number {
  const status = e instanceof Error ? (e as Error & { status?: unknown }).status : undefined;
  return typeof status === 'number' ? status : 0;
}

/** Whether the space shows: a runtime that is on keeps conversations and has an agent offered in the space. */
export function spaceShown(): boolean {
  // Asked whenever the browsers refetch the packages (a package went on or off): a runtime turned on since the
  // space started is handed its consumer now.
  if (started) listen();
  return liveRuntimes().some(({ rt }) => rt.features.conversations && !!rt.conversations && rt.agents().some((a) => a.space));
}

// ── Agents of the space ──────────────────────────────────────────────────────

const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const validAgentId = (v: unknown): v is string => typeof v === 'string' && AGENT_ID.test(v);
/** Agents offered in the space, on a runtime that keeps conversations. */
const spaceAgents = () => agentList().filter((a) => a.space && !!runtimeOf(a.id)?.conversations);
/** An agent's shown name (its id when it is not configured). */
const labelOf = (agent: string) => agentList().find((a) => a.id === agent)?.label ?? agent;
/** The conversations of an agent's runtime (503: none, or the runtime is off). */
function convOf(agent: string): RuntimeConversations {
  const c = runtimeOf(agent)?.conversations;
  if (!c) throw unavailable();
  return c;
}
/** The agent a conversation is made with when none is named: the main agent, else the first of the space. */
const defaultAgent = (): string | null => {
  const main = mainAgent();
  const list = spaceAgents();
  return main && list.some((a) => a.id === main) ? main : (list[0]?.id ?? null);
};

/** An agent named by the browser: one of the space's agents, and it answers. */
async function usableAgent(v: unknown): Promise<string | null> {
  if (!validAgentId(v) || !spaceAgents().some((a) => a.id === v)) return null;
  return (await runtimeOf(v)!.probe(v)) ? v : null;
}

// ── IDs ──────────────────────────────────────────────────────────────────────

// "beep_…" before 0.26.1 (the app's former name): those conversations stay in Hermes and the data volume, still valid.
const SESSION_ID = /^(?:klatchly|beep)_\d{8}_\d{6}_[0-9a-f]{8}$/;
export const validSessionID = (v: unknown): v is string => typeof v === 'string' && SESSION_ID.test(v);
const RUN_KEY = /^[0-9a-f]{24}$/;
/** A conversation started elsewhere: "ext_" + the runtime's own id (RuntimeConversations.listOther). */
const FOREIGN_ID = /^ext_[0-9A-Za-z][0-9A-Za-z_-]{0,79}$/;
export const validForeignID = (v: unknown): v is string => typeof v === 'string' && FOREIGN_ID.test(v);
const RUNTIME_FOREIGN_ID = /^[0-9A-Za-z][0-9A-Za-z_-]{0,79}$/;
const SOURCE_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const runtimeIdOf = (id: string) => id.slice(4);

export function newSessionID(now = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const d = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}`;
  const t = `${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  return `klatchly_${d}_${t}_${randomBytes(4).toString('hex')}`;
}

// ── Local state: current conversation + messages from agents (data/agents-space.json) ──

/** A file a posted message carries (its content in data/agents-file-<id>.json). */
export interface InboxFile {
  id: string;
  name: string;
  mime: string;
  size: number;
}
/** A button under a posted message (`reply`: what a tap sends as the user's message). */
export interface InboxAction {
  label: string;
  reply: string;
}
export interface InboxItem {
  id: string;
  sessionId: string | null;
  text: string;
  ts: number;
  /** Agent that posted it (absent: the main agent). */
  agent?: string;
  /** How it was announced (absent: as before agents 3.3, a notification with sound). */
  priority?: InboundPriority;
  actions?: InboxAction[];
  /** The action tapped (its index): the buttons then show it and take no other tap. */
  chosen?: number;
  /** Files kept (removed with the item, or once too old: then absent from the list). */
  files?: InboxFile[];
}
interface LocalState {
  /** Last conversation of the main agent used in Klatchly: where its messages land. */
  main?: string;
  inbox: InboxItem[];
  /** Conversation -> agent it lives on. */
  owners: Record<string, string>;
  /** Conversation -> replies and messages from the agent not seen yet. */
  unread: Record<string, number>;
  /** Conversation -> helper agents its lead may delegate to (group conversations). */
  helpers: Record<string, string[]>;
  /** Conversation -> last message seen through Klatchly (one line), for the list (a runtime may only have the first). */
  last: Record<string, { text: string; own: boolean }>;
  /** Agent -> its inbox conversation (messages the agent posts itself, RuntimeAgent.inbox). */
  inboxes: Record<string, string>;
  /** Conversation started elsewhere ("ext_…") -> its number of messages when last seen in Klatchly (its unread: the rest). */
  seen: Record<string, number>;
}
let local: LocalState | undefined;
const stateFile = () => dataPath('agents-space.json');
/** The file's name before agents 3.0 (the space was /hermes). */
const FORMER_STATE_FILE = 'hermes.json';

/**
 * Moves data/hermes.json to data/agents-space.json when only the old one exists (one rename in the same folder:
 * atomic, nothing copied or lost: owners, unread counts, inbox, helpers). When both exist the new one is used and
 * the old one is left untouched (logged). Called before the state is first read; safe to call again.
 */
export function migrateStateFile(): 'moved' | 'both' | 'none' {
  const old = dataPath(FORMER_STATE_FILE);
  if (!existsSync(old)) return 'none';
  if (existsSync(stateFile())) {
    log('agents', 'state file: data/hermes.json left as is (data/agents-space.json is used)');
    return 'both';
  }
  try {
    renameSync(old, stateFile());
    log('agents', 'state file moved: data/hermes.json -> data/agents-space.json');
    return 'moved';
  } catch (e) {
    // Not fatal: the old file stays, and nothing is written until the next start tries again.
    log('agents', 'state file move failed', { name: e instanceof Error ? e.name : '?' });
    migrationFailed = true;
    return 'none';
  }
}
let migrationFailed = false;
let migrated = false;
/** The migration, once per process: at the space's start (for the log line at startup), else before the first read. */
export function ensureMigrated(): void {
  if (migrated) return;
  migrated = true;
  migrateStateFile();
}

function state(): LocalState {
  if (!local) {
    ensureMigrated();
    local = { inbox: [], owners: {}, unread: {}, helpers: {}, last: {}, inboxes: {}, seen: {} };
    try {
      const raw = JSON.parse(readFileSync(stateFile(), 'utf8')) as Partial<LocalState>;
      if (validSessionID(raw.main)) local.main = raw.main;
      const rec = (o: unknown) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.entries(o as Record<string, unknown>).filter(([k]) => validSessionID(k)) : []);
      for (const [k, v] of rec(raw.owners)) if (validAgentId(v)) local.owners[k] = v;
      for (const [k, v] of rec(raw.unread)) if (Number.isSafeInteger(v) && (v as number) > 0) local.unread[k] = Math.min(v as number, 999);
      for (const [k, v] of rec(raw.helpers)) if (Array.isArray(v) && v.every(validAgentId)) local.helpers[k] = v.slice(0, 8);
      for (const [k, v] of rec(raw.last)) {
        const o = v as { text?: unknown; own?: unknown } | null;
        if (o && typeof o.text === 'string') local.last[k] = { text: o.text.slice(0, 200), own: o.own === true };
      }
      if (raw.seen && typeof raw.seen === 'object' && !Array.isArray(raw.seen)) {
        for (const [k, v] of Object.entries(raw.seen)) if (validForeignID(k) && Number.isSafeInteger(v) && (v as number) >= 0) local.seen[k] = v as number;
      }
      if (raw.inboxes && typeof raw.inboxes === 'object' && !Array.isArray(raw.inboxes)) {
        for (const [p, id] of Object.entries(raw.inboxes)) if (validAgentId(p) && validSessionID(id)) local.inboxes[p] = id;
      }
      if (Array.isArray(raw.inbox)) {
        local.inbox = raw.inbox
          .filter(
            (i): i is InboxItem =>
              !!i &&
              typeof i.id === 'string' &&
              typeof i.text === 'string' &&
              typeof i.ts === 'number' &&
              (i.sessionId === null || validSessionID(i.sessionId)) &&
              (i.agent === undefined || validAgentId(i.agent)),
          )
          .map(storedItem);
      }
    } catch {
      // first run
    }
  }
  return local;
}

/** A stored item's optional fields kept only when well formed (an older or edited file loses them, not the item). */
function storedItem(i: InboxItem): InboxItem {
  const out: InboxItem = { id: i.id, sessionId: i.sessionId, text: i.text, ts: i.ts, ...(i.agent !== undefined ? { agent: i.agent } : {}) };
  if (PRIORITIES.includes(i.priority as InboundPriority)) out.priority = i.priority;
  const actions = Array.isArray(i.actions) ? checkActions(i.actions) : null;
  if (actions?.length) {
    out.actions = actions;
    if (Number.isSafeInteger(i.chosen) && i.chosen! >= 0 && i.chosen! < actions.length) out.chosen = i.chosen;
  }
  if (Array.isArray(i.files)) {
    const files = i.files.filter(
      (f): f is InboxFile => !!f && FILE_ID.test(f.id) && typeof f.name === 'string' && [...f.name].length <= INBOUND_LIMITS.attachmentName && FILE_TYPES.includes(f.mime) && Number.isSafeInteger(f.size) && f.size > 0,
    );
    if (files.length) out.files = files.map((f) => ({ id: f.id, name: f.name, mime: f.mime, size: f.size }));
  }
  return out;
}

let saveTimer: NodeJS.Timeout | undefined;
function save(): void {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    // The old file could not be moved: writing a new one would hide it (its unread counts, inbox, owners).
    if (migrationFailed) return;
    try {
      const tmp = `${stateFile()}.tmp`;
      writeFileSync(tmp, JSON.stringify(state()) + '\n', { mode: 0o600 });
      renameSync(tmp, stateFile());
    } catch {
      log('agents', 'store write failed');
    }
  }, 300);
}

function setMain(id: string): void {
  const main = mainAgent();
  // An inbox conversation (the main agent's own, since agents 3.3) is never the "current" one.
  if (!main || ownerKnown(id) !== main || Object.values(state().inboxes).includes(id)) return;
  if (state().main !== id) {
    state().main = id;
    save();
  }
}

const ownerKnown = (id: string): string | undefined => state().owners[id];
function setOwner(id: string, agent: string): void {
  if (state().owners[id] !== agent) {
    state().owners[id] = agent;
    save();
  }
}
function bumpUnread(id: string): void {
  const was = state().unread[id] ?? 0;
  state().unread[id] = Math.min(was + 1, 999);
  save();
  if (!was) syncRead(id, false);
}
function clearUnread(id: string): void {
  if (state().unread[id]) {
    delete state().unread[id];
    save();
    syncRead(id, true);
  }
}

/**
 * Tells the conversation's runtime Klatchly's read state (capability `readSync`): best effort, in the background (Klatchly's
 * own counts are what the list shows). Only on a change of state, so a busy conversation costs one call.
 */
export function syncRead(id: string, read: boolean): void {
  const agent = validForeignID(id) ? foreignOwners.get(id) : ownerKnown(id);
  if (!agent) return;
  const rt = runtimeOf(agent);
  const conv = rt?.features.readSync ? rt.conversations : undefined;
  if (!conv?.markRead) return;
  conv.markRead(agent, validForeignID(id) ? runtimeIdOf(id) : id, read).catch((e: unknown) => log('agents', 'read mark not synced', { status: upstreamStatus(e) }));
}
function setLast(id: string, text: string, own: boolean): void {
  const line = notificationText(text, 160);
  if (!line) return;
  state().last[id] = { text: line, own };
  save();
}
function forget(id: string): void {
  const st = state();
  for (const i of st.inbox) if (i.sessionId === id) dropFiles(i);
  st.inbox = st.inbox.filter((i) => i.sessionId !== id);
  if (st.main === id) delete st.main;
  delete st.owners[id];
  delete st.unread[id];
  delete st.helpers[id];
  delete st.last[id];
  for (const [p, s] of Object.entries(st.inboxes)) if (s === id) delete st.inboxes[p];
  save();
}

/** Tests: start from an empty local state. */
/** Tests: forget the state read from disk, so that the next use reads (and migrates) the files again. */
export function reloadSpaceStateForTests(): void {
  clearTimeout(saveTimer);
  local = undefined;
  migrated = false;
  migrationFailed = false;
}

export function resetSpaceStateForTests(): void {
  local = { inbox: [], owners: {}, unread: {}, helpers: {}, last: {}, inboxes: {}, seen: {} };
  foreignOwners.clear();
  foreignSummaries.clear();
  for (const r of runs.values()) clearTimeout(r.dropTimer);
  runs.clear();
  bySession.clear();
}

// ── Events to the browsers (ModuleContext.toBrowsers, over the app WebSocket) ───

type SpaceEvent = { type: 'agents.inbound' | 'agents.run'; sessionId: string | null; status?: string };
const emit = (ev: SpaceEvent) => frames?.(ev);

// ── Conversations ────────────────────────────────────────────────────────────

export interface SessionSummary {
  id: string;
  /** Agent the conversation lives on. */
  agent: string;
  title: string | null;
  preview: string | null;
  /** The preview is the user's own message. */
  own: boolean;
  lastActive: number;
  messages: number;
  pinned: boolean;
  unread: number;
  helpers: string[];
  /** The conversation receives the messages its agent posts itself (recaps, alerts). */
  inbox: boolean;
  /** Where it was started, when its runtime says (absent: through Klatchly). */
  source?: string;
  /** Started elsewhere: shown, never written to (nothing sent, renamed, pinned or deleted from Klatchly). */
  readOnly?: true;
}

export const MAX_TITLE = 120;

const toSummary = (s: RuntimeConversation, agent: string): SessionSummary => ({
  id: s.id,
  agent,
  title: s.title,
  preview: state().last[s.id]?.text ?? s.preview,
  own: state().last[s.id]?.own ?? true,
  lastActive: s.lastActive,
  messages: s.messages,
  pinned: s.pinned,
  unread: state().unread[s.id] ?? 0,
  helpers: state().helpers[s.id] ?? [],
  inbox: !!agentList().find((a) => a.id === agent)?.inbox && state().inboxes[agent] === s.id,
  ...(s.source ? { source: s.source } : {}),
});

/** Pinned first, then most recent activity. */
export const bySessionOrder = (a: SessionSummary, b: SessionSummary) => Number(b.pinned) - Number(a.pinned) || b.lastActive - a.lastActive;

async function listOn(agent: string): Promise<SessionSummary[]> {
  const out = (await convOf(agent).list(agent)).filter((s) => validSessionID(s.id));
  for (const s of out) setOwner(s.id, agent);
  return out.map((s) => toSummary(s, agent));
}

/** Conversation started elsewhere ("ext_…") -> the agent it lives on, and its summary (from the last listing). */
const foreignOwners = new Map<string, string>();
const foreignSummaries = new Map<string, SessionSummary>();
/** How long a listing waits for the conversations of other sources (the runtime goes on and caches them). */
const OTHER_WAIT_MS = 3_000;

/** A conversation of another source -> its summary; its unread count: the messages since it was last seen in Klatchly. */
function foreignSummary(c: RuntimeConversation, agent: string): SessionSummary | null {
  if (!RUNTIME_FOREIGN_ID.test(c.id) || !c.source || !SOURCE_NAME.test(c.source)) return null;
  const id = `ext_${c.id}`;
  const st = state();
  // First seen: read (no flood of old conversations).
  if (st.seen[id] === undefined) {
    st.seen[id] = c.messages;
    save();
  }
  const s: SessionSummary = {
    id,
    agent,
    title: c.title,
    preview: c.preview,
    own: false,
    lastActive: c.lastActive,
    messages: c.messages,
    pinned: false,
    unread: Math.min(Math.max(0, c.messages - st.seen[id]!), 999),
    helpers: [],
    inbox: false,
    source: c.source,
    readOnly: true,
  };
  foreignOwners.set(id, agent);
  foreignSummaries.set(id, s);
  return s;
}

/** Conversations of other sources of an agent (capability `otherSources`), [] when it has none or is slow. */
async function listOtherOn(agent: string): Promise<SessionSummary[]> {
  const rt = runtimeOf(agent);
  const conv = rt?.features.otherSources ? rt.conversations : undefined;
  if (!conv?.listOther) return [];
  let timer: NodeJS.Timeout | undefined;
  try {
    const list = await Promise.race([
      conv.listOther(agent),
      new Promise<null>((r) => {
        timer = setTimeout(() => r(null), OTHER_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    if (!list) log('agents', 'other sources: still listing', { agent });
    return (list ?? []).map((c) => foreignSummary(c, agent)).filter((s): s is SessionSummary => !!s);
  } catch (e) {
    log('agents', 'other sources not listed', { agent, status: upstreamStatus(e) });
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** Seen up to now (read): its unread count goes to 0. */
function markSeen(id: string, sync = true): void {
  const s = foreignSummaries.get(id);
  if (!s) return;
  const before = state().seen[id] ?? 0;
  const had = before < s.messages;
  // Never back: a listing answered from the runtime's cache may be older than one seen before.
  state().seen[id] = Math.max(before, s.messages);
  s.unread = 0;
  const keys = Object.keys(state().seen);
  // Kept bounded: the oldest marks go first (a conversation listed again starts read).
  if (keys.length > 2000) for (const k of keys.slice(0, keys.length - 2000)) delete state().seen[k];
  save();
  if (had && sync) syncRead(id, true);
}

/**
 * Conversations of every agent of the space that is up: Klatchly's, and those started elsewhere (read-only). Fails
 * only when no agent could be listed.
 */
export async function listSessions(): Promise<{ sessions: SessionSummary[]; down: string[] }> {
  const ids = new Set(spaceAgents().map((a) => a.id));
  const agents = (await agentsStatus()).filter((a) => ids.has(a.id));
  const down = agents.filter((a) => !a.up).map((a) => a.id);
  const up = agents.filter((a) => a.up);
  const [results, others] = await Promise.all([Promise.allSettled(up.map((a) => listOn(a.id))), Promise.all(up.map((a) => listOtherOn(a.id)))]);
  const sessions: SessionSummary[] = [];
  let failure: unknown = unavailable();
  let listed = 0;
  for (const r of results) {
    if (r.status === 'fulfilled') {
      listed++;
      sessions.push(...r.value);
    } else {
      failure = r.reason;
      log('agents', 'list failed on an agent', { status: upstreamStatus(r.reason) });
    }
  }
  if (!listed) throw failure;
  for (const o of others) sessions.push(...o);
  return { sessions: sessions.sort(bySessionOrder), down };
}

/** The agent a conversation of another source lives on: from the last listing, else a new one. */
async function foreignOwner(id: string): Promise<string | null> {
  if (!foreignOwners.has(id)) await listSessions();
  return foreignOwners.get(id) ?? null;
}

/** A runtime that may pause and resume its agent's tasks (capability `jobsControl`, with `jobs`). */
const controlsJobs = (rt: AgentRuntime | undefined): rt is AgentRuntime & Required<Pick<AgentRuntime, 'jobs' | 'pauseJob' | 'resumeJob'>> =>
  !!rt?.features.jobs && !!rt.features.jobsControl && !!rt.jobs && !!rt.pauseJob && !!rt.resumeJob;

export type SpaceJob = RuntimeJob & { agent: string; controllable: boolean };
const spaceJob = (j: RuntimeJob, agent: string, controllable: boolean): SpaceJob => ({ ...j, agent, controllable: controllable && j.state !== 'completed' });

/** The scheduled tasks of the space's agents that are up (capability `jobs`); `controllable`: pause / resume offered. */
export async function listJobs(): Promise<SpaceJob[]> {
  const ids = new Set(spaceAgents().map((a) => a.id));
  const agents = (await agentsStatus()).filter((a) => ids.has(a.id) && a.up);
  const lists = await Promise.all(
    agents.map(async (a) => {
      const rt = runtimeOf(a.id);
      if (!rt?.features.jobs || !rt.jobs) return [];
      try {
        const ctl = controlsJobs(rt);
        return (await rt.jobs(a.id)).map((j) => spaceJob(j, a.id, ctl));
      } catch (e) {
        log('agents', 'jobs not listed', { agent: a.id, status: upstreamStatus(e) });
        return [];
      }
    }),
  );
  return lists.flat().sort((x, y) => (y.lastRun ?? 0) - (x.lastRun ?? 0));
}

async function createSession(agent: string): Promise<SessionSummary> {
  const id = newSessionID();
  const s = await convOf(agent).create(agent, id);
  setOwner(id, agent);
  return toSummary(s, agent);
}

/** Agent a Klatchly conversation lives on: remembered, else looked up on every agent of the space that is up. */
export async function ownerOf(id: string): Promise<string | null> {
  const known = ownerKnown(id);
  if (known && agentList().some((a) => a.id === known)) return known;
  const ids = new Set(spaceAgents().map((a) => a.id));
  for (const a of await agentsStatus()) {
    if (!a.up || !ids.has(a.id)) continue;
    if (await convOf(a.id).get(a.id, id)) {
      setOwner(id, a.id);
      return a.id;
    }
  }
  return null;
}

const sessionExists = async (id: string, agent: string): Promise<boolean> => !!(await convOf(agent).get(agent, id));

// ── History, as the browser shows it ────────────────────────────────────────

/** A runtime's history line, or a message an agent posted itself (kept here). */
export type Item =
  | ConversationItem
  | { kind: 'inbound'; id: string; ts: number; text: string; actions?: InboxAction[]; chosen?: number; files?: InboxFile[] };

/** A posted message as the history shows it (its buttons, the one chosen, its files that are still kept). */
const inboundItem = (i: InboxItem): Item => ({
  kind: 'inbound',
  id: `in-${i.id}`,
  ts: i.ts,
  text: i.text,
  ...(i.actions?.length ? { actions: i.actions, ...(i.chosen !== undefined ? { chosen: i.chosen } : {}) } : {}),
  ...(i.files?.length ? { files: i.files } : {}),
});

// ── Runs ─────────────────────────────────────────────────────────────────────

/**
 * A question of the run (capability `clarify`): `waiting`, then `answered` (`answer`: the labels chosen or the text
 * written), `skipped`, or `closed` (no longer waits without an answer from here: expired, answered elsewhere, the run
 * ended).
 */
export interface Question {
  id: string;
  question: string;
  choices: RunClarifyChoice[];
  multiSelect: boolean;
  /** When it arrived, and how long the runtime waits (the browser shows the time left), or null. */
  at: number;
  timeoutS: number | null;
  state: 'waiting' | 'answered' | 'skipped' | 'closed';
  answer: { choices: string[] } | { text: string } | null;
}

export interface Approval {
  command: string;
  description: string;
  choices: string[];
  /** When it arrived (the browser shows the time left). */
  at: number;
}

export interface Snapshot {
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  text: string;
  /** `agents`: agents a tool call hands work to (group conversations). */
  tools: { name: string; state: 'running' | 'done' | 'failed'; agents?: string[] }[];
  approval: Approval | null;
  questions: Question[];
  error: string | null;
}

type Listener = (event: string, data: unknown) => void;

export interface Run extends Snapshot {
  key: string;
  sessionId: string;
  agent: string;
  handle: RuntimeRun | null;
  listeners: Set<Listener>;
  dropTimer?: NodeJS.Timeout;
  startedAt: number;
  /** Over: finished once (a stop of the space may end it before its stream does). */
  ended?: boolean;
  /** Answers being sent, by question id: the runtime may settle the question before its call returns. */
  answering: Map<string, RunClarifyAnswer>;
}

const runs = new Map<string, Run>();
const bySession = new Map<string, Run>();

const snapshot = (r: Run): Snapshot => ({
  status: r.status,
  text: r.text,
  tools: r.tools.map((t) => ({ ...t, ...(t.agents ? { agents: [...t.agents] } : {}) })),
  approval: r.approval,
  questions: r.questions.map((q) => ({ ...q })),
  error: r.error,
});
export const activeRunFor = (sessionId: string) => bySession.get(sessionId);

function send(r: Run, event: string, data: unknown) {
  for (const l of r.listeners) l(event, data);
}

/** One run event of the runtime (or of its questions) -> run state, browser event. Exported for tests. */
export function applyEvent(r: Run, ev: RunEvent | RunClarifyEvent): void {
  switch (ev.type) {
    case 'delta':
      if (!ev.delta) return;
      r.text += ev.delta;
      send(r, 'delta', { delta: ev.delta });
      return;
    case 'tool': {
      if (ev.state === 'running') r.tools.push(ev.agents?.length ? { name: ev.name, state: 'running', agents: [...ev.agents] } : { name: ev.name, state: 'running' });
      else {
        const t = [...r.tools].reverse().find((x) => x.name === ev.name && x.state === 'running');
        if (t) t.state = ev.state;
        else r.tools.push({ name: ev.name, state: ev.state });
      }
      send(r, 'tools', { tools: r.tools });
      return;
    }
    case 'approval':
      if (!ev.approval) {
        if (!r.approval) return;
        r.approval = null;
        send(r, 'approval', { approval: null });
        return;
      }
      r.approval = { command: ev.approval.command, description: ev.approval.description, choices: [...ev.approval.choices], at: Date.now() };
      send(r, 'approval', { approval: r.approval });
      emit({ type: 'agents.run', sessionId: r.sessionId, status: 'approval' });
      void notifyApproval(r);
      return;
    case 'clarify': {
      const c = ev.clarify;
      if (r.questions.some((q) => q.id === c.id) || r.questions.length >= MAX_QUESTIONS) return;
      r.questions.push({
        id: c.id,
        question: c.question.slice(0, CLARIFY_LIMITS.question),
        choices: c.choices.slice(0, CLARIFY_LIMITS.choices).map((x) => ({ label: x.label.slice(0, CLARIFY_LIMITS.choice), ...(x.recommended ? { recommended: true } : {}) })),
        multiSelect: c.multiSelect && c.choices.length > 0,
        at: Date.now(),
        timeoutS: c.timeoutS ?? null,
        state: 'waiting',
        answer: null,
      });
      send(r, 'questions', { questions: snapshot(r).questions });
      emit({ type: 'agents.run', sessionId: r.sessionId, status: 'question' });
      void notifyQuestion(r, c.id);
      return;
    }
    case 'clarified': {
      // A question whose answer is on its way is settled by that call's result (taken, or refused: 409), never here.
      const q = r.questions.find((x) => x.id === ev.id);
      if (!q || q.state !== 'waiting' || r.answering.has(q.id)) return;
      settleQuestion(r, q, null);
      return;
    }
    case 'text':
      if (ev.text.length >= r.text.length) r.text = ev.text.slice(0, 200_000);
      send(r, 'text', { text: r.text });
      return;
    case 'status':
      r.status = ev.status;
      return;
    case 'error':
      r.error = ev.message.slice(0, 300) || 'error';
      r.status = 'failed';
      return;
  }
}

/** A run keeps at most this many questions (Hermes asks at most 5 per clarify call). */
const MAX_QUESTIONS = 20;

/** The question no longer waits: answered with `answer` (null: closed without one from here). */
function settleQuestion(r: Run, q: Question, answer: RunClarifyAnswer | null): void {
  q.state = !answer ? 'closed' : 'skip' in answer ? 'skipped' : 'answered';
  q.answer = !answer || 'skip' in answer ? null : 'text' in answer ? { text: answer.text } : { choices: [...answer.choices] };
  send(r, 'questions', { questions: snapshot(r).questions });
}

/**
 * The browser's answer to a question ({id, choices} | {id, text} | {id, skip: true}) checked against it: choices
 * among those offered, all different, exactly one unless it is a multi-select; a text of at most CLARIFY_LIMITS.answer
 * characters, not blank (control characters but line breaks and tabs dropped). Null: not a valid answer. Exported for
 * tests.
 */
export function clarifyAnswer(q: Pick<Question, 'choices' | 'multiSelect'>, body: Record<string, unknown> | null): RunClarifyAnswer | null {
  if (!body || typeof body.id !== 'string') return null;
  const keys = Object.keys(body).filter((k) => k !== 'id');
  if (keys.length !== 1) return null;
  if (keys[0] === 'skip') return body.skip === true ? { skip: true } : null;
  if (keys[0] === 'text') {
    if (typeof body.text !== 'string') return null;
    const text = body.text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]+/g, ' ').trim();
    return text && [...text].length <= CLARIFY_LIMITS.answer ? { text } : null;
  }
  if (keys[0] !== 'choices' || !Array.isArray(body.choices)) return null;
  const list: unknown[] = body.choices;
  const offered = q.choices.map((c) => c.label);
  if (!list.length || (!q.multiSelect && list.length !== 1) || list.length > offered.length) return null;
  if (!list.every((c) => typeof c === 'string' && offered.includes(c)) || new Set(list).size !== list.length) return null;
  // In the order they are offered.
  return { choices: offered.filter((c) => list.includes(c)) };
}

function finish(r: Run, status?: Snapshot['status'], error?: string) {
  if (r.ended) return;
  r.ended = true;
  if (bySession.get(r.sessionId) === r) bySession.delete(r.sessionId);
  if (status) r.status = status;
  else if (r.status === 'running') r.status = 'completed';
  if (error && !r.error) r.error = error;
  r.approval = null;
  for (const q of r.questions) if (q.state === 'waiting') q.state = 'closed';
  send(r, 'end', snapshot(r));
  r.listeners.clear();
  emit({ type: 'agents.run', sessionId: r.sessionId, status: r.status });
  log('agents', 'run end', { status: r.status, ms: Date.now() - r.startedAt, chars: r.text.length, tools: r.tools.length });
  if (r.status === 'completed') {
    setLast(r.sessionId, r.text, false);
    bumpUnread(r.sessionId);
    void notifyReply(r);
  }
  r.dropTimer = setTimeout(() => runs.delete(r.key), RUN_KEEP_MS);
  r.dropTimer.unref?.();
}

export function startRun(sessionId: string, text: string, images: readonly string[], agent: string, helpers: readonly string[] = []): Run {
  const r: Run = {
    key: randomBytes(12).toString('hex'),
    sessionId,
    agent,
    handle: null,
    listeners: new Set(),
    startedAt: Date.now(),
    status: 'running',
    text: '',
    tools: [],
    approval: null,
    questions: [],
    answering: new Map(),
    error: null,
  };
  runs.set(r.key, r);
  bySession.set(sessionId, r);
  emit({ type: 'agents.run', sessionId, status: 'running' });
  void (async () => {
    try {
      r.handle = convOf(agent).send(agent, sessionId, { text, images }, { helpers });
      // Its questions arrive apart from its events (the run waits for the answer, its stream silent meanwhile).
      r.handle.onClarify?.((ev) => {
        if (!r.ended) applyEvent(r, ev);
      });
      for await (const ev of r.handle.events) {
        if (r.ended) break;
        applyEvent(r, ev);
      }
      finish(r);
    } catch (e) {
      log('agents', 'run error', { status: upstreamStatus(e), name: e instanceof Error ? e.name : 'unknown' });
      finish(r, 'failed', upstreamStatus(e) ? `upstream ${upstreamStatus(e)}` : 'stream');
    }
  })();
  return r;
}

// ── Push ─────────────────────────────────────────────────────────────────────

/** Markdown-ish text -> one line for a notification body. */
export function notificationText(s: string, max = 180): string {
  const flat = s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`#>]+/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The space's notifications (app paths; push.ts makes them absolute `navigate` URLs). Exported for tests. */
export function approvalPayload(key: string, sessionId: string, description: string | undefined, lang: string | undefined, label: string): Payload {
  const t = pick(agentsPushText, lang);
  return { title: t.approvalTitle(label), body: description ? t.approvalBody(label, description) : t.approvalTitle(label), tag: `agents-approval-${key}`, url: `/agents/${sessionId}`, ts: Date.now() };
}

/** A question of a run (one notification per run: a later question replaces it). */
export function questionPayload(key: string, sessionId: string, question: string, lang: string | undefined, label: string): Payload {
  const t = pick(agentsPushText, lang);
  const q = notificationText(question);
  return { title: t.questionTitle(label), body: q ? t.questionBody(label, q) : t.questionTitle(label), tag: `agents-question-${key}`, url: `/agents/${sessionId}`, ts: Date.now() };
}

export function replyPayload(sessionId: string, text: string, title: string): Payload | null {
  const body = notificationText(text);
  return body ? { title, body, tag: `agents-${sessionId}`, url: `/agents/${sessionId}`, ts: Date.now() } : null;
}

/** A posted message's notification; null for a `quiet` one (none). `normal`: silent where the device allows. */
export function inboundPayload(item: InboxItem): Payload | null {
  if (item.priority === 'quiet') return null;
  const title = labelOf(item.agent ?? mainAgent() ?? '');
  const body = notificationText(item.text) || (item.files?.length ? `📎 ${item.files.map((f) => f.name).join(', ')}` : '…');
  return {
    title,
    body: notificationText(body),
    tag: `agents-in-${item.id}`,
    url: item.sessionId ? `/agents/${item.sessionId}` : '/agents',
    ts: item.ts,
    ...(item.priority === 'normal' ? { silent: true } : {}),
  };
}

async function notifyApproval(r: Run) {
  if (!r.approval) return;
  const desc = r.approval.description;
  const res = await push((s) => (spaceViewedBy(s.sessionHash, agentsSpace.id) ? null : approvalPayload(r.key, r.sessionId, desc, s.lang, labelOf(r.agent))));
  log('agents', 'approval push', { sent: res.sent, skipped: res.skipped });
}

async function notifyQuestion(r: Run, id: string) {
  const q = r.questions.find((x) => x.id === id);
  if (!q) return;
  const res = await push((s) => (spaceViewedBy(s.sessionHash, agentsSpace.id) ? null : questionPayload(r.key, r.sessionId, q.question, s.lang, labelOf(r.agent))));
  log('agents', 'question push', { sent: res.sent, skipped: res.skipped });
}

async function notifyReply(r: Run) {
  const p = replyPayload(r.sessionId, r.text, labelOf(r.agent));
  if (!p) return;
  await push((s) => (spaceViewedBy(s.sessionHash, agentsSpace.id) ? null : p));
}

async function notifyInbound(item: InboxItem) {
  const p = inboundPayload(item);
  if (!p) return;
  const res = await push((s) => (spaceViewedBy(s.sessionHash, agentsSpace.id) ? null : p));
  log('agents', 'inbound push', { sent: res.sent, skipped: res.skipped, ...(p.silent ? { silent: true } : {}) });
}

// ── Helpers' late results (capability `helpers`) ─────────────────────────────

/** A helper's result that arrived after its lead's turn: the conversation's preview, unread, a push. */
export function receiveFollowUp(f: RuntimeFollowUp): void {
  if (!started || !validSessionID(f.conversation)) return;
  const head = f.results[0];
  const label = labelOf(head?.agent ?? f.agent);
  const text = f.results.map((x) => x.text).filter(Boolean).join('\n') || '…';
  setLast(f.conversation, `${label} : ${text}`, false);
  bumpUnread(f.conversation);
  emit({ type: 'agents.inbound', sessionId: f.conversation });
  const p = replyPayload(f.conversation, text, label);
  if (p) void push((s) => (spaceViewedBy(s.sessionHash, agentsSpace.id) ? null : { ...p, tag: `agents-helper-${f.key}` }));
}

// ── Inbound (agent -> Klatchly, capability `inbound`) ────────────────────────────

const PRIORITIES: readonly InboundPriority[] = ['urgent', 'normal', 'quiet'];
const FILE_TYPES: readonly string[] = INBOUND_LIMITS.attachmentTypes;
const FILE_ID = /^[0-9a-f]{32}$/;
const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The file that holds a posted file's content ({mime, data: base64}). */
const fileName = (id: string) => `agents-file-${id}.json`;
const FILE_NAME = /^agents-file-([0-9a-f]{32})\.json$/;
const FILE_MAX_JSON = Math.ceil((INBOUND_LIMITS.attachmentBytes * 4) / 3) + 1024;
/** A scheduled task's "nothing to say" (Hermes' cron convention): never shown, never pushed. */
const SILENT = /^\[SILENT\]/i;

/** Buttons within the bounds (plain one-line texts), or null when one is not. */
function checkActions(list: readonly unknown[]): InboxAction[] | null {
  if (list.length > INBOUND_LIMITS.actions) return null;
  const out: InboxAction[] = [];
  for (const a of list) {
    const o = a as { label?: unknown; reply?: unknown } | null;
    if (!o || typeof o.label !== 'string' || typeof o.reply !== 'string') return null;
    const label = o.label.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
    const reply = o.reply.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!label || !reply || [...label].length > INBOUND_LIMITS.actionLabel || [...reply].length > INBOUND_LIMITS.actionReply) return null;
    out.push({ label, reply });
  }
  return out;
}

/** The type a file's first bytes say, among those a posted file may be (null: none of them). */
export function sniffType(b: Uint8Array): string | null {
  const at = (sig: number[], off = 0) => b.length >= off + sig.length && sig.every((x, i) => b[off + i] === x);
  if (at([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (at([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (at([0x47, 0x49, 0x46, 0x38]) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'image/gif';
  if (at([0x52, 0x49, 0x46, 0x46]) && at([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  if (at([0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  return null;
}

/** Attachments within the bounds, each of the type it says (by its first bytes), or null. */
function checkAttachments(list: readonly InboundAttachment[]): InboundAttachment[] | null {
  if (list.length > INBOUND_LIMITS.attachments) return null;
  let total = 0;
  for (const a of list) {
    if (!a || !(a.data instanceof Uint8Array) || !a.data.length || !FILE_TYPES.includes(a.mime) || sniffType(a.data) !== a.mime) return null;
    if (typeof a.name !== 'string') return null;
    total += a.data.length;
  }
  return total <= INBOUND_LIMITS.attachmentBytes ? [...list] : null;
}

/**
 * A display name for a posted file: one line, no path, well-formed (a lone surrogate would make the
 * Content-Disposition header throw), at most INBOUND_LIMITS.attachmentName characters counted in code points, its
 * extension kept when cut; else "file".
 */
export function cleanFileName(n: string): string {
  const s = n
    .toWellFormed()
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/[\\/]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...s];
  const max = INBOUND_LIMITS.attachmentName;
  if (chars.length <= max) return s || 'file';
  const dot = s.lastIndexOf('.');
  const ext = dot > 0 && s.length - dot <= 10 ? [...s.slice(dot)] : [];
  return chars.slice(0, max - ext.length).join('').trimEnd() + ext.join('') || 'file';
}

/** Keeps a message's files (each in its own private file); what could not be written is left out (logged). */
function keepFiles(list: readonly InboundAttachment[]): InboxFile[] {
  const out: InboxFile[] = [];
  for (const a of list) {
    const id = randomBytes(16).toString('hex');
    try {
      writePrivateJson(fileName(id), { mime: a.mime, data: Buffer.from(a.data).toString('base64') }, { maxBytes: FILE_MAX_JSON });
      out.push({ id, name: cleanFileName(a.name), mime: a.mime, size: a.data.length });
    } catch {
      log('agents', 'inbound file not kept', { mime: a.mime, bytes: a.data.length });
    }
  }
  return out;
}

function dropFiles(i: InboxItem): void {
  for (const f of i.files ?? []) {
    try {
      removePrivate(fileName(f.id));
    } catch {
      // already gone
    }
  }
  delete i.files;
}

/**
 * Files kept within their bounds: older than FILE_KEEP_MS, or beyond MAX_FILES_BYTES / MAX_FILES (the oldest
 * first), they go (the message stays, without them). `orphans`: also the files no message names (a write that
 * outlived its message, e.g. a stop before the state was saved). Returns how many went.
 */
export function pruneFiles(now = Date.now(), orphans = false): number {
  const st = state();
  let bytes = 0;
  let count = 0;
  let dropped = 0;
  // Newest first: what is over the bounds is the oldest.
  for (const i of [...st.inbox].reverse()) {
    if (!i.files?.length) continue;
    const size = i.files.reduce((n, f) => n + f.size, 0);
    if (now - i.ts > FILE_KEEP_MS || bytes + size > MAX_FILES_BYTES || count + i.files.length > MAX_FILES) {
      dropped += i.files.length;
      dropFiles(i);
      continue;
    }
    bytes += size;
    count += i.files.length;
  }
  if (orphans) {
    const named = new Set(st.inbox.flatMap((i) => (i.files ?? []).map((f) => f.id)));
    try {
      for (const n of readdirSync(dirname(stateFile()))) {
        const m = FILE_NAME.exec(n);
        if (!m || named.has(m[1]!)) continue;
        try {
          removePrivate(n);
          dropped++;
        } catch {
          // left for the next start
        }
      }
    } catch {
      // no data folder yet
    }
  }
  if (dropped) {
    save();
    log('agents', 'inbound files pruned', { files: dropped });
  }
  return dropped;
}

/**
 * Pin and title an inbox conversation, each on its own: a title the runtime refuses (another conversation already
 * has it: Hermes answers 400 and then sets nothing else of the same request) must not cost the pin. Best effort.
 */
async function organizeInbox(agent: string, id: string, title: string | null): Promise<void> {
  const c = convOf(agent);
  if (!c.update) return;
  try {
    await c.update(agent, id, { pinned: true });
  } catch (e) {
    log('agents', 'inbox: not pinned', { agent, status: upstreamStatus(e) });
  }
  if (title === null) return;
  try {
    await c.update(agent, id, { title });
  } catch (e) {
    // Still usable untitled (e.g. the runtime refuses a title another conversation already has).
    log('agents', 'inbox: title not set', { agent, status: upstreamStatus(e) });
  }
}

/**
 * The inbox conversation of an agent: the remembered one if it still exists and is not archived (here or in the
 * runtime's own interface: nobody would see it), else a new pinned one. One found unpinned is pinned again (and given
 * its title when it has none): the inbox is the agent's pinned conversation.
 */
async function inboxSession(agent: string, title: string): Promise<string> {
  const cur = state().inboxes[agent];
  if (cur && ownerKnown(cur) === agent) {
    const found = await convOf(agent).get(agent, cur);
    if (found && !found.archived) {
      if (!found.pinned && runtimeOf(agent)?.features.organize) {
        await organizeInbox(agent, cur, found.title ? null : title);
        emit({ type: 'agents.run', sessionId: cur, status: 'updated' });
      }
      return cur;
    }
  }
  if (cur) forget(cur);
  const id = (await createSession(agent)).id;
  state().inboxes[agent] = id;
  save();
  await organizeInbox(agent, id, title);
  emit({ type: 'agents.run', sessionId: id, status: 'updated' });
  return id;
}

/**
 * A message an agent posted (already authenticated by its runtime) -> stored item; picks the conversation and
 * whether the runtime may mirror into it.
 */
export async function receiveInbound(m: InboundMessage): Promise<InboundResult> {
  const main = mainAgent();
  const entry = agentList().find((a) => a.id === m.agent);
  // The main agent always may post; another one only with an inbox. Its inbox conversation, if it has one.
  if (m.agent !== main && !entry?.inbox) return { ok: false, status: 403, error: 'unknown_agent' };
  const inboxTitle = entry?.inbox ?? null;
  const text = typeof m.text === 'string' ? m.text : '';
  if (text.length > MAX_TEXT) return { ok: false, status: 400, error: 'bad_request' };
  if (m.priority !== undefined && !PRIORITIES.includes(m.priority)) return { ok: false, status: 400, error: 'bad_priority' };
  const actions = m.actions?.length ? checkActions(m.actions) : [];
  if (!actions) return { ok: false, status: 400, error: 'bad_actions' };
  const attachments = m.attachments?.length ? checkAttachments(m.attachments) : [];
  if (!attachments) return { ok: false, status: 400, error: 'bad_attachments' };
  if (!text.trim() && !attachments.length) return { ok: false, status: 400, error: 'bad_request' };
  // A scheduled task with nothing to say: accepted, nothing kept or shown.
  if (SILENT.test(text.trim()) && !attachments.length) {
    log('agents', 'inbound silent', { agent: m.agent });
    return { ok: true, mirror: null };
  }
  const id = m.id ?? randomBytes(8).toString('hex');
  if (state().inbox.some((i) => i.id === id)) return { ok: true, duplicate: true, mirror: null };

  // Target: an explicit Klatchly conversation of the posting agent, else its inbox conversation (any agent with an
  // inbox, the main one too since agents 3.3), else (the main agent without one) the current one ("main") or a new
  // one. Never a conversation of another agent: the runtime mirrors into the conversation it is given, inside that
  // agent.
  let sessionId: string | null = null;
  try {
    const mine = (id: string) => (ownerKnown(id) ?? main) === m.agent;
    const chat = m.conversation;
    if (validSessionID(chat) && mine(chat) && (await sessionExists(chat, m.agent))) sessionId = chat;
    else if (inboxTitle) sessionId = await inboxSession(m.agent, inboxTitle);
    else if (state().main && mine(state().main!) && (await sessionExists(state().main!, m.agent))) sessionId = state().main!;
    else {
      sessionId = (await createSession(m.agent)).id;
      setMain(sessionId);
    }
  } catch (e) {
    log('agents', 'inbound: no session', { agent: m.agent, status: upstreamStatus(e) });
    sessionId = null;
  }
  const files = attachments.length ? keepFiles(attachments) : [];
  const item: InboxItem = {
    id,
    sessionId,
    text,
    ts: Date.now(),
    ...(m.agent !== main ? { agent: m.agent } : {}),
    ...(m.priority ? { priority: m.priority } : {}),
    ...(actions.length ? { actions } : {}),
    ...(files.length ? { files } : {}),
  };
  const inbox = state().inbox;
  inbox.push(item);
  if (inbox.length > MAX_INBOX) for (const old of inbox.splice(0, inbox.length - MAX_INBOX)) dropFiles(old);
  if (sessionId) {
    bumpUnread(sessionId);
    setLast(sessionId, text.trim() ? text : `📎 ${files.map((f) => f.name).join(', ')}`, false);
  }
  save();
  if (files.length) pruneFiles();
  emit({ type: 'agents.inbound', sessionId });
  void notifyInbound(item);
  // Mirror only between turns: a copy written in the middle of a turn would land inside it.
  const mirror = sessionId && !bySession.has(sessionId) ? sessionId : null;
  log('agents', 'inbound', {
    agent: m.agent,
    chars: text.length,
    mirror: !!mirror,
    ...(m.priority ? { priority: m.priority } : {}),
    ...(actions.length ? { actions: actions.length } : {}),
    ...(files.length ? { files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) } : {}),
  });
  return { ok: true, mirror };
}

// ── Browser routes (/api/agents/*, passkey session required) ────────────────

const chatLimiter = new RateLimiter(10 * 60 * 1000, 60, 100);
const small = bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });
const chatBody = bodyLimit({ maxSize: MAX_CHAT_BODY, onError: (c) => c.json({ error: 'too_large' }, 413) });
const IMAGE_URL = /^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

/** {text, images} from the browser -> a turn (text, data-URL images), or null. */
export function chatMessage(body: Record<string, unknown> | null): { text: string; images: string[] } | null {
  if (!body || Object.keys(body).some((k) => k !== 'text' && k !== 'images')) return null;
  const text = body.text === undefined ? '' : body.text;
  const images = body.images === undefined ? [] : body.images;
  if (typeof text !== 'string' || text.length > MAX_TEXT || !Array.isArray(images) || images.length > MAX_IMAGES) return null;
  for (const u of images) {
    const m = typeof u === 'string' ? IMAGE_URL.exec(u) : null;
    if (!m || Buffer.byteLength(m[2]!, 'base64') > MAX_IMAGE_BYTES) return null;
  }
  if (!text.trim() && !images.length) return null;
  return { text, images: images as string[] };
}

function upstreamFail(c: { json: (b: unknown, s: 502 | 503 | 404 | 409) => Response }, e: unknown, route: string) {
  const status = upstreamStatus(e);
  log('agents', 'upstream error', { route, status });
  if (status === 404) return c.json({ error: 'not_found' }, 404);
  if (status === 409) return c.json({ error: 'busy' }, 409);
  return c.json({ error: 'upstream' }, status === 503 ? 503 : 502);
}

export const spaceRoutes = new Hono<Env>();

// Mounted at /api/agents while the package is on and the space shows (paths below are relative to it). /status
// stays for clients of before the packages, which asked it whether to show the space.
spaceRoutes.get('/status', (c) => c.json({ enabled: true }));

/**
 * The agents of the space, with what the manifest says to show (colour, null: picked from the id; description by
 * language) and what their runtime can do there (`features`); `main`: the agent a new conversation is made with.
 */
spaceRoutes.get('/agents', async (c) => {
  const ids = new Set(spaceAgents().map((a) => a.id));
  const all = await agentsStatus();
  const m = manifestOf(all);
  return c.json({
    main: defaultAgent(),
    agents: all
      .filter((a) => ids.has(a.id))
      .map((a) => {
        const e = entryOf(m, a);
        const f = runtimeOf(a.id)?.features;
        return {
          name: a.id,
          label: a.label,
          description: e.description,
          color: e.color,
          helpers: f?.helpers ? a.helpers : [],
          available: a.up,
          features: { stop: !!f?.stop, images: !!f?.images, organize: !!f?.organize, helpers: !!f?.helpers, approvals: !!f?.approvals, clarify: !!f?.clarify, archive: !!f?.archive && !!f?.conversations, recover: !!f?.recover && !!f?.conversations },
        };
      }),
  });
});

spaceRoutes.get('/sessions', async (c) => {
  try {
    const { sessions, down } = await listSessions();
    const st = state();
    const mainId = mainAgent();
    const main = st.main && sessions.some((s) => s.id === st.main) ? st.main : (sessions.find((s) => s.agent === mainId && !s.inbox && !s.readOnly)?.id ?? null);
    const active = sessions.filter((s) => bySession.has(s.id)).map((s) => s.id);
    return c.json({ sessions, main, active, down });
  } catch (e) {
    return upstreamFail(c, e, 'GET /agents/sessions');
  }
});

spaceRoutes.post('/sessions', small, async (c) => {
  if (!chatLimiter.allow(clientIp(c))) return c.json({ error: 'rate_limited' }, 429);
  const body = await jsonObject(c);
  if (!body || Object.keys(body).some((k) => k !== 'agent')) return c.json({ error: 'bad_request' }, 400);
  const agent = await usableAgent(body.agent === undefined ? defaultAgent() : body.agent);
  if (!agent) return c.json({ error: 'unknown_agent' }, 400);
  try {
    const s = await createSession(agent);
    setMain(s.id);
    return c.json({ session: s });
  } catch (e) {
    return upstreamFail(c, e, 'POST /agents/sessions');
  }
});

/** Owner of a conversation named in the URL, or a response (404/503) to send instead. */
async function ownerFor(c: { json: (b: unknown, s: 502 | 503 | 404 | 409) => Response }, id: string, route: string): Promise<string | Response> {
  if (!validSessionID(id)) return c.json({ error: 'not_found' }, 404);
  try {
    const p = await ownerOf(id);
    return p ?? c.json({ error: 'not_found' }, 404);
  } catch (e) {
    return upstreamFail(c, e, route);
  }
}

/** What the browser may not do to a conversation started elsewhere: anything but read it. */
const readOnly = (c: { json: (b: unknown, s: 403) => Response }) => c.json({ error: 'read_only' }, 403);

spaceRoutes.get('/jobs', async (c) => c.json({ jobs: await listJobs() }));

// Pause / resume a scheduled task (capability jobsControl): {agent}, the agent whose listing has it. Nothing else of a
// task can be changed from here (no run, edit or removal). Logged without its name or id.
const jobLimiter = new RateLimiter(10 * 60 * 1000, 30, 60);
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
async function controlJob(c: Context<Env>, action: 'pause' | 'resume') {
  if (!jobLimiter.allow(clientIp(c))) return c.json({ error: 'rate_limited' }, 429);
  const id = c.req.param('id') ?? '';
  const body = await jsonObject(c);
  if (!body || Object.keys(body).some((k) => k !== 'agent') || typeof body.agent !== 'string' || !JOB_ID.test(id)) return c.json({ error: 'bad_request' }, 400);
  const agent = body.agent;
  if (!spaceAgents().some((a) => a.id === agent)) return c.json({ error: 'unknown_agent' }, 400);
  const rt = runtimeOf(agent);
  if (!controlsJobs(rt)) return c.json({ error: 'not_supported' }, 403);
  try {
    const listed = (await rt.jobs(agent)).find((j) => j.id === id);
    if (!listed || listed.state === 'completed') return c.json({ error: 'not_found' }, 404);
    const job = await (action === 'pause' ? rt.pauseJob(agent, id) : rt.resumeJob(agent, id));
    log('agents', 'job control', { agent, action, state: job.state });
    return c.json({ job: spaceJob(job, agent, true) });
  } catch (e) {
    log('agents', 'job control failed', { agent, action, status: upstreamStatus(e) });
    return upstreamFail(c, e, `POST /agents/jobs/:id/${action}`);
  }
}
spaceRoutes.post('/jobs/:id/pause', small, (c) => controlJob(c, 'pause'));
spaceRoutes.post('/jobs/:id/resume', small, (c) => controlJob(c, 'resume'));

spaceRoutes.get('/sessions/:id', async (c) => {
  const id = c.req.param('id');
  if (validForeignID(id)) {
    try {
      if (!(await foreignOwner(id))) return c.json({ error: 'not_found' }, 404);
    } catch (e) {
      return upstreamFail(c, e, 'GET /agents/sessions/:id');
    }
    return c.json({ session: foreignSummaries.get(id) });
  }
  const agent = await ownerFor(c, id, 'GET /agents/sessions/:id');
  if (agent instanceof Response) return agent;
  try {
    const s = await convOf(agent).get(agent, id);
    return s ? c.json({ session: toSummary(s, agent) }) : c.json({ error: 'not_found' }, 404);
  } catch (e) {
    return upstreamFail(c, e, 'GET /agents/sessions/:id');
  }
});

/** Rename / pin: {title?, pinned?}. A blank title gives the conversation back to its runtime's automatic title. */
export function sessionPatch(body: Record<string, unknown> | null): { title?: string; pinned?: boolean } | null {
  if (!body || !Object.keys(body).length || Object.keys(body).some((k) => k !== 'title' && k !== 'pinned')) return null;
  const out: { title?: string; pinned?: boolean } = {};
  if (body.title !== undefined) {
    if (typeof body.title !== 'string') return null;
    const t = body.title.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (t.length > MAX_TITLE) return null;
    out.title = t;
  }
  if (body.pinned !== undefined) {
    if (typeof body.pinned !== 'boolean') return null;
    out.pinned = body.pinned;
  }
  return out;
}

spaceRoutes.patch('/sessions/:id', small, async (c) => {
  const id = c.req.param('id');
  if (validForeignID(id)) return readOnly(c);
  const patch = sessionPatch(await jsonObject(c));
  if (!patch) return c.json({ error: 'bad_request' }, 400);
  const agent = await ownerFor(c, id, 'PATCH /agents/sessions/:id');
  if (agent instanceof Response) return agent;
  const conv = convOf(agent);
  if (!conv.update) return c.json({ error: 'unsupported' }, 409);
  try {
    const s = await conv.update(agent, id, patch);
    emit({ type: 'agents.run', sessionId: id, status: 'updated' });
    log('agents', 'session patch', { title: patch.title !== undefined, pinned: patch.pinned !== undefined });
    return c.json({ session: toSummary(s, agent) });
  } catch (e) {
    if (upstreamStatus(e) === 400) return c.json({ error: 'bad_request' }, 400);
    return upstreamFail(c, e, 'PATCH /agents/sessions/:id');
  }
});

// "Mark all as read" (the list's button): every conversation's unread count, or only one agent's (the list filtered).
spaceRoutes.post('/sessions/read', small, async (c) => {
  let agent: string | undefined;
  try {
    const b = (await c.req.json()) as unknown;
    if (b && typeof b === 'object' && !Array.isArray(b) && typeof (b as { agent?: unknown }).agent === 'string') agent = (b as { agent: string }).agent;
  } catch {
    // no body: every conversation
  }
  const st = state();
  const main = mainAgent();
  const ids = Object.keys(st.unread).filter((id) => !agent || (st.owners[id] ?? main) === agent);
  for (const id of ids) delete st.unread[id];
  if (ids.length) save();
  for (const id of ids) syncRead(id, true);
  // Conversations started elsewhere: seen up to now.
  const others = [...foreignSummaries.values()].filter((s) => s.unread > 0 && (!agent || s.agent === agent));
  for (const s of others) markSeen(s.id);
  log('agents', 'marked read', { conversations: ids.length + others.length, ...(agent ? { agent } : {}) });
  return c.json({ marked: ids.length + others.length });
});

spaceRoutes.delete('/sessions/:id', async (c) => {
  const id = c.req.param('id');
  if (validForeignID(id)) return readOnly(c);
  if (validSessionID(id) && bySession.has(id)) return c.json({ error: 'busy' }, 409);
  const agent = await ownerFor(c, id, 'DELETE /agents/sessions/:id');
  if (agent instanceof Response) return agent;
  try {
    await convOf(agent).remove(agent, id);
  } catch (e) {
    return upstreamFail(c, e, 'DELETE /agents/sessions/:id');
  }
  forget(id);
  return c.json({ ok: true });
});

// A conversation its runtime refuses every turn of, because it lost one (capability recover: Hermes restarted
// mid-turn and says `unknown_execution`): the lost turn given up so that the next one runs. No body. Answers
// {result: 'recovered' | 'not_needed'}; 403 not_supported without the capability; 409 while a turn runs here.
// Logged with the agent and the result, never the conversation.
spaceRoutes.post('/sessions/:id/recover', small, async (c) => {
  const id = c.req.param('id');
  if (validForeignID(id)) return readOnly(c);
  if (!validSessionID(id)) return c.json({ error: 'not_found' }, 404);
  if (!chatLimiter.allow(clientIp(c))) return c.json({ error: 'rate_limited' }, 429);
  if (bySession.has(id)) return c.json({ error: 'busy', run: bySession.get(id)!.key }, 409);
  const agent = await ownerFor(c, id, 'POST /agents/sessions/:id/recover');
  if (agent instanceof Response) return agent;
  const rt = runtimeOf(agent);
  const conv = rt?.features.recover ? rt.conversations : undefined;
  if (!conv?.recover) return c.json({ error: 'not_supported' }, 403);
  try {
    const result = await conv.recover(agent, id);
    log('agents', 'recover', { agent, result });
    return c.json({ result });
  } catch (e) {
    return upstreamFail(c, e, 'POST /agents/sessions/:id/recover');
  }
});

// ── Several conversations at once: archive or delete (the list's selection) ─────────────────────────────────

/** At most this many conversations per call. */
export const MAX_BULK = 100;
/** Conversations handled at once (each is one call to its runtime). */
const BULK_CONCURRENCY = 3;
const bulkLimiter = new RateLimiter(10 * 60 * 1000, 30, 60);
const bulkBody = bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });

export type BulkAction = 'archive' | 'delete';
/** {action, ids}: an action and 1 to MAX_BULK conversation ids (Klatchly's or of another source), each once; else null. */
export function bulkRequest(body: Record<string, unknown> | null): { action: BulkAction; ids: string[] } | null {
  if (!body || Object.keys(body).some((k) => k !== 'action' && k !== 'ids')) return null;
  if (body.action !== 'archive' && body.action !== 'delete') return null;
  const ids = body.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_BULK) return null;
  if (!ids.every((id) => validSessionID(id) || validForeignID(id))) return null;
  return { action: body.action, ids: [...new Set(ids as string[])] };
}

/** Why one conversation was not done: skipped (it cannot be, here), or failed (it may be retried). */
export type BulkSkip = 'read_only' | 'unsupported';
export type BulkFailure = 'busy' | 'not_found' | 'upstream';
export interface BulkResult {
  done: string[];
  skipped: { id: string; reason: BulkSkip }[];
  failed: { id: string; error: BulkFailure }[];
}

/** One conversation archived: its runtime keeps it, Klatchly stops counting it (unread, current, inbox). */
function archivedHere(id: string): void {
  const st = state();
  delete st.unread[id];
  if (st.main === id) delete st.main;
  for (const [p, s] of Object.entries(st.inboxes)) if (s === id) delete st.inboxes[p];
  save();
}

async function bulkOne(action: BulkAction, id: string): Promise<{ ok: true } | { skip: BulkSkip } | { fail: BulkFailure }> {
  // Started elsewhere: read-only here, whatever the action.
  if (validForeignID(id)) return { skip: 'read_only' };
  if (bySession.has(id)) return { fail: 'busy' };
  try {
    const agent = await ownerOf(id);
    if (!agent) return { fail: 'not_found' };
    const rt = runtimeOf(agent);
    const conv = rt?.conversations;
    if (!conv) return { fail: 'upstream' };
    if (action === 'archive') {
      if (!rt.features.archive || !conv.archive) return { skip: 'unsupported' };
      await conv.archive(agent, id);
      archivedHere(id);
    } else {
      await conv.remove(agent, id);
      forget(id);
    }
    return { ok: true };
  } catch (e) {
    const status = upstreamStatus(e);
    return { fail: status === 404 ? 'not_found' : status === 409 ? 'busy' : 'upstream' };
  }
}

/** The action on each conversation, BULK_CONCURRENCY at a time; every one answered, in the order asked. */
export async function runBulk(action: BulkAction, ids: readonly string[]): Promise<BulkResult> {
  const results = new Array<Awaited<ReturnType<typeof bulkOne>>>(ids.length);
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const i = next++;
      results[i] = await bulkOne(action, ids[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(BULK_CONCURRENCY, ids.length) }, worker));
  const out: BulkResult = { done: [], skipped: [], failed: [] };
  ids.forEach((id, i) => {
    const r = results[i]!;
    if ('ok' in r) out.done.push(id);
    else if ('skip' in r) out.skipped.push({ id, reason: r.skip });
    else out.failed.push({ id, error: r.fail });
  });
  return out;
}

// {action: 'archive' | 'delete', ids}: each conversation done, skipped (started elsewhere: read-only; its runtime
// cannot archive) or failed (busy, gone, the runtime's error), all answered with 200. Logged as counts, never ids.
spaceRoutes.post('/sessions/bulk', bulkBody, async (c) => {
  if (!bulkLimiter.allow(clientIp(c))) return c.json({ error: 'rate_limited' }, 429);
  const req = bulkRequest(await jsonObject(c));
  if (!req) return c.json({ error: 'bad_request' }, 400);
  const r = await runBulk(req.action, req.ids);
  if (r.done.length) emit({ type: 'agents.run', sessionId: null, status: 'updated' });
  log('agents', 'sessions bulk', { action: req.action, done: r.done.length, skipped: r.skipped.length, failed: r.failed.length });
  return c.json(r);
});

spaceRoutes.get('/sessions/:id/messages', async (c) => {
  const id = c.req.param('id');
  if (validForeignID(id)) {
    try {
      const agent = await foreignOwner(id);
      if (!agent) return c.json({ error: 'not_found' }, 404);
      const items: Item[] = await convOf(agent).history(agent, runtimeIdOf(id));
      items.sort((a, b) => a.ts - b.ts);
      // Opening it reads it.
      markSeen(id);
      const s = foreignSummaries.get(id);
      return c.json({ items, run: null, agent, helpers: [], readOnly: true, source: s?.source ?? null });
    } catch (e) {
      return upstreamFail(c, e, 'GET /agents/sessions/:id/messages');
    }
  }
  const agent = await ownerFor(c, id, 'GET /agents/sessions/:id/messages');
  if (agent instanceof Response) return agent;
  try {
    const items: Item[] = await convOf(agent).history(agent, id);
    // Messages with no conversation (none could be made) show in every conversation of the agent that posted them.
    const main = mainAgent();
    for (const i of state().inbox) if (i.sessionId === id || (i.sessionId === null && (i.agent ?? main) === agent)) items.push(inboundItem(i));
    items.sort((a, b) => a.ts - b.ts);
    const run = bySession.get(id);
    // Opening the conversation reads it.
    clearUnread(id);
    return c.json({ items, run: run ? run.key : null, agent, helpers: state().helpers[id] ?? [] });
  } catch (e) {
    return upstreamFail(c, e, 'GET /agents/sessions/:id/messages');
  }
});

spaceRoutes.post('/sessions/:id/messages', chatBody, async (c) => {
  const id = c.req.param('id');
  // Never into a conversation started elsewhere (its answer would not reach its app; "Continue in Klatchly" instead).
  if (validForeignID(id)) return readOnly(c);
  if (!validSessionID(id)) return c.json({ error: 'not_found' }, 404);
  if (!chatLimiter.allow(clientIp(c))) return c.json({ error: 'rate_limited' }, 429);
  const message = chatMessage(await jsonObject(c));
  if (message === null) return c.json({ error: 'bad_request' }, 400);
  if (bySession.has(id)) return c.json({ error: 'busy', run: bySession.get(id)!.key }, 409);
  const agent = await ownerFor(c, id, 'POST /agents/sessions/:id/messages');
  if (agent instanceof Response) return agent;
  const rt = runtimeOf(agent)!;
  // Pictures only for a runtime that takes them.
  if (message.images.length && !rt.features.images) return c.json({ error: 'bad_request' }, 400);
  try {
    if (!(await sessionExists(id, agent))) return c.json({ error: 'not_found' }, 404);
  } catch (e) {
    return upstreamFail(c, e, 'POST /agents/sessions/:id/messages');
  }
  const r = userTurn(id, agent, message.text, message.images);
  log('agents', 'run start', { images: message.images.length });
  return c.json({ run: r.key });
});

/** A turn the user starts in one of Klatchly's conversations (typed, or a posted message's button). */
function userTurn(id: string, agent: string, text: string, images: readonly string[]): Run {
  const rt = runtimeOf(agent)!;
  setMain(id);
  setLast(id, text.trim() ? text : '📷', true);
  // The helpers the lead may use (whether they answer now is the runtime's to check at the turn).
  const helpers = rt.features.helpers && rt.allowedHelpers ? (rt.allowedHelpers(agent, state().helpers[id] ?? [], () => true) ?? []) : [];
  return startRun(id, text, images, agent, helpers);
}

// A posted message's button: {index} of its actions. Its reply goes as the user's message into the conversation the
// message is in (the same turn as typing it), once: the choice is kept and shown, and any later tap is refused (409
// used). Logged without the texts.
spaceRoutes.post('/inbound/:id/action', small, async (c) => {
  const itemId = c.req.param('id');
  if (!chatLimiter.allow(clientIp(c))) return c.json({ error: 'rate_limited' }, 429);
  const body = await jsonObject(c);
  if (!body || Object.keys(body).some((k) => k !== 'index') || !Number.isSafeInteger(body.index)) return c.json({ error: 'bad_request' }, 400);
  const index = body.index as number;
  const item = ITEM_ID.test(itemId) ? state().inbox.find((i) => i.id === itemId) : undefined;
  if (!item) return c.json({ error: 'not_found' }, 404);
  const action = item.actions?.[index];
  if (!action || index < 0) return c.json({ error: 'bad_request' }, 400);
  if (item.chosen !== undefined) return c.json({ error: 'used', chosen: item.chosen }, 409);
  const id = item.sessionId;
  if (!id) return c.json({ error: 'not_found' }, 404);
  if (bySession.has(id)) return c.json({ error: 'busy', run: bySession.get(id)!.key }, 409);
  const agent = await ownerFor(c, id, 'POST /agents/inbound/:id/action');
  if (agent instanceof Response) return agent;
  try {
    if (!(await sessionExists(id, agent))) return c.json({ error: 'not_found' }, 404);
  } catch (e) {
    return upstreamFail(c, e, 'POST /agents/inbound/:id/action');
  }
  // Checked again after the waits: two taps at once start one turn.
  if (item.chosen !== undefined) return c.json({ error: 'used', chosen: item.chosen }, 409);
  if (bySession.has(id)) return c.json({ error: 'busy', run: bySession.get(id)!.key }, 409);
  item.chosen = index;
  save();
  const r = userTurn(id, agent, action.reply, []);
  emit({ type: 'agents.inbound', sessionId: id });
  log('agents', 'inbound action', { index });
  return c.json({ run: r.key, chosen: index });
});

// A posted file, to the signed-in user only (this router is behind the session), from its private file, as the type
// its first bytes were checked to be (nosniff): a picture inline, a PDF as a download (never rendered from the app's
// origin by the browser's own viewer). The app's CSP applies to it, as to every route of a space.
spaceRoutes.get('/files/:id', (c) => {
  const id = c.req.param('id');
  const meta = FILE_ID.test(id) ? state().inbox.flatMap((i) => i.files ?? []).find((f) => f.id === id) : undefined;
  if (!meta) return c.json({ error: 'not_found' }, 404);
  let stored: { mime: string; data: Buffer } | undefined;
  try {
    stored = readPrivateJson(
      fileName(id),
      (v) => {
        const o = v as { mime?: unknown; data?: unknown } | null;
        return o && o.mime === meta.mime && typeof o.data === 'string' ? { mime: o.mime, data: Buffer.from(o.data, 'base64') } : undefined;
      },
      { maxBytes: FILE_MAX_JSON },
    );
  } catch {
    stored = undefined;
  }
  if (!stored || sniffType(stored.data) !== meta.mime) {
    log('agents', 'inbound file unreadable');
    return c.json({ error: 'not_found' }, 404);
  }
  const h = new Headers({
    'Content-Type': meta.mime,
    'Content-Length': String(stored.data.length),
    'Content-Disposition': contentDisposition(meta.mime.startsWith('image/') ? 'inline' : 'attachment', meta.name),
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  return new Response(new Uint8Array(stored.data), { status: 200, headers: h });
});

/** PUT /agents/sessions/:id/helpers body -> wanted helper list, or null. */
export function helpersBody(body: Record<string, unknown> | null): string[] | null {
  if (!body || Object.keys(body).some((k) => k !== 'helpers') || !Array.isArray(body.helpers)) return null;
  if (body.helpers.length > 8 || !body.helpers.every(validAgentId)) return null;
  return [...new Set(body.helpers as string[])];
}

// Group conversations: helper agents of a conversation (stored here; given to the runtime at each turn).
spaceRoutes.put('/sessions/:id/helpers', small, async (c) => {
  const id = c.req.param('id');
  if (validForeignID(id)) return readOnly(c);
  const wanted = helpersBody(await jsonObject(c));
  if (!wanted) return c.json({ error: 'bad_request' }, 400);
  const agent = await ownerFor(c, id, 'PUT /agents/sessions/:id/helpers');
  if (agent instanceof Response) return agent;
  const rt = runtimeOf(agent)!;
  // Any helper the lead is configured for; whether it answers is checked at each turn.
  const helpers = rt.features.helpers && rt.allowedHelpers ? rt.allowedHelpers(agent, wanted, () => true) : wanted.length ? null : [];
  if (!helpers || helpers.length !== wanted.length) return c.json({ error: 'unknown_agent' }, 400);
  const st = state();
  if (helpers.length) st.helpers[id] = helpers;
  else delete st.helpers[id];
  save();
  emit({ type: 'agents.run', sessionId: id, status: 'updated' });
  log('agents', 'helpers set', { count: helpers.length });
  return c.json({ helpers });
});

// Live run: snapshot first, then events, until the run ends. Any device can attach, and re-attach.
spaceRoutes.get('/runs/:key/events', (c) => {
  const key = c.req.param('key');
  const r = RUN_KEY.test(key) ? runs.get(key) : undefined;
  if (!r) return c.json({ error: 'not_found' }, 404);
  c.header('Cache-Control', 'no-store');
  c.header('X-Accel-Buffering', 'no');
  return streamSSE(c, async (stream) => {
    let id = 0;
    const queue: { event: string; data: unknown }[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    const listener: Listener = (event, data) => {
      queue.push({ event, data });
      if (event === 'end') ended = true;
      wake?.();
    };
    stream.onAbort(() => {
      r.listeners.delete(listener);
      ended = true;
      wake?.();
    });
    await stream.writeSSE({ event: 'snapshot', data: JSON.stringify(snapshot(r)), id: String(id++) });
    if (r.status !== 'running') {
      await stream.writeSSE({ event: 'end', data: JSON.stringify(snapshot(r)), id: String(id++) });
      return;
    }
    r.listeners.add(listener);
    while (!stream.aborted) {
      while (queue.length) {
        const e = queue.shift()!;
        await stream.writeSSE({ event: e.event, data: JSON.stringify(e.data), id: String(id++) });
      }
      if (ended) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 15_000).unref?.();
      });
      wake = undefined;
      if (!queue.length && !ended) await stream.write(': keepalive\n\n');
    }
    r.listeners.delete(listener);
  });
});

spaceRoutes.post('/runs/:key/stop', small, async (c) => {
  const key = c.req.param('key');
  const r = RUN_KEY.test(key) ? runs.get(key) : undefined;
  if (!r) return c.json({ error: 'not_found' }, 404);
  if (r.status !== 'running') return c.json({ ok: true });
  if (!r.handle?.stop) return c.json({ error: 'unsupported' }, 409);
  try {
    await r.handle.stop();
    return c.json({ ok: true });
  } catch (e) {
    if (upstreamStatus(e) === 409) return c.json({ error: 'not_ready' }, 409);
    return upstreamFail(c, e, 'POST /agents/runs/:key/stop');
  }
});

// A question of the run: answered once (a choice, several for a multi-select, a text, or skipped).
const clarifyLimit = bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });
spaceRoutes.post('/runs/:key/clarify', clarifyLimit, async (c) => {
  const key = c.req.param('key');
  const r = RUN_KEY.test(key) ? runs.get(key) : undefined;
  if (!r) return c.json({ error: 'not_found' }, 404);
  const body = await jsonObject(c);
  if (!body || typeof body.id !== 'string') return c.json({ error: 'bad_request' }, 400);
  const q = r.questions.find((x) => x.id === body.id);
  if (!q) return c.json({ error: 'no_question' }, 409);
  const answer = clarifyAnswer(q, body);
  if (!answer) return c.json({ error: 'bad_request' }, 400);
  if (q.state !== 'waiting' || r.status !== 'running' || r.answering.has(q.id)) return c.json({ error: 'no_question' }, 409);
  if (!r.handle?.clarify) return c.json({ error: 'unsupported' }, 409);
  r.answering.set(q.id, answer);
  try {
    await r.handle.clarify(q.id, answer);
  } catch (e) {
    r.answering.delete(q.id);
    if (upstreamStatus(e) === 409) {
      if (q.state === 'waiting') settleQuestion(r, q, null);
      return c.json({ error: 'no_question' }, 409);
    }
    return upstreamFail(c, e, 'POST /agents/runs/:key/clarify');
  }
  r.answering.delete(q.id);
  log('agents', 'clarify', { kind: 'skip' in answer ? 'skip' : 'text' in answer ? 'text' : 'choices' });
  if (q.state === 'waiting') settleQuestion(r, q, answer);
  return c.json({ ok: true });
});

spaceRoutes.post('/runs/:key/approval', small, async (c) => {
  const key = c.req.param('key');
  const r = RUN_KEY.test(key) ? runs.get(key) : undefined;
  if (!r) return c.json({ error: 'not_found' }, 404);
  const body = await jsonObject(c);
  // Only "once" (Allow) and "deny" (Refuse): never widen an approval to the whole session or forever.
  if (!body || Object.keys(body).some((k) => k !== 'choice') || (body.choice !== 'once' && body.choice !== 'deny')) {
    return c.json({ error: 'bad_request' }, 400);
  }
  if (!r.approval || !r.handle?.approve) return c.json({ error: 'no_approval' }, 409);
  try {
    await r.handle.approve(body.choice as 'once' | 'deny');
  } catch (e) {
    if (upstreamStatus(e) === 409) return c.json({ error: 'no_approval' }, 409);
    return upstreamFail(c, e, 'POST /agents/runs/:key/approval');
  }
  log('agents', 'approval', { choice: body.choice as string });
  r.approval = null;
  send(r, 'approval', { approval: null });
  return c.json({ ok: true });
});
