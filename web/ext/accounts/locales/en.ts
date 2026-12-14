import type { Widen } from '#core/locales/en.js';

// The accounts package's English catalog: the reference. Its shape defines `AccountsMessages`; every other locale
// file of the package must match it (a language missing here falls back to English). Pure data, like the core
// catalogs. The sidebar button's labels are not here: they show at launch, before the package's chunk (launch.ts).

const plural = (n: number, one: string, other: string) => (new Intl.PluralRules('en').select(n) === 'one' ? one : other);

const messages = {
  title: 'Accounts and networks',
  subtitle: 'Every messaging account Klatchly reaches',
  refresh: 'Refresh',
  unavailable: 'The accounts cannot be read right now.',
  empty: 'No account is connected.',
  notFound: 'This account is not connected any more.',
  allNetworks: 'All networks',
  summary: (n: number) => plural(n, `${n} account`, `${n} accounts`),
  troubleCount: (n: number) => plural(n, `${n} needs attention`, `${n} need attention`),
  allFine: 'All connected',
  needsAttention: 'Needs attention',
  others: 'Accounts',
  /** Account.status in plain words. */
  status: {
    connected: 'Connected',
    connecting: 'Connecting',
    backfilling: 'Syncing history',
    connection_required: 'Sign-in needed',
    reconnect_required: 'Reconnect needed',
    attention_required: 'Needs attention',
    disconnected: 'Disconnected',
    disabled: 'Turned off',
    unknown: 'Status unknown',
    missing: 'No longer listed',
  },
  stuck: 'Connecting for a long time',
  since: (when: string) => `since ${when}`,
  sinceNote: 'As noticed by Klatchly: the network does not say when it changed.',
  /** What to do when an account is in trouble: Klatchly cannot reconnect it. `where`: its source's name. */
  hint: (where: string) => `Klatchly cannot reconnect an account: reconnect it in ${where}.`,
  hintAnywhere: 'Klatchly cannot reconnect an account: reconnect it where it is connected.',
  /** The same, when its source can sign it in again from here (Reconnect). */
  hintReconnect: (where: string) => `Use Reconnect below, or reconnect it in ${where}.`,
  /** A source that did not answer: its accounts are missing from the list. */
  qr: {
    show: 'Show the sign-in QR code',
    hide: 'Hide the QR code',
    alt: 'Sign-in QR code',
    howTo: 'In the network’s app on your phone, open its QR code scanner and scan this code, then confirm on the phone.',
    generating: 'Preparing the QR code…',
    scanned: 'Code scanned: confirm the sign-in on your phone.',
    loggedIn: 'Signed in. The session is back.',
    confirming: 'Code accepted: checking the sign-in with the bridge…',
    expired: 'This QR code expired: a new one is coming.',
    declined: 'Sign-in declined on the phone: a new QR code is coming.',
    none: 'No QR code waiting right now: the bridge is not waiting for a QR sign-in.',
    failed: 'The QR code could not be read.',
  },
  sourceDown: (name: string) => `${name} does not answer: its accounts are missing here.`,
  sourceUnnamed: 'A chat source',
  /** An account whose source does not answer: it may still be connected. */
  accountSourceDown: 'The source of this account does not answer: its state cannot be read right now.',
  provider: {
    cloud: 'Beeper Cloud',
    local: 'On the Beeper device',
    'self-hosted': 'Self-hosted bridge',
    'platform-sdk': 'Platform bridge',
  },
  chats: (n: number) => plural(n, `${n} chat`, `${n} chats`),
  groups: (n: number) => plural(n, `${n} group`, `${n} groups`),
  unread: (n: number) => `${n} unread`,
  lowPriority: (n: number) => `${n} low priority`,
  archived: (n: number) => `${n} archived`,
  muted: (n: number) => `${n} muted`,
  lastActivity: (when: string) => `last activity ${when}`,
  noActivity: 'no activity yet',
  partial: 'Counted on the most recent chats only: the real figures may be higher.',
  uncounted: 'Some networks could not be counted just now: their figures will show once they answer.',
  identity: 'Account',
  name: 'Name',
  handle: 'Handle',
  phone: 'Phone',
  email: 'Email',
  network: 'Network',
  runsOn: 'Runs on',
  figures: 'Chats',
  capabilities: 'What this network supports',
  noCapabilities: 'The network does not say what it allows for this account.',
  supported: 'Supported',
  notSupported: 'Not supported',
  /** Capabilities in plain words. */
  cap: {
    reply: 'Replies to a message',
    edit: 'Editing sent messages',
    delete: 'Deleting sent messages',
    reaction: 'Reactions',
    thread: 'Threads',
    poll: 'Polls',
    locationMessage: 'Sharing a location',
    readReceipts: 'Read receipts',
    typingNotifications: 'Typing indicator',
    archive: 'Archiving chats',
    markAsUnread: 'Marking a chat unread',
    deleteChat: 'Deleting a chat',
    disappearingTimer: 'Disappearing messages',
    attachments: 'Attachments',
    maxTextLength: 'Message length',
  },
  kinds: {
    image: 'photos',
    video: 'videos',
    audio: 'audio',
    voice: 'voice messages',
    file: 'files',
    sticker: 'stickers',
    gif: 'GIFs',
  },
  upTo: (size: string) => `up to ${size}`,
  maxChars: (n: string) => `up to ${n} characters`,
  recent: 'Recent chats',
  noRecent: 'No chat on this account yet.',
  untitled: 'Untitled chat',
  group: 'Group',
  readOnly: 'Nothing on this page changes your accounts, except Reconnect and a network’s own settings on its page.',
  /** A connector's own setup (credentials, sign-in) on its account's page. */
  setupTitle: 'Settings',
  setUp: (name: string) => `Set up ${name}`,
  hideSetup: 'Hide the settings',
  notConnected: 'Not connected',
  /** An account its source no longer lists (missing): how long, where it ran, what to do. */
  missingFor: (days: number) => (days < 1 ? 'No longer listed since today' : plural(days, `No longer listed for ${days} day`, `No longer listed for ${days} days`)),
  bridgeKind: { local: 'local bridge', 'self-hosted': 'self-hosted bridge', cloud: 'Beeper Cloud', 'platform-sdk': 'platform bridge' } as Record<string, string>,
  missingHint: (where: string) => `${where} no longer lists this account: its session was lost. Reconnect it, or forget it if you removed it on purpose.`,
  missingNoReconnect: (where: string) => `${where} no longer lists this account: its session was lost. Reconnect it where it lives, or forget it.`,
  reconnect: 'Reconnect',
  /** "Add a network": what the sources can connect from here. */
  add: {
    open: 'Add a network…',
    title: 'Add or reconnect a network',
    note: 'Networks your sources can connect from here (a QR code or a code for your phone). The others sign in through a browser: connect them in a Beeper app.',
    none: 'No source can connect a network from here.',
    connect: 'Connect',
    elsewhere: 'In the Beeper app',
    connected: (n: number) => plural(n, `${n} account`, `${n} accounts`),
  },
  forget: 'Forget',
  forgetNote: 'Only Klatchly’s card goes: nothing changes on the network.',
  /** Reconnecting an account, step by step (a QR code to scan, a code to type, a form). */
  login: {
    title: (name: string) => `Reconnect ${name}`,
    stepUp: 'Confirm with your passkey to reconnect a network.',
    start: 'Show the code',
    starting: 'Asking the bridge for a sign-in…',
    qrAlt: 'Sign-in QR code',
    scan: 'Scan this code with the network’s app on your phone (its linked devices).',
    code: 'Type this code in the network’s app on your phone.',
    emoji: 'Compare the emojis shown on your phone, then confirm there.',
    waiting: 'Waiting for your phone…',
    expiresIn: (s: number) => `Expires in about ${s} s`,
    expired: 'This code expired before it was scanned.',
    newCode: 'New code',
    failed: 'The sign-in failed.',
    retry: 'Try again',
    cookies: 'This network signs in through a browser, which Klatchly cannot show: reconnect it in a Beeper app (desktop or phone). It shows here once connected.',
    unavailable: 'This network cannot be reconnected from here right now: reconnect it in a Beeper app.',
    complete: (name: string) => `${name} reconnected.`,
    completeNote: 'Its chats come back as the bridge syncs them (a few minutes).',
    cancel: 'Cancel',
    close: 'Close',
    submit: 'Continue',
    rateLimited: 'Too many attempts: try again in a few minutes.',
    notStarted: 'The sign-in could not be started.',
    refused: 'The network refused this value: check it and try again.',
    gone: 'This sign-in is over: start again.',
    verifying: 'Checking the connection…',
    verifyingNote: 'The server stopped answering for a moment (it may be restarting): checking whether the sign-in went through.',
    unknownOutcome: 'The server restarted during the sign-in and its result is unknown: check the networks list (Settings → Networks), or try again.',
  },
};

export type AccountsMessages = Widen<typeof messages>;

/** What the devices are told (the server's Web Push), by language. `net`: the network, with its bridge when local. */
export const push = {
  title: 'Networks',
  missing: (net: string) => `${net} is no longer listed: its session was lost. Reconnect it in Settings → Networks.`,
  trouble: (net: string) => `${net} needs attention: reconnect it in Settings → Networks.`,
  reminder: 'Still: ',
  recovered: (net: string) => `${net} is back.`,
  reconnected: (net: string) => `${net} reconnected.`,
  local: (net: string) => `${net} (local bridge)`,
};
export type AccountsPush = Widen<typeof push>;
export default messages satisfies AccountsMessages;

/** The package's name and one-line description (Settings → Extensions; the server's). */
export const about = {
  name: 'Accounts and networks',
  description: 'Every messaging account of your chat sources at a glance: status, figures, recent chats; reconnect a network that was lost.',
};
export type AccountsAbout = Widen<typeof about>;
