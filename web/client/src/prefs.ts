import { useQuery, type QueryClient } from '@tanstack/react-query';
import { api } from './endpoints';
import type { Prefs } from '../../server/prefkeys';

// The owner's preferences that follow them on every device (server/prefs.ts): read once and kept a few minutes,
// changed in Settings → General or by a one-time dialog (the oversized photos one), every view updated by the reply.

export const prefsKey = ['prefs'] as const;
const STALE = 60_000;

export const usePrefs = () => useQuery({ queryKey: prefsKey, queryFn: api.prefs, staleTime: STALE });

/** The preferences now (cached, else fetched); none when the server cannot be reached (every default then). */
export async function prefsNow(qc: QueryClient): Promise<Prefs> {
  try {
    return await qc.fetchQuery({ queryKey: prefsKey, queryFn: api.prefs, staleTime: STALE });
  } catch {
    return {};
  }
}

/** Changes some preferences; the reply updates every view. */
export async function setPrefs(qc: QueryClient, change: Prefs): Promise<void> {
  qc.setQueryData(prefsKey, await api.setPrefs(change));
}
