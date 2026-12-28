// MCP for agents' strings on the launch path (client/index.tsx): the page's name (its space has no button: the OAuth
// consent page) and the title of its Settings page. By language code, English the fallback; fr has the keys of en.

export interface McpLaunch {
  /** The space's label (no sidebar button: it names the consent page). */
  label: string;
  /** Settings → Agents (MCP). */
  settingsTitle: string;
}

export const launch: Readonly<Record<string, McpLaunch>> = {
  en: { label: 'Connect an agent', settingsTitle: 'Agents (MCP)' },
  fr: { label: 'Connecter un agent', settingsTitle: 'Agents (MCP)' },
};
