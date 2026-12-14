import { useSyncExternalStore } from 'react';

// The connectors that could not answer the last read of the whole chat list (the server's `unavailable`: relay.ts
// listPage): the list shows the others' chats, and a notice says which source is missing (ChatList, Conversation).
// Each read of the whole list's top replaces it, so the notice goes once the source answers again; filtered reads and
// searches only add to it (2026-11-27: Beeper down hid Zalo).

const EMPTY: readonly string[] = [];
let down: readonly string[] = EMPTY;
const listeners = new Set<() => void>();

/**
 * What a merged read's first page said. `whole`: the whole chat list's top, which asks every source (absent or empty:
 * every source answered, the notice goes); otherwise a read that asks only some (a network filter, a search, another
 * inbox): the sources it names are added, none is cleared (the next read of the whole list's top says).
 */
export function noteUnavailable(ids: readonly string[] | undefined, whole = true): void {
  const named = ids?.length ? ids : EMPTY;
  if (!whole && !named.length) return;
  const all = whole ? named : [...down, ...named];
  const next = all.length ? [...new Set(all)].sort() : EMPTY;
  if (next.join('\n') === down.join('\n')) return;
  down = next;
  listeners.forEach((l) => l());
}

export const unavailableNow = (): readonly string[] => down;

export function useUnavailable(): readonly string[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => down,
  );
}
