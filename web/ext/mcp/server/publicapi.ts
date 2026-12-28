import { Hono, type Context } from 'hono';
import { clientIp, jsonObject, log, type Env } from '#core/sdk.js';
import { limits, networkKey } from './limits.js';
import { handle, PROTOCOLS } from './mcp.js';
import { configuredOrigin, ISSUER_PATH, MCP_PATH, register, revoke, token } from './oauth.js';
import { agentOf, profileBySlug, type Agent } from './store.js';
import { slugOK } from '../shapes.js';

// The package's public API, at /api/public/mcp/ (ServerSpace.publicRoutes: no session, no cookie read, 64 KB at most,
// 404 while the package is off). Callers are MCP clients and OAuth clients, from anywhere (a desktop app, claude.ai's
// servers, a browser-based client): no cookie is involved, so every answer carries `Access-Control-Allow-Origin: *`.
//   POST /v1               the MCP endpoint (Streamable HTTP, JSON answers): Authorization: Bearer <token>;
//   POST /<slug>           a profile's own MCP address: the same, for an agent of that profile only (a token or a
//                          connection of another profile is refused there like a bad token: an address never widens);
//   POST /oauth/register   RFC 7591 dynamic client registration (JSON);
//   POST /oauth/token      the token endpoint (form fields): authorization_code with PKCE, refresh_token;
//   POST /oauth/revoke     RFC 7009 (form fields).

/** The app's configured address (KLATCHLY_ORIGIN), never the request's Host. */
export const origin = configuredOrigin;

/**
 * Where an MCP client learns how to sign in (RFC 9728), in the 401's WWW-Authenticate header: the metadata of the
 * address it called (the generic endpoint, or a profile's address).
 */
export const resourceMetadataURL = (slug?: string): string => `${origin()}/.well-known/oauth-protected-resource${slug ? `${ISSUER_PATH}/${slug}` : MCP_PATH}`;

const CORS_HEADERS = 'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID';

/**
 * A request without a valid token: 401 with the header that starts OAuth discovery, rationed per address (a ban
 * rule in front, such as CrowdSec's, may ban an address after more than 5 POSTs answered 401 in 10 s): past the ration, 429 (with the same header).
 */
function unauthorized(c: Context<Env>, given: boolean, slug?: string): Response {
  c.header('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadataURL(slug)}"${given ? ', error="invalid_token"' : ''}`);
  // The ration is per address only (limits.ts); the 429 still names the metadata, so a client that reads the header
  // there can go on with discovery (the well-known addresses are not rationed).
  if (!limits.unauthorized.allow(clientIp(c))) {
    c.header('Retry-After', '60');
    return c.json({ error: 'rate_limited' }, 429);
  }
  return c.json({ error: given ? 'invalid_token' : 'unauthorized' }, 401);
}

/** The route pattern of a profile's address (its form; reserved words are refused in the handler). */
const SLUG_ROUTE = '[a-z][a-z0-9-]{1,30}';

const notAllowed = (c: Context<Env>) => {
  c.header('Allow', 'POST, OPTIONS');
  return c.json({ error: 'method_not_allowed' }, 405);
};

const rpcError = (code: number, message: string) => ({ jsonrpc: '2.0', id: null, error: { code, message } });

/** The form fields of an OAuth request (application/x-www-form-urlencoded; JSON tolerated), strings only. */
async function fields(c: Context<Env>): Promise<Record<string, string> | null> {
  const type = (c.req.header('content-type') ?? '').toLowerCase();
  let raw: Record<string, unknown> | null = null;
  if (type.startsWith('application/x-www-form-urlencoded')) {
    try {
      raw = Object.fromEntries(new URLSearchParams(await c.req.text()));
    } catch {
      return null;
    }
  } else if (type.startsWith('application/json')) raw = await jsonObject(c);
  if (!raw) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && v.length <= 2000) out[k] = v;
  return out;
}

const oauthError = (c: Context<Env>, status: 400 | 401 | 429, error: string, description?: string) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ error, ...(description ? { error_description: description } : {}) }, status);
};

/** An MCP request from an agent already known (its token checked, and its address if it called a profile's). */
async function serve(c: Context<Env>, agent: Agent): Promise<Response> {
  if (!limits.calls.allow(`${agent.kind}:${agent.id}`)) {
    c.header('Retry-After', '60');
    return c.json(rpcError(-32000, 'Too many requests'), 429);
  }
  const version = c.req.header('mcp-protocol-version');
  if (version && !PROTOCOLS.includes(version)) return c.json(rpcError(-32600, `Unsupported protocol version ${version.slice(0, 20)}`), 400);
  if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) return c.json(rpcError(-32700, 'Content-Type application/json expected'), 415);
  let body: unknown;
  try {
    body = JSON.parse(await c.req.text());
  } catch {
    return c.json(rpcError(-32700, 'Parse error'), 400);
  }
  if (Array.isArray(body)) {
    if (!body.length || body.length > 20) return c.json(rpcError(-32600, 'Invalid request'), 400);
    const out: unknown[] = [];
    // Each message of a batch counts as a call (the first was counted above): past the limit, the rest are
    // answered with an error each, the batch itself still answered.
    for (const [i, m] of body.entries()) {
      if (i > 0 && !limits.calls.allow(`${agent.kind}:${agent.id}`)) {
        const id = m && typeof m === 'object' && !Array.isArray(m) ? (m as { id?: unknown }).id : undefined;
        if (typeof id === 'string' || typeof id === 'number') out.push({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Too many requests' } });
        continue;
      }
      const r = await handle(agent, m);
      if (r !== null) out.push(r);
    }
    return out.length ? c.json(out) : c.body(null, 202);
  }
  const r = await handle(agent, body);
  return r === null ? c.body(null, 202) : c.json(r);
}

export const publicRoutes = new Hono<Env>()
  .use('*', async (c, next) => {
    await next();
    c.header('Access-Control-Allow-Origin', '*');
    c.header('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id, Retry-After');
  })
  .options('*', (c) => {
    c.header('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
    c.header('Access-Control-Allow-Headers', CORS_HEADERS);
    c.header('Access-Control-Max-Age', '86400');
    return c.body(null, 204);
  })
  // ── MCP ──
  .post('/v1', async (c) => {
    const header = c.req.header('authorization');
    const agent = agentOf(header);
    if (!agent) return unauthorized(c, !!header);
    return serve(c, agent);
  })
  // No server-initiated stream and no session to end (stateless, JSON answers only).
  .on(['GET', 'DELETE'], '/v1', notAllowed)
  // A profile's own address. An unknown one (an address the owner made up when adding the connector, no profile yet)
  // answers like a bad token: 401 with that address's metadata, so the client starts OAuth and the consent page can
  // offer to make the profile; rationed per address as every 401. Nothing is made here.
  .post(`/:slug{${SLUG_ROUTE}}`, async (c) => {
    const slug = c.req.param('slug');
    const header = c.req.header('authorization');
    if (!slugOK(slug)) return c.json({ error: 'not_found' }, 404);
    const p = profileBySlug(slug);
    const agent = agentOf(header);
    // Another profile's token or connection is refused here exactly like a bad one (never widened, nothing said).
    if (!agent || !p || agent.profile.id !== p.id) return unauthorized(c, !!header, slug);
    return serve(c, agent);
  })
  .on(['GET', 'DELETE'], `/:slug{${SLUG_ROUTE}}`, notAllowed)
  // ── OAuth ──
  .post('/oauth/register', async (c) => {
    if (!limits.register.allow(networkKey(clientIp(c)))) return oauthError(c, 429, 'temporarily_unavailable', 'too many registrations');
    let r: ReturnType<typeof register>;
    try {
      r = register(await jsonObject(c));
    } catch {
      log('mcp', 'state not saved');
      return oauthError(c, 400, 'temporarily_unavailable');
    }
    if (!r.ok) return oauthError(c, 400, r.error, r.description);
    c.header('Cache-Control', 'no-store');
    return c.json(r.body, 201);
  })
  .post('/oauth/token', async (c) => {
    if (!limits.token.allow(clientIp(c))) return oauthError(c, 429, 'temporarily_unavailable', 'too many requests');
    const f = await fields(c);
    if (!f) return oauthError(c, 400, 'invalid_request', 'form fields expected');
    let r: ReturnType<typeof token>;
    try {
      r = token(f);
    } catch {
      log('mcp', 'state not saved');
      return oauthError(c, 400, 'temporarily_unavailable');
    }
    if (!r.ok) return oauthError(c, r.status, r.error, r.description);
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json(r.body);
  })
  .post('/oauth/revoke', async (c) => {
    if (!limits.revoke.allow(clientIp(c))) return oauthError(c, 429, 'temporarily_unavailable');
    const f = await fields(c);
    if (!f) return oauthError(c, 400, 'invalid_request');
    try {
      revoke(f.token);
    } catch {
      log('mcp', 'state not saved');
    }
    // RFC 7009: 200 whatever the token was.
    return c.body(null, 200);
  });
