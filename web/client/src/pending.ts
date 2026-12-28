import { useSyncExternalStore } from 'react';
import type { Message } from './types';
import { looseText as loose, matchStored } from './outbox';

/**
 * Text compared loosely (outbox.ts looseText: plain text, Markdown marks dropped, composed). Declared here, where the
 * client SDK has always taken it from (sdk.ts).
 */
export const looseText = (s: string | undefined) => loose(s);

export interface OutgoingAttachment {
  name: string;
  mime: string;
  size: number;
  /** blob: URL for images, revoked when the entry goes away. */
  previewURL?: string;
  /** Voice message duration (seconds). */
  voice?: number;
}

export interface Outgoing {
  localId: string;
  chatID: string;
  text: string;
  attachment?: OutgoingAttachment;
  replyTo?: string;
  /** unknown: sent, but the server copy could not be confirmed in time (retry may duplicate). */
  status: 'pending' | 'failed' | 'unknown';
  pendingID?: string;
  createdAt: string;
  /** Our messages already stored when it was made (outbox.ts ownSince): never its copy. */
  before?: string[];
}

let items: Outgoing[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
let seq = 0;
/** Stored message IDs already taken by a message being sent: a later send of the same text never takes them. */
const claimed = new Set<string>();
const CLAIMED_KEPT = 200;
const claim = (id: string) => {
  claimed.delete(id);
  claimed.add(id);
  if (claimed.size > CLAIMED_KEPT) claimed.delete(claimed.values().next().value!);
};

export const outgoing = {
  add(chatID: string, text: string, extra?: { attachment?: OutgoingAttachment; replyTo?: string; before?: string[] }): Outgoing {
    const o: Outgoing = {
      localId: `local-${Date.now()}-${seq++}`,
      chatID,
      text,
      ...extra,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    items = [...items, o];
    emit();
    return o;
  },
  has(localId: string): boolean {
    return items.some((o) => o.localId === localId);
  },
  update(localId: string, patch: Partial<Outgoing>): void {
    items = items.map((o) => (o.localId === localId ? { ...o, ...patch } : o));
    emit();
  },
  remove(localId: string): void {
    const o = items.find((x) => x.localId === localId);
    if (!o) return;
    if (o.attachment?.previewURL) {
      const url = o.attachment.previewURL;
      // Let the real message's image load before dropping the preview.
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    }
    items = items.filter((x) => x.localId !== localId);
    emit();
  },
  /**
   * Stored messages of a chat arrived (a live event, a page loaded or reloaded, one looked up): drop each message
   * being sent whose stored copy is among them (outbox.ts matchStored). The local IDs dropped.
   */
  reconcile(chatID: string, messages: readonly Message[]): string[] {
    const mine = items.filter((o) => o.chatID === chatID);
    if (!mine.length) return [];
    const found = matchStored(mine, messages, claimed);
    if (!found.size) return [];
    for (const [localId, id] of found) {
      claim(id);
      outgoing.remove(localId);
    }
    return [...found.keys()];
  },
  /** A message being sent was found stored (looked up by its pending ID): dropped, its copy taken. */
  settle(localId: string, storedID: string): void {
    claim(storedID);
    outgoing.remove(localId);
  },
};

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useOutgoing(chatID: string): Outgoing[] {
  const all = useSyncExternalStore(subscribe, () => items);
  return all.filter((o) => o.chatID === chatID);
}
