// What Settings → Beeper and the banner read from the package's routes (server/setup.ts, server/health.ts): shared by
// both halves, types only.

/** beeper-server's state as Klatchly sees it (server/health.ts). */
export type Health = 'unknown' | 'ready' | 'syncing' | 'needs-verification' | 'needs-secrets' | 'signed-out' | 'token-rejected' | 'down';

/** GET /api/beeper/status. */
export interface StatusReply {
  state: Health;
  /** Since when (ISO). */
  since: string;
  userID?: string;
  deviceID?: string;
  /** Where the token in use is from: the data volume (signed in here, or cli.js beeper signin --data), or the token file. */
  tokenSource: 'data' | 'secret' | null;
  /** What to do: sign in here, verify, wait, look at beeper-server, or use the terminal. */
  action: 'sign-in' | 'verify' | 'wait' | 'check-server' | 'terminal' | null;
  /** The account a sign-in is expected to use (the one last seen ready). */
  expectedUserID?: string;
  /** beeper-server was signed in here to ANOTHER account: its token waits aside, never used by the app. */
  otherAccount?: string;
  /** Whether signing in and verifying from the app are on (KLATCHLY_BEEPER_INAPP_SETUP). */
  inAppSetup: boolean;
}

/** One verification under way (GET /v1/app/setup/verifications, as the browser gets it). */
export interface VerificationView {
  id: string;
  direction: string;
  state: string;
  /** Only these actions are accepted (accept, cancel, sas.start, sas.confirm). */
  availableActions: string[];
  emojis?: string;
  decimals?: string;
  otherDevice?: { id: string; name?: string };
  error?: string;
}

/**
 * GET /api/beeper/setup/lost-bridges: the local bridges (on beeper-server itself, e.g. local-signal) that lost their
 * account, as after beeper-server signed in again as a new device; reconnected from Settings → Networks.
 */
export interface LostBridgesReply {
  bridges: { id: string; name: string; type?: string }[];
}

/** GET /api/beeper/setup: checked now. */
export interface SetupView extends StatusReply {
  /** beeper-server's own setup state (null: not known). */
  setupState: string | null;
  e2ee?: { verified: boolean; crossSigning: boolean; secretStorage: boolean; keyBackup: boolean; firstSyncDone: boolean; secrets: Record<string, boolean> };
  /** Only while a device is to be verified (never once ready). */
  verifications: VerificationView[];
  /** This session's sign-in, under way. */
  flow?: { step: 'email' | 'code'; email?: string; codesLeft: number };
  version?: string;
}

/** What a code step answers once accepted. */
export interface SignedInReply {
  userID: string;
  deviceID: string;
  state: string;
  /** False: another account than the expected one, its token kept aside (never used by the app). */
  activated: boolean;
}

/** The setup states where a device is verified. */
export const VERIFY_STATES: readonly string[] = ['needs-cross-signing-setup', 'needs-verification', 'needs-secrets'];
