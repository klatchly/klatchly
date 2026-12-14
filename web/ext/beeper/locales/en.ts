import type { Widen } from '#core/locales/en.js';

// Beeper's English strings: the reference. Their shape is `BeeperLocale` (index.ts); every other locale file of the
// package must match it (a language missing there falls back to English). Pure data, like the core catalogs.

/** The package's name and one-line description (Settings → Extensions; the server's). */
export const about = {
  name: 'Beeper (Desktop API)',
  description: 'Your chats through the Beeper Desktop API (Beeper Server or the Desktop app): the default source.',
};
export type BeeperAbout = Widen<typeof about>;

/**
 * What is particular to discreet reading here (Settings → Discreet reading, at the foot of its accounts: the
 * connector's receipts.note). True whatever the switch says: the page itself says what the switch does now.
 */
export const discreetNote =
  'Read discreetly, a chat stays unread in Beeper’s other apps. Replying marks all their earlier messages as read.';

/** Joining and leaving Matrix rooms with the Beeper account (New chat, a room's link in a message, the chat menu). */
export const matrix = {
  /** New chat, on the Beeper account: the entry, then its form. */
  joinOpen: 'Join a Matrix room',
  joinField: 'Room address or matrix.to link',
  joinPlaceholder: '#room:server or a matrix.to link',
  join: 'Join',
  joining: 'Joining…',
  joinHint: 'You join with your Beeper account: the room’s members see it. A room you join starts muted.',
  badTarget: 'Not a room address. Use #room:server, !id:server or a matrix.to link.',
  notReady: 'Joined. The room shows in your chats in a moment.',
  errForbidden: 'This room is invite-only, or you are banned from it.',
  errNotFound: 'No room has this address.',
  errRate: 'Too many attempts. Try again in a few minutes.',
  errUnavailable: 'This Beeper server does not let Klatchly join rooms. Join from a Beeper app instead: the room then shows here.',
  errRefused: 'The server refused to join this room.',
  errGeneric: 'Could not join the room. Try again.',
  /** A matrix.to link to a room, clicked in a message. */
  linkTitle: 'Matrix room',
  linkBody: (room: string) => `Join ${room} with your Beeper account? Its members will see you joined. It starts muted.`,
  /** A link to a bare room id (!…): the id itself is shown below, small. */
  linkBodyId: 'Join this Matrix room with your Beeper account? Its members will see you joined. It starts muted.',
  linkChecking: 'Checking…',
  linkBrowser: 'Open in browser',
  /** The chat menu of a room of the Beeper account. */
  leave: 'Leave room',
  leaveTitle: (title: string) => `Leave ${title}?`,
  leaveBody: 'You leave this Matrix room for all your devices. To come back, you join it again (or someone invites you).',
  leaving: 'Leaving…',
  left: 'Room left',
  errLeave: 'Could not leave the room. Try again.',
  errLeaveUnavailable: 'This Beeper server does not let Klatchly leave rooms. Leave from a Beeper app instead.',
};
export type BeeperMatrix = Widen<typeof matrix>;

/**
 * beeper-server's own state (server/health.ts): the shell's banner, Settings → Beeper's entry, and the notifications
 * the server sends (in each device's language).
 */
export const status = {
  settingsTitle: 'Beeper',
  /** The banner over the chat list, with a link to Settings → Beeper. */
  banner: {
    'signed-out': 'Beeper is signed out: no new messages arrive.',
    'token-rejected': 'Beeper does not accept Klatchly’s token any more.',
    'needs-verification': 'Waiting for device verification.',
    'needs-secrets': 'Beeper needs its encryption keys (verification).',
    down: 'beeper-server cannot be reached.',
    otherAccount: (user: string) => `beeper-server is now signed in to a DIFFERENT account (${user}): fix it from the terminal (docs).`,
    fix: 'Fix',
    open: 'Open',
  },
  push: {
    title: 'Klatchly · Beeper',
    unwell: {
      'signed-out': 'Beeper is signed out: no new messages arrive. Sign it in again in Settings → Beeper.',
      'token-rejected': 'Beeper refuses Klatchly’s token: messages no longer arrive. See Settings → Beeper.',
      'needs-verification': 'Beeper is waiting for its device to be verified. Open Settings → Beeper.',
      'needs-secrets': 'Beeper needs its encryption keys: verify it in Settings → Beeper.',
      down: 'beeper-server has not answered for a few minutes.',
    },
    reminderPrefix: 'Still: ',
    recovered: 'Beeper is back to normal.',
    signedIn: (user: string, device: string) => `Beeper was signed in from Klatchly (${user}, device ${device}). Not you? Check Settings → Beeper.`,
    otherAccount: (user: string) => `beeper-server was signed in to a DIFFERENT account (${user}). Klatchly does not use it: fix it from the terminal.`,
    unexpectedAccount: (user: string, expected: string) =>
      `Klatchly now reads beeper-server as ${user}, not the expected ${expected}. If that is your choice, confirm it from the terminal (cli.js beeper reset-identity).`,
  },
};
export type BeeperStatus = Widen<typeof status>;
