import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { keys } from './cache';
import { chatConnector, connectorName } from './connectors';
import { useT } from './i18n';
import { useCoveredSources } from './registry';
import { useUnavailable } from './sourcestate';

// The sources the chat list misses now (sourcestate.ts: one down never hides the others' chats, 2026-11-27): said
// above the list, and in a conversation of such a source (its cached copy is shown), without blocking anything.

// While a source is missing, the whole list's top is read again this often (besides its live feed's 'ready').
const SOURCES_RETRY_MS = 30_000;

/** Reads the whole chat list's top again every SOURCES_RETRY_MS while a source is missing: the notice goes once it answers. */
function useSourcesRetry(down: readonly string[]): void {
  const qc = useQueryClient();
  useEffect(() => {
    if (!down.length) return;
    // The unfiltered list itself (it says which sources answered: endpoints.ts), whatever view is on screen.
    const timer = window.setInterval(() => void qc.refetchQueries({ queryKey: keys.chats, exact: true, type: 'all' }, { cancelRefetch: false }), SOURCES_RETRY_MS);
    return () => window.clearInterval(timer);
  }, [down, qc]);
}

/**
 * Above the chat list: every source missing now, but those a package's banner already explains (signed out…:
 * ClientPackage.useCoveredSources), which are still read again.
 */
export function SourcesNotice() {
  const t = useT();
  const down = useUnavailable();
  const covered = useCoveredSources();
  useSourcesRetry(down);
  const shown = down.filter((id) => !covered.includes(id));
  if (!shown.length) return null;
  return (
    <div className="sources-notice" role="status" data-testid="sources-unavailable" data-sources={shown.join(' ')}>
      {t.list.sourcesUnavailable(shown.map(connectorName))}
    </div>
  );
}

/** Under a conversation's header: its own source, when it is missing (what is shown is the cached copy). */
export function ChatSourceNotice({ chatID }: { chatID: string }) {
  const t = useT();
  const down = useUnavailable();
  useSourcesRetry(down);
  const source = chatConnector(chatID)?.id;
  if (!source || !down.includes(source)) return null;
  return (
    <div className="sources-notice" role="status" data-testid="chat-source-unavailable" data-source={source}>
      {t.list.sourcesUnavailable([connectorName(source)])}
    </div>
  );
}
