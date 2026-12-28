import type { Widen } from '#core/locales/en.js';

// MCP for agents' English strings: the reference. fr.ts must match its shape (ext/build.test.ts). Pure data. The
// strings shown before the package's chunk loads (the Settings entry, the page's name) are in launch.ts.

const plural = (n: number, one: string, other: string) => (new Intl.PluralRules('en').select(n) === 'one' ? one : other);

type ErrorCode =
  | 'bad_request'
  | 'too_many'
  | 'step_up'
  | 'rate_limited'
  | 'save_failed'
  | 'not_found'
  | 'in_use'
  | 'unknown_profile'
  | 'bad_slug'
  | 'slug_taken'
  | 'bound'
  | 'failed';

type ConsentError =
  | 'unsupported_response_type'
  | 'unknown_client'
  | 'bad_redirect'
  | 'pkce_required'
  | 'bad_state'
  | 'bad_resource'
  | 'invalid_scope'
  | 'unknown_profile'
  | 'step_up'
  | 'slug_taken'
  | 'profile_changed'
  | 'too_many'
  | 'bad_request'
  | 'save_failed'
  | 'failed';

const messages = {
  // Settings → Agents (MCP).
  settings: {
    intro: 'Let AI agents (Claude, ChatGPT, Cursor, Hermes…) read your conversations over MCP, each with its own view: a profile says which conversations it sees and what it may do there. Klatchly enforces it for every request.',
    endpointTitle: 'Address to give the agent',
    copy: 'Copy',
    copied: 'Copied.',
    copyFailed: 'Could not copy: select the text and copy it.',
    connectTitle: 'How to connect',
    connectOAuth: 'Claude (claude.ai, the desktop app), ChatGPT and other recent clients: add a custom connector with this address. You are sent here to sign in, name the agent and choose its profile. To add several connectors to one app, each with its own rules, give each one a profile’s own address (under Profiles); an address you make up the same way (…/api/public/mcp/a-name) lets you create its profile when you sign in.',
    connectToken: 'Claude Code, Cursor, Hermes and other tools that take a header: create a token below and give it as the Authorization header, with its profile’s own address (under Profiles). For Claude Code:',
    slugPlaceholder: '<profile-address>',

    profilesTitle: 'Profiles',
    profilesHint: 'A profile is a view of your conversations: an agent sees only what its profile includes.',
    noProfiles: 'No profile yet. Create one to connect an agent.',
    newProfile: 'New profile',
    edit: 'Edit',
    delete: 'Delete',
    deleteConfirm: (name: string) => `Delete the profile “${name}”?`,
    everything: 'All conversations',
    nothing: 'No conversation',
    chatsCount: (n: number) => plural(n, `${n} conversation`, `${n} conversations`),
    inView: (n: number) => `${plural(n, `${n} conversation`, `${n} conversations`)} in view now`,
    readOnly: 'read only',
    perm: { search: 'search', draft: 'propose replies', send: 'send' },

    editorNew: 'New profile',
    editorEdit: (name: string) => `Edit “${name}”`,
    nameLabel: 'Name',
    namePlaceholder: 'Avery',
    slugLabel: 'Its own MCP address',
    slugHint: 'Lower-case letters, digits and dashes (2 to 31). A connector added with this address gets this profile only.',
    slugInvalid: 'A lower-case letter first, then letters, digits or dashes (2 to 31 in all); not a reserved word (v1, oauth, api…).',
    slugTaken: 'Another profile has this address.',
    slugChanged: 'Connectors added with the old address stop working until they are added again with the new one.',
    allLabel: 'All conversations, of every connector',
    filtersTitle: 'Or only these (every filter you tick must match)',
    connectorsLabel: 'Connectors',
    networksLabel: 'Networks',
    typesLabel: 'Kind',
    single: 'One-to-one',
    group: 'Groups',
    chatsLabel: 'Conversations added (whatever the filters)',
    excludeLabel: 'Conversations left out (always)',
    search: 'Search conversations',
    add: 'Add',
    remove: 'Remove',
    noMatch: 'No conversation found.',
    chatsFailed: 'The conversations could not be loaded.',
    archivedLabel: 'Include archived conversations',
    sinceLabel: 'Only messages of the last … days',
    sincePlaceholder: 'all',
    permissionsTitle: 'What the agent may do',
    permRead: 'Read the conversations in view (always).',
    permSearch: 'Search messages',
    permDraft: 'Propose replies (they wait in Klatchly until you open and send them)',
    permSend: 'Send messages in your name, without asking (and edit or delete the ones it sent itself)',
    sendWarning: 'Messages are written by other people: one of them could try to steer the agent. Allow sending only to an agent you trust, on a narrow view. Sends are limited to 10 a minute and logged. It may also edit or delete, for everyone, the messages it sent itself, never yours or anyone else’s.',
    save: 'Save',
    saving: 'Saving…',
    cancel: 'Cancel',

    tokensTitle: 'Tokens',
    tokensHint: 'For tools configured with a header. A token is shown once; anyone who has it gets the profile’s view.',
    noTokens: 'No token yet.',
    tokenName: 'Agent name',
    tokenNamePlaceholder: 'Claude Code',
    profileLabel: 'Profile',
    create: 'Create a token',
    creating: 'Creating…',
    createdTitle: 'Your new token',
    createdHint: 'Copy it now: it will not be shown again.',
    copyHeader: 'Copy header value',
    copyCommand: 'Copy the command',
    hide: 'I copied it',
    revoke: 'Revoke',
    revokeConfirm: (name: string) => `Revoke “${name}”? The agent loses access at once.`,
    made: (when: string) => `made ${when}`,
    used: (when: string) => `last used ${when}`,
    neverUsed: 'never used',

    grantsTitle: 'Connected apps',
    grantsHint: 'Agents connected by signing in here (OAuth). Changing a profile applies from their next request.',
    noGrants: 'No app connected yet.',
    unusedClients: (n: number) => (n === 1 ? '1 app registered but never connected (forgotten after a day).' : `${n} apps registered but never connected (forgotten after a day).`),
    forgetUnused: 'Forget them',
    via: (client: string, host: string) => `${client} · returns to ${host}`,
    changeProfile: 'Profile',
    bound: (profile: string) => `${profile} · its own address`,
    boundHint: 'Connected with this profile’s own address: it keeps this profile. Edit the profile to change what it sees.',

    draftsTitle: 'Proposed replies',
    noDrafts: 'No reply waiting.',
    draftFrom: (agent: string, chat: string) => `${agent} → ${chat}`,
    open: 'Open in chat',
    drop: 'Delete',

    activityTitle: 'Recent activity',
    noActivity: 'Nothing yet.',
    failedCall: 'refused',
    activityHint: 'Since the last restart. The log keeps the same lines, never a message’s text.',

    error: {
      bad_request: 'Check the fields (a name of up to 40 characters).',
      too_many: 'The limit is reached: delete one first.',
      step_up: 'Confirm it is you first.',
      rate_limited: 'Too many attempts. Try again later.',
      save_failed: 'Could not save. Try again.',
      not_found: 'It is already gone.',
      in_use: 'A token or a connected app uses this profile: revoke it or move it to another profile first.',
      unknown_profile: 'Choose a profile.',
      bad_slug: 'This address cannot be used: a lower-case letter first, then letters, digits or dashes; not a reserved word.',
      slug_taken: 'Another profile has this address.',
      bound: 'This app was connected with its profile’s own address: it keeps that profile.',
      failed: 'Something went wrong. Try again.',
    } satisfies Record<ErrorCode, string>,
  },
  // The consent page (/mcp?response_type=code&client_id=…).
  consent: {
    title: 'Connect an agent',
    asks: 'An app asks to read your conversations:',
    untrusted: 'This name is chosen by the app itself.',
    returnsTo: (host: string) => `After your answer, you go back to ${host}.`,
    remote: 'Allow only if you started this connection yourself, from that site, just now.',
    local: 'It returns to an app on your device.',
    app: 'It opens the app on your device that claims this address.',
    appRemote: 'Allow only if you started this connection yourself, from that app, just now: any app can claim an address like this one.',
    nameLabel: 'Name this agent',
    profileLabel: 'What it may see and do',
    newProfile: 'New profile…',
    newTitle: 'A new profile for this agent',
    newHint: 'Allow creates it with the rules below (nothing in view and no permission until you choose), then connects the app with it. You can move the connection to another profile later in Settings.',
    slugTakenNew: 'Another profile already has this address name: choose another one, then answer again.',
    fixedHint: 'The app was given this profile’s own address: it connects with this profile.',
    summaryTitle: 'What this connection will see and do',
    sendDanger: 'This profile lets the agent send messages in your name, without asking you, and edit or delete the ones it sent. Messages written by other people could steer it into sending something you never meant. Allow only an agent you trust.',
    draftDanger: 'This profile lets the agent write replies in your conversations; they wait in Klatchly until you send them. Messages written by other people could steer what it writes: read each one before sending.',
    createTitle: 'A new profile for this address',
    createHint: (slug: string) => `No profile has the address “${slug}” yet. Allow creates it with the rules below (nothing in view and no permission until you choose), then connects the app with it.`,
    createAllow: 'Create and allow',
    allow: 'Allow',
    deny: 'Deny',
    working: 'One moment…',
    hint: 'The agent sees only the conversations of the profile you choose, and you can change it or revoke the access at any time in Settings → Agents (MCP).',
    hintBound: 'This connection keeps this profile: it cannot be moved to another one. You can edit the profile’s rules, or revoke the connection, at any time in Settings → Agents (MCP).',
    error: {
      unsupported_response_type: 'This request is not a valid sign-in request.',
      unknown_client: 'This app is unknown here (it may have registered too long ago). Start the connection again from the app.',
      bad_redirect: 'The address this app returns to is not one it registered.',
      pkce_required: 'This app does not use the required protection (PKCE S256).',
      bad_state: 'This request is not valid.',
      bad_resource: 'This request is for another server.',
      invalid_scope: 'This request asks for access Klatchly does not give.',
      unknown_profile: 'Choose a profile.',
      step_up: 'Confirm it is you first.',
      slug_taken: 'A profile with this address was just created: check what it allows above, then answer again.',
      profile_changed: 'The profile at this address changed since this page opened: check what it allows above, then answer again.',
      too_many: 'The profile limit is reached: delete one in Settings first.',
      bad_request: 'Check the fields (a name of up to 40 characters).',
      save_failed: 'Could not save. Try again.',
      failed: 'Something went wrong. Try again.',
    } satisfies Record<ConsentError, string>,
  },
};

export type McpMessages = Widen<typeof messages>;
export default messages satisfies McpMessages;

/** The package's name and one-line description (Settings → Extensions; read by the server half). */
export const about = {
  name: 'MCP for agents',
  description: 'AI agents read your conversations over MCP, each with its own view and permissions.',
};
export type McpAbout = Widen<typeof about>;
