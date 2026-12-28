import type { PackageInfo, SpaceInfo } from '#core/extension.js';

// MCP for agents: agents (Claude, ChatGPT, Hermes, Cursor…) connect to Klatchly over the Model Context Protocol, each
// with its own view of the conversations (a profile: which connectors, networks, chats, and what it may do there),
// enforced by the server. Two ways in: a token made in Settings (an Authorization header), or OAuth 2.1 with a consent
// page where the agent's view is chosen (and changed by connecting again). What both halves share.

export const mcpPackage = {
  id: 'mcp',
  version: '1.5.0',
  // 2.2: the public API (ServerSpace.publicRoutes, oauth), ChatReader.searchMessages, ChatInfo.formatting. 2.3: the
  // protected resource metadata asked per path (one MCP address per profile). 2.6: its files through the sdk's
  // private files. 2.10: a message's id and its attachments described (ReadMessage.id, media), for get_media. 2.11:
  // ChatSources.searchChats. 2.21: ChatSender.edit / deleteMessage, for edit_message and delete_message.
  klatchly: '^2.21',
  // The app's own address (the core's KLATCHLY_ORIGIN): the MCP and OAuth addresses it gives out.
  config: ['KLATCHLY_ORIGIN'],
  // Profiles, token hashes, OAuth clients and connections, drafts, what each connection sent (ids and a text hash):
  // files of its own in the data volume.
  files: ['data'],
  order: 86,
} as const satisfies PackageInfo;

/** Its page: the OAuth consent (/mcp?client_id=…), without a sidebar button. */
export const mcpSpace = {
  id: 'mcp',
  path: '/mcp',
} as const satisfies SpaceInfo;

/** The module that reads chats for the agents (an 'events' augmentation: ChatReader and ChatActor). */
export const mcpReaderModule = { id: 'mcp-reader' } as const;

/** Its Settings page (/settings/ext/mcp/agents). */
export const MCP_SETTINGS = 'agents';
