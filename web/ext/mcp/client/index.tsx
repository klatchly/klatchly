import { definePackage, lazyChunk, space } from '../../../client/src/sdk';
import { launch, type McpLaunch } from '../locales/launch';
import { mcpPackage, mcpSpace } from '../package';

// MCP for agents' client half, on the launch path: the OAuth consent page (/mcp?response_type=code&client_id=…, no
// sidebar button) and Settings → Agents (MCP), both lazy from the Mcp chunk. The server's reader module
// (mcp-reader) has no client part.

const load = () => import('./Mcp');
const by = (f: (m: McpLaunch) => string) => Object.fromEntries(Object.entries(launch).map(([lang, m]) => [lang, f(m)]));

export default definePackage({
  ...mcpPackage,
  modules: [
    space({
      ...mcpSpace,
      label: by((m) => m.label),
      icon: McpIcon,
      List: lazyChunk(load, 'McpList'),
      Main: lazyChunk(load, 'McpMain'),
      button: false,
    }),
  ],
  settings: [{ id: 'agents', title: by((m) => m.settingsTitle), Body: lazyChunk(load, 'McpSettings'), icon: McpIcon }],
});

/** A plug: an agent connected. */
function McpIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path d="M9 3v4M15 3v4M6 7h12v4a6 6 0 0 1-12 0V7ZM12 17v4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
