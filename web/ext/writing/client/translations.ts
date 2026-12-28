import { useSyncExternalStore } from 'react';
import { HttpError } from '../../../client/src/sdk';
import type { Lang } from '../langs';
import { writingApi as api } from './api';
import { retryTarget } from './fliplang';

export type Target = Lang;
export interface Translation {
  target: Target;
  status: 'loading' | 'done' | 'error';
  text?: string;
  error?: 'failed' | 'tooLong' | 'noText' | 'tooLarge' | 'noImage';
  /** A picture's text (its attachment index): asked again the same way, shown under the picture. */
  image?: number;
}

// Translations of messages. A message's text translation is the back of its bubble (the core turns the card,
// extension.ts: MessageFlip): asked by a double-click / double-tap, the menu or the one-tap button, it shows once it
// arrives; turned back, the bubble shows the original again and the text stays here for this session (turned over
// again: at once). A picture's translation stays under the picture (one reads it next to the picture). The server
// keeps the translations shown (data/translations.json): a conversation loads its own on opening, so they come back
// after a reload and on other devices, turned over; turning one back makes the server forget it (as ✕ did).
// On the launch path (the core asks `useFace` of every bubble): no strings, no components.

let shown = new Map<string, Translation>();
/** The messages whose bubble shows (or waits for) its back. */
let back = new Set<string>();
const listeners = new Set<() => void>();
const k = (chatID: string, id: string) => `${chatID}\n${id}`;
const emit = () => listeners.forEach((l) => l());

function put(key: string, t: Translation | undefined) {
  shown = new Map(shown);
  if (t) shown.set(key, t);
  else shown.delete(key);
  emit();
}
function face(key: string, on: boolean) {
  if (back.has(key) === on) return;
  back = new Set(back);
  if (on) back.add(key);
  else back.delete(key);
  emit();
}

/** What a translation asked by a double-tap tries when the answer is the message itself (fliplang.ts). */
export interface Auto {
  original: string;
  readLangs: readonly Lang[];
}

/** Asks a message's translation into `target` and turns its bubble over once it arrives. Resolves with the outcome. */
export function translateMessage(chatID: string, id: string, target: Target, auto?: Auto): Promise<Translation | undefined> {
  const key = k(chatID, id);
  const cur = shown.get(key);
  if (cur?.target === target && cur.image === undefined && cur.status !== 'error') {
    // Here already: on its way, shown, or turned back earlier (turned over again, the server told to keep it).
    if (cur.status === 'done' && !back.has(key)) turnOverKept(chatID, id);
    else face(key, true);
    return Promise.resolve(cur);
  }
  face(key, true);
  put(key, { target, status: 'loading' });
  // Still the one asked (not replaced by a picture's translation or another language meanwhile).
  const same = () => shown.get(key)?.target === target && shown.get(key)?.image === undefined;
  return api.translate(chatID, id, target).then(
    (r) => {
      if (!same()) return undefined;
      const next = auto && retryTarget(auto.original, r.text, target, auto.readLangs);
      if (next && back.has(key)) return translateMessage(chatID, id, next);
      put(key, { target, status: 'done', text: r.text });
      // Turned back while it was on its way: the server forgets it again (it kept it when it answered).
      if (!back.has(key)) api.hideTranslation(chatID, id).catch(() => {});
      return shown.get(key);
    },
    (e) => {
      if (!same()) return undefined;
      put(key, { target, status: 'error', error: e instanceof HttpError && e.status === 413 ? 'tooLong' : 'failed' });
      return shown.get(key);
    },
  );
}

/** The text of a picture of the message (its attachment `index`), translated by a model that reads images. */
export function translateImage(chatID: string, id: string, index: number, target: Target): void {
  const key = k(chatID, id);
  const cur = shown.get(key);
  face(key, false);
  if (cur?.target === target && cur.image === index && cur.status !== 'error') return;
  put(key, { target, status: 'loading', image: index });
  const same = () => shown.get(key)?.target === target && shown.get(key)?.image === index;
  api.translateImage(chatID, id, index, target).then(
    (r) => same() && put(key, { target, status: 'done', text: r.text, image: index }),
    (e) => {
      const code = e instanceof HttpError ? e.code : undefined;
      const error = code === 'no_text' ? 'noText' : code === 'too_large' ? 'tooLarge' : code === 'no_image' ? 'noImage' : 'failed';
      if (same()) put(key, { target, status: 'error', image: index, error });
    },
  );
}

/** Turns the bubble back to the original: the text stays here, the server forgets it. */
export function turnBack(chatID: string, id: string): void {
  const key = k(chatID, id);
  if (!back.has(key)) return;
  face(key, false);
  if (shown.get(key)?.status === 'error') put(key, undefined);
  api.hideTranslation(chatID, id).catch(() => {});
}

/**
 * Turns the bubble over to a translation already here (turned back earlier in this session): at once, and asked
 * again so that the server keeps it (from its cache; a different answer replaces the text). False: none here.
 */
export function turnOverKept(chatID: string, id: string): boolean {
  const key = k(chatID, id);
  const cur = shown.get(key);
  if (!cur || cur.image !== undefined || cur.status !== 'done') return false;
  face(key, true);
  api.translate(chatID, id, cur.target).then(
    (r) => {
      const now = shown.get(key);
      if (now?.target === cur.target && now.image === undefined && now.text !== r.text) put(key, { ...now, text: r.text });
    },
    () => {},
  );
  return true;
}

/** A message's translation now (outside React). */
export const translationOf = (chatID: string, id: string): Translation | undefined => shown.get(k(chatID, id));

/** Whether the bubble shows its back or waits for it (the gesture then turns it back). */
export const onBack = (chatID: string, id: string) => back.has(k(chatID, id));

/** ✕ of a picture's translation or of a failed one: gone, here and on the server. */
export function hideTranslation(chatID: string, id: string): void {
  const key = k(chatID, id);
  face(key, false);
  put(key, undefined);
  api.hideTranslation(chatID, id).catch(() => {});
}

/** Translations the server kept for this chat (those not already here): texts turned over, pictures' under them. */
export function loadTranslations(chatID: string): void {
  api.translations(chatID).then(
    ({ items }) => {
      const missing = Object.entries(items).filter(([id]) => !shown.has(k(chatID, id)));
      if (!missing.length) return;
      shown = new Map(shown);
      back = new Set(back);
      for (const [id, t] of missing) {
        shown.set(k(chatID, id), { target: t.target, status: 'done', text: t.text, ...(t.image !== undefined ? { image: t.image } : {}) });
        if (t.image === undefined) back.add(k(chatID, id));
      }
      emit();
    },
    () => {},
  );
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

export function useTranslation(chatID: string, id: string): Translation | undefined {
  return useSyncExternalStore(subscribe, () => shown.get(k(chatID, id)));
}

export type Face = 'front' | 'busy' | 'back';

/** The face of a message's bubble: its back once its text translation is here, 'busy' while it is on its way. */
export function faceOf(chatID: string, id: string): Face {
  const key = k(chatID, id);
  const t = shown.get(key);
  if (!back.has(key) || !t || t.image !== undefined) return 'front';
  return t.status === 'done' ? 'back' : t.status === 'loading' ? 'busy' : 'front';
}

export function useFace(chatID: string, id: string): Face {
  return useSyncExternalStore(subscribe, () => faceOf(chatID, id));
}
