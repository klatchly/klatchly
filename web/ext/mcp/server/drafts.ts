import { randomBytes } from 'node:crypto';
import { log, readPrivateJson, writePrivateJson } from '#core/sdk.js';
import type { DraftView } from '../shapes.js';

// Replies an agent proposes (draft_reply): kept until the owner opens or drops them, in mcp-drafts.json (0600: they
// hold message text). Never sent by Klatchly: opening one puts its text in the chat's composer.

const FILE = 'mcp-drafts.json';
export const MAX_DRAFTS = 50;
export const MAX_DRAFT_TEXT = 4000;
let drafts: DraftView[] | null = null;

function load(): DraftView[] {
  if (drafts) return drafts;
  try {
    const v = (readPrivateJson(FILE) ?? {}) as { drafts?: unknown };
    drafts = Array.isArray(v.drafts)
      ? (v.drafts as DraftView[]).filter((d) => d && typeof d.id === 'string' && typeof d.chatID === 'string' && typeof d.text === 'string' && typeof d.agent === 'string').slice(0, MAX_DRAFTS)
      : [];
  } catch {
    drafts = [];
  }
  return drafts;
}

function save(list: DraftView[]): void {
  writePrivateJson(FILE, { drafts: list });
  drafts = list;
}

export const listDrafts = (): DraftView[] => load();

export function addDraft(agent: string, chatID: string, chatTitle: string, text: string): DraftView {
  const d: DraftView = { id: `d-${randomBytes(4).toString('hex')}`, agent, chatID, chatTitle, text: text.slice(0, MAX_DRAFT_TEXT), createdAt: new Date().toISOString() };
  save([d, ...load()].slice(0, MAX_DRAFTS));
  log('mcp', 'draft kept', { agent, chat: chatID.slice(0, 6), chars: d.text.length });
  return d;
}

export function dropDraft(id: string): boolean {
  const list = load();
  if (!list.some((d) => d.id === id)) return false;
  save(list.filter((d) => d.id !== id));
  return true;
}

export function resetDrafts(): void {
  drafts = null;
}
