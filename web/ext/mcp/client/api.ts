import { qs, request } from '../../../client/src/sdk';
import type { ConsentInfo, McpState, PickChat, ProfileDraft, TokenView } from '../shapes';

// The package's calls: its own routes (server/routes.ts, with the session cookie).

export type ProfileBody = ProfileDraft;

export const mcpApi = {
  state: () => request<McpState>('GET', '/mcp/state'),
  chats: () => request<{ chats: PickChat[] }>('GET', '/mcp/chats'),
  createProfile: (p: ProfileBody) => request<McpState>('POST', '/mcp/profiles', p),
  updateProfile: (id: string, p: ProfileBody) => request<McpState>('PUT', `/mcp/profiles/${encodeURIComponent(id)}`, p),
  deleteProfile: (id: string) => request<McpState>('DELETE', `/mcp/profiles/${encodeURIComponent(id)}`),
  createToken: (name: string, profileID: string) => request<{ token: string; item: TokenView; state: McpState }>('POST', '/mcp/tokens', { name, profileID }),
  revokeToken: (id: string) => request<McpState>('DELETE', `/mcp/tokens/${encodeURIComponent(id)}`),
  updateGrant: (id: string, profileID: string) => request<McpState>('PUT', `/mcp/grants/${encodeURIComponent(id)}`, { profileID }),
  revokeGrant: (id: string) => request<McpState>('DELETE', `/mcp/grants/${encodeURIComponent(id)}`),
  forgetUnusedClients: () => request<McpState>('DELETE', '/mcp/clients'),
  dropDraft: (id: string) => request<McpState>('DELETE', `/mcp/drafts/${encodeURIComponent(id)}`),
  consent: (query: Record<string, string>) => request<ConsentInfo>('GET', `/mcp/consent${qs(query)}`),
  answer: (body: { query: Record<string, string>; name: string; profileID: string; allow: boolean; profile?: ProfileBody }) => request<{ redirect: string }>('POST', '/mcp/consent', body),
};

/** React Query keys of the package. */
export const keys = {
  state: ['mcp', 'state'] as const,
  chats: ['mcp', 'chats'] as const,
  consent: (q: string) => ['mcp', 'consent', q] as const,
};
