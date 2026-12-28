import type { ActivityItem } from '../shapes.js';

// What agents did, for Settings (the last ACTIVITY_MAX calls: agent, tool, chat id, outcome; never a text). In memory
// only: a restart starts afresh. The server's log has the same lines.

export const ACTIVITY_MAX = 200;
let items: ActivityItem[] = [];

export function note(agent: string, tool: string, ok: boolean, chatID?: string): void {
  items.unshift({ at: new Date().toISOString(), agent, tool, ok, ...(chatID ? { chatID } : {}) });
  if (items.length > ACTIVITY_MAX) items.length = ACTIVITY_MAX;
}

export const activity = (): ActivityItem[] => items;
export function resetActivity(): void {
  items = [];
}
