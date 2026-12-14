import { useQuery } from '@tanstack/react-query';
import { useLocation } from 'wouter';
import { request, useCatalog } from '../../../client/src/sdk';
import { beeperStatusText } from '../locales/index';
import type { Health, StatusReply } from '../shapes';

// What the launch path needs of Settings → Beeper: beeper-server's state (GET /api/beeper/status, asked again every
// 5 minutes and at each 'beeper.status' frame), the banner over the chat list while it needs the user, and the
// count on the Settings entry. The page itself is the Setup chunk.

export const statusKey = ['beeper', 'status'] as const;
export const SETTINGS_PATH = '/settings/ext/beeper/beeper';

export const fetchStatus = () => request<StatusReply>('GET', '/beeper/status');

/** `on`: the package is on (its banner and Settings entry only show then; off, nothing is asked). */
export function useBeeperStatus(on = true): StatusReply | undefined {
  return useQuery({ queryKey: statusKey, queryFn: fetchStatus, staleTime: 30_000, refetchInterval: 5 * 60_000, retry: 1, enabled: on }).data;
}

/** The states the banner and the badge speak of (syncing goes on by itself; a server down has the reconnecting dot too). */
const NEEDS_USER: ReadonlySet<Health> = new Set(['signed-out', 'token-rejected', 'needs-verification', 'needs-secrets', 'down']);

/** 1 while beeper-server needs the user (Settings → Beeper's count, a dot on the Settings button). */
export function useBeeperAttention(on = true): number {
  const s = useBeeperStatus(on);
  return s && (NEEDS_USER.has(s.state) || s.otherAccount) ? 1 : 0;
}

/** The connectors the banner explains while it shows (the core's "unavailable" notice leaves Beeper to it). */
export function useBeeperCovers(on: boolean): readonly string[] {
  return useBeeperAttention(on) && on ? COVERS : NO_COVER;
}
const COVERS: readonly string[] = ['beeper'];
const NO_COVER: readonly string[] = [];

/** The banner over the chat list: beeper-server signed out, waiting for verification, or signed in to another account. */
export function BeeperBanner() {
  const s = useBeeperStatus();
  const t = useCatalog(beeperStatusText).banner;
  const [, navigate] = useLocation();
  if (!s || (!NEEDS_USER.has(s.state) && !s.otherAccount)) return null;
  const urgent = !!s.otherAccount || s.state === 'signed-out' || s.state === 'token-rejected';
  const text = s.otherAccount ? t.otherAccount(s.otherAccount) : t[s.state as Exclude<Health, 'unknown' | 'ready' | 'syncing'>];
  const go = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    // As the Settings button opens it (from the list: Back and Close come back here).
    navigate(SETTINGS_PATH, { state: { fromList: true, from: location.pathname } });
  };
  return (
    <div className={`beeper-banner ${urgent ? 'urgent' : ''}`} role="alert" data-testid="beeper-banner" data-state={s.otherAccount ? 'other-account' : s.state}>
      <span className="beeper-banner-text">{text}</span>
      <a className="beeper-banner-fix" href={SETTINGS_PATH} onClick={go} data-testid="beeper-banner-fix">
        {s.action === 'sign-in' || s.action === 'verify' ? t.fix : t.open}
      </a>
    </div>
  );
}

/** Settings → Beeper's mark: a shield with a check (beeper-server's session and keys). */
export function BeeperSetupIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6l7-3z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
      <path d="M8.8 12.2l2.2 2.2 4.4-4.6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
