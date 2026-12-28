import type { PackageInfo } from '#core/extension.js';

// Beeper: the Beeper Desktop API (beeper-server, a headless Beeper on the same compose network) as a connector like
// any other: the chats of Matrix room ids ('!…') and the accounts beeper-server lists. Both halves share this file:
// the package and how its chats are named. The core refuses to start without a connector (any one is enough).

export const beeperPackage = {
  id: 'beeper',
  version: '1.6.0',
  // 1.25: no default connector (owns, ownsAccount and longReactionKey declared; the client half's traits). 1.26: its
  // reads stop with the browser requests waiting on them (upstreamSignal). 2.1: its Matrix rooms in New chat, links and
  // the chat menu (ConnectorUI.newChat, links, chatActions). 2.4: beeper-server signed in again from the app (the
  // sdk's sign-in steps, the shell's banner: ClientPackage.Banner). 2.6: its token records, identity and health
  // read and written through the sdk's private files, the token file through readSecretFile.
  // 2.7: its accounts reconnected from Settings → Networks through their bridges (ConnectorShape.login), and the local
  // bridges' logins that need a sign-in on the accounts page (accountStatus). 2.8: a login whose long wait or form
  // meets a lost connection (beeper-server restarting) checked rather than failed at once (LoginSession.verifying).
  // 2.20: threads in Slack's chats and any whose network has threads but no replies (ConnectorShape.threads,
  // server/threads.ts).
  klatchly: '^2.20',
  // KLATCHLY_UPSTREAM (default http://beeper-server:23373) and KLATCHLY_TOKEN_FILE (default the beeper_token docker
  // secret) have defaults; the token file itself is checked by the module. KLATCHLY_BEEPER_INAPP_SETUP (default on;
  // 0 turns off the in-app sign-in and verification, Settings → Beeper then only shows the state).
  config: [],
  optionalConfig: ['KLATCHLY_UPSTREAM', 'KLATCHLY_TOKEN_FILE', 'KLATCHLY_BEEPER_INAPP_SETUP'],
  // Capabilities (1.16): beeper-server (KLATCHLY_UPSTREAM: its HTTP API, event stream and media), the token file
  // (KLATCHLY_TOKEN_FILE) and its own files in the data volume (the data token among them).
  network: ['KLATCHLY_UPSTREAM'],
  files: ['data', 'KLATCHLY_TOKEN_FILE'],
  // First of the connectors: lists merge in this order.
  order: 10,
} as const satisfies PackageInfo;

/** Chat ids: Matrix room ids, which all start with '!' (the core bounds their length and characters). */
export const isBeeperChatID = (id: string | undefined): id is string => !!id && id.startsWith('!');
