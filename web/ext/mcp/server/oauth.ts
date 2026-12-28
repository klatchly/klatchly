import { createHash, randomBytes } from 'node:crypto';
import { log } from '#core/sdk.js';
import { slugOK, type ConsentInfo } from '../shapes.js';
import { ACCESS_TTL_MS, MAX_GRANTS, REFRESH_TTL_MS, addClient, client, dropAccess, dropAccessToken, grantByPreviousRefresh, grantByRefresh, issueAccess, newID, profile, profileBySlug, secret, sha256, touchClient, update } from './store.js';
import { cleanName } from './scope.js';
import { forgetSends } from './sent.js';

// OAuth 2.1 for MCP clients (the MCP authorization spec): metadata (RFC 8414 / RFC 9728, served by the core at the
// well-known addresses), dynamic client registration (RFC 7591, public clients only), the authorization code with
// PKCE S256 (the consent page is the space's, signed in with a passkey: routes.ts), and the token endpoint
// (authorization_code, refresh_token with rotation). Pure of HTTP: publicapi.ts and routes.ts call these.

export const ISSUER_PATH = '/api/public/mcp';
export const MCP_PATH = '/api/public/mcp/v1';
const CODE_TTL_MS = 60_000;
/** A refresh token used again within this long after its rotation gets the same new pair (a retry, not a replay). */
export const REFRESH_GRACE_MS = 30_000;
const MAX_CODES = 100;
const SCOPE = 'mcp';
/** The app's configured address (KLATCHLY_ORIGIN), never the request's Host. */
export const configuredOrigin = (): string => (process.env.KLATCHLY_ORIGIN ?? '').replace(/\/+$/, '');

export const endpointOf = (origin: string) => origin + MCP_PATH;
/** A profile's own MCP address: {origin}/api/public/mcp/<slug>. */
export const addressOf = (origin: string, slug: string) => `${origin}${ISSUER_PATH}/${slug}`;

/** The slug of a profile address (`{origin}/api/public/mcp/<slug>`, a valid slug), or undefined. */
export function slugOfResource(resource: string, origin: string): string | undefined {
  const prefix = `${origin}${ISSUER_PATH}/`;
  if (!resource.startsWith(prefix)) return undefined;
  const rest = resource.slice(prefix.length);
  return slugOK(rest) ? rest : undefined;
}

/** Whether a `resource` (RFC 8707) names this server: the generic endpoint, the issuer, or a profile address. */
const ours = (resource: string, origin: string) => resource === endpointOf(origin) || resource === origin + ISSUER_PATH || slugOfResource(resource, origin) !== undefined;

export function authorizationServer(origin: string): Record<string, unknown> {
  return {
    issuer: origin + ISSUER_PATH,
    authorization_endpoint: `${origin}/mcp`,
    token_endpoint: `${origin}${ISSUER_PATH}/oauth/token`,
    registration_endpoint: `${origin}${ISSUER_PATH}/oauth/register`,
    revocation_endpoint: `${origin}${ISSUER_PATH}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [SCOPE],
  };
}

/**
 * RFC 9728 metadata of the resource at `path` (what the core read after the well-known name): a profile's address
 * names itself, whether a profile has it yet or not (the same answer either way: an anonymous visitor learns nothing
 * of the profiles, and nothing is made); anything else is the generic endpoint.
 */
export function protectedResource(origin: string, path = ''): Record<string, unknown> {
  const slug = path.startsWith(`${ISSUER_PATH}/`) ? slugOfResource(origin + path, origin) : undefined;
  return {
    resource: slug ? addressOf(origin, slug) : endpointOf(origin),
    authorization_servers: [origin + ISSUER_PATH],
    bearer_methods_supported: ['header'],
    scopes_supported: [SCOPE],
    resource_name: 'Klatchly',
  };
}

/**
 * Schemes a browser or the system hands to a web browser (or that a browser runs itself): a "custom" redirect with one
 * of these would open a web page, not an app, so it is never one an app's sign-in may return to.
 */
const BROWSER_SCHEMES = new Set([
  'javascript:', 'data:', 'file:', 'blob:', 'about:', 'vbscript:', 'ftp:', 'ws:', 'wss:', 'view-source:', 'filesystem:',
  'intent:', 'android-app:', 'googlechrome:', 'googlechromes:', 'chrome:', 'chrome-extension:', 'microsoft-edge:',
  'microsoft-edge-https:', 'edge:', 'x-safari-http:', 'x-safari-https:', 'safari:', 'firefox:', 'firefox-focus:',
  'moz-extension:', 'opera-http:', 'opera-https:', 'opera:', 'brave:', 'vivaldi:', 'duckduckgo:', 'ddgquickcheck:',
  'arc:', 'zen:', 'samsunginternet:', 'ms-browser-extension:', 'ucbrowser:', 'yandexbrowser-open-url:', 'mailto:', 'tel:', 'sms:',
]);

/**
 * App schemes without a dot that known MCP desktop clients register (RFC 8252 asks for a reverse domain name, which
 * these predate). Cursor: cursor://anysphere.cursor-mcp/oauth/callback; VS Code: vscode://…
 */
const APP_SCHEMES = new Set(['cursor:', 'vscode:', 'vscode-insiders:', 'windsurf:', 'claude:']);

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Where a registered client may be sent back: https, a loopback http address, or an app's own scheme: a private-use
 * scheme with a dot (RFC 8252 §7.1: com.example.app:/cb), or one of the known desktop clients' (APP_SCHEMES). Never
 * a scheme a browser opens (googlechrome:, intent:…): a consent page must not end on an arbitrary web page.
 */
export function redirectOK(u: string): boolean {
  if (u.length > 500) return false;
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return LOOPBACK.includes(url.hostname);
  if (!/^[a-z][a-z0-9+.-]{1,60}:$/.test(url.protocol) || BROWSER_SCHEMES.has(url.protocol)) return false;
  return APP_SCHEMES.has(url.protocol) || url.protocol.includes('.');
}

export type RegisterResult = { ok: true; body: Record<string, unknown> } | { ok: false; error: string; description: string };

/** RFC 7591: a public client (no secret), its name and where it may be sent back. */
export function register(b: Record<string, unknown> | null, now = Date.now()): RegisterResult {
  const bad = (description: string): RegisterResult => ({ ok: false, error: 'invalid_client_metadata', description });
  if (!b) return bad('a JSON object is expected');
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 5 || uris.some((u) => typeof u !== 'string')) return { ok: false, error: 'invalid_redirect_uri', description: 'redirect_uris: 1 to 5 addresses' };
  if (!(uris as string[]).every(redirectOK)) return { ok: false, error: 'invalid_redirect_uri', description: 'https, http on localhost, or an app scheme (reverse domain name) only' };
  const method = b.token_endpoint_auth_method ?? 'none';
  if (method !== 'none') return bad('only public clients (token_endpoint_auth_method none)');
  const grants = b.grant_types;
  if (grants !== undefined && (!Array.isArray(grants) || grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token'))) return bad('grant_types: authorization_code, refresh_token');
  const name = cleanName(b.client_name) ?? 'MCP client';
  const id = `c-${randomBytes(18).toString('base64url')}`;
  const ok = addClient({ id, name, redirectURIs: [...new Set(uris as string[])], createdAt: now }, now);
  if (!ok) return { ok: false, error: 'temporarily_unavailable', description: 'too many clients registered' };
  log('mcp', 'client registered', { client: id.slice(0, 8) });
  return {
    ok: true,
    body: {
      client_id: id,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
  };
}

// ── The authorization request (the consent page) ──

export interface AuthRequest {
  clientID: string;
  redirectURI: string;
  codeChallenge: string;
  state?: string;
  resource?: string;
  /** The resource is this profile address (a profile may have it, or the owner may make one with it here). */
  slug?: string;
}

/** The authorization request's parameters checked (the consent page sends them back), or the reason not. */
export function checkRequest(q: Record<string, string | undefined>, origin: string): { ok: true; req: AuthRequest; info: ConsentInfo } | { ok: false; error: string } {
  if (q.response_type !== 'code') return { ok: false, error: 'unsupported_response_type' };
  const c = q.client_id ? client(q.client_id) : undefined;
  if (!c) return { ok: false, error: 'unknown_client' };
  const redirect = q.redirect_uri ?? (c.redirectURIs.length === 1 ? c.redirectURIs[0] : undefined);
  if (!redirect || !c.redirectURIs.includes(redirect)) return { ok: false, error: 'bad_redirect' };
  if (q.code_challenge_method !== 'S256' || !q.code_challenge || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)) return { ok: false, error: 'pkce_required' };
  if (q.state !== undefined && q.state.length > 500) return { ok: false, error: 'bad_state' };
  if (q.resource !== undefined && !ours(q.resource, origin)) return { ok: false, error: 'bad_resource' };
  const slug = q.resource ? slugOfResource(q.resource, origin) : undefined;
  if (q.scope !== undefined && q.scope.split(' ').some((s) => s && s !== SCOPE)) return { ok: false, error: 'invalid_scope' };
  // A client registered before the rules tightened is held to them here too.
  if (!redirectOK(redirect)) return { ok: false, error: 'bad_redirect' };
  const url = new URL(redirect);
  // Only a loopback http address is this machine for sure; an app scheme opens whatever app claimed it (named, and
  // warned about, like a site).
  const local = url.protocol === 'http:';
  const app = url.protocol !== 'https:' && !local;
  // A profile's address: that profile, fixed; an address no profile has yet: the slug to make one with (only if the
  // owner does, at this page).
  const p = slug ? profileBySlug(slug) : undefined;
  const target = slug ? { address: addressOf(origin, slug), ...(p ? { profile: { id: p.id, name: p.name, slug } } : { newSlug: slug }) } : {};
  return {
    ok: true,
    req: { clientID: c.id, redirectURI: redirect, codeChallenge: q.code_challenge, ...(q.state !== undefined ? { state: q.state } : {}), ...(q.resource ? { resource: q.resource } : {}), ...(slug ? { slug } : {}) },
    info: { clientName: c.name, redirectHost: app ? `${url.protocol}//${url.host}` : url.host, local, ...(app ? { app: true } : {}), ...target },
  };
}

/** Codes waiting for the token endpoint: hash → what was consented. In memory, one minute, used once. */
const codes = new Map<string, { req: AuthRequest; name: string; profileID: string; expiresAt: number }>();

/**
 * The owner said yes: the address to send the browser to, with a code for the client. The connection (named `name`,
 * with this profile) is made when the code is exchanged. Each consent makes its own connection, even for a client
 * that already has one (one app can hold several agents, each with its profile, revoked on its own).
 */
export function approve(req: AuthRequest, name: string, profileID: string, now = Date.now()): { redirect: string } | { error: string } {
  const p = profile(profileID);
  if (!p) return { error: 'unknown_profile' };
  // A request for a profile's address connects that profile only.
  if (req.slug !== undefined && p.slug !== req.slug) return { error: 'unknown_profile' };
  if (!client(req.clientID)) return { error: 'unknown_client' };
  const code = randomBytes(32).toString('base64url');
  for (const [h, x] of codes) if (x.expiresAt <= now) codes.delete(h);
  if (codes.size >= MAX_CODES) codes.delete(codes.keys().next().value!);
  codes.set(sha256(code), { req, name, profileID, expiresAt: now + CODE_TTL_MS });
  touchClient(req.clientID, now);
  const url = new URL(req.redirectURI);
  url.searchParams.set('code', code);
  if (req.state !== undefined) url.searchParams.set('state', req.state);
  log('mcp', 'consent given', { client: req.clientID.slice(0, 8), profile: profileID });
  return { redirect: url.toString() };
}

/** A refusal at the consent page: the client is told (access_denied). */
export function deny(req: AuthRequest): string {
  const url = new URL(req.redirectURI);
  url.searchParams.set('error', 'access_denied');
  if (req.state !== undefined) url.searchParams.set('state', req.state);
  return url.toString();
}

export type TokenResult = { ok: true; body: Record<string, unknown> } | { ok: false; status: 400; error: string; description?: string };

/**
 * The pairs issued by a refresh, in memory only, for the grace: the old refresh token's hash → the pair it got. A
 * client that refreshed twice at once (two tabs, a retry after a lost answer) gets the same pair the second time.
 */
const issued = new Map<string, { grantID: string; body: Record<string, unknown>; until: number }>();

const forgetIssued = (grantID: string) => {
  for (const [h, x] of issued) if (x.grantID === grantID) issued.delete(h);
};

/** A new pair for the connection; `oldHash`: the refresh token it rotates (kept as the previous one, for the grace). */
const tokens = (grantID: string, now: number, oldHash?: string): Record<string, unknown> => {
  const refresh = secret('kmrt_');
  update((s) => {
    s.grants = s.grants.map((g) => {
      if (g.id !== grantID) return g;
      const { prevRefreshHash: _h, prevRefreshUntil: _u, ...rest } = g;
      return { ...rest, refreshHash: sha256(refresh), refreshExpiresAt: now + REFRESH_TTL_MS, ...(oldHash ? { prevRefreshHash: oldHash, prevRefreshUntil: now + REFRESH_GRACE_MS } : {}) };
    });
  });
  dropAccess(grantID);
  forgetIssued(grantID);
  const body = { access_token: issueAccess(grantID, now), token_type: 'Bearer', expires_in: Math.floor(ACCESS_TTL_MS / 1000), refresh_token: refresh, scope: SCOPE };
  if (oldHash) {
    for (const [h, x] of issued) if (x.until <= now) issued.delete(h);
    issued.set(oldHash, { grantID, body, until: now + REFRESH_GRACE_MS });
  }
  return body;
};

/** The token endpoint (form fields). `origin`: the app's address (a `resource` given must name this server). */
export function token(f: Record<string, string | undefined>, now = Date.now(), origin = configuredOrigin()): TokenResult {
  if (f.grant_type === 'authorization_code') {
    const entry = f.code ? codes.get(sha256(f.code)) : undefined;
    if (f.code) codes.delete(sha256(f.code));
    if (!entry || entry.expiresAt <= now) return { ok: false, status: 400, error: 'invalid_grant', description: 'unknown or used code' };
    const { req } = entry;
    if (f.client_id !== req.clientID) return { ok: false, status: 400, error: 'invalid_grant', description: 'client mismatch' };
    if (f.redirect_uri !== undefined && f.redirect_uri !== req.redirectURI) return { ok: false, status: 400, error: 'invalid_grant', description: 'redirect_uri mismatch' };
    const verifier = f.code_verifier ?? '';
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || createHash('sha256').update(verifier).digest('base64url') !== req.codeChallenge) {
      return { ok: false, status: 400, error: 'invalid_grant', description: 'PKCE verification failed' };
    }
    if (f.resource !== undefined && !ours(f.resource, origin)) return { ok: false, status: 400, error: 'invalid_target', description: 'resource is not this server' };
    const p = profile(entry.profileID);
    // The profile gone, or (for a profile's address) no longer the one with that address: the consent no longer holds.
    if (!p || !client(req.clientID) || (req.slug !== undefined && p.slug !== req.slug)) return { ok: false, status: 400, error: 'invalid_grant', description: 'profile or client gone' };
    const grantID = newID('g');
    const made = update((s) => {
      if (s.grants.length >= MAX_GRANTS) return false;
      // The refresh token is set by tokens() below.
      s.grants.push({ id: grantID, name: entry.name, clientID: req.clientID, profileID: entry.profileID, ...(req.slug !== undefined ? { bound: true as const } : {}), refreshHash: sha256(randomBytes(32).toString('hex')), refreshExpiresAt: 0, createdAt: now });
      return true;
    });
    if (!made) return { ok: false, status: 400, error: 'invalid_grant', description: 'too many connections' };
    log('mcp', 'code exchanged', { grant: grantID });
    return { ok: true, body: tokens(grantID, now) };
  }
  if (f.grant_type === 'refresh_token') {
    if (f.resource !== undefined && !ours(f.resource, origin)) return { ok: false, status: 400, error: 'invalid_target', description: 'resource is not this server' };
    const bad: TokenResult = { ok: false, status: 400, error: 'invalid_grant', description: 'unknown or ended refresh token' };
    const rt = f.refresh_token ?? '';
    const g = grantByRefresh(rt, now);
    if (g) {
      if (f.client_id !== undefined && f.client_id !== g.clientID) return bad;
      return { ok: true, body: tokens(g.id, now, sha256(rt)) };
    }
    // A refresh token already rotated away: within the grace, the same pair again; after it, a replay (OAuth 2.1
    // rotation: the token may have leaked), so the connection ends.
    const prev = grantByPreviousRefresh(rt);
    if (!prev || (f.client_id !== undefined && f.client_id !== prev.clientID)) return bad;
    if (now < (prev.prevRefreshUntil ?? 0)) {
      // The grace hands the new pair to whoever holds the old token: only to a caller that names the connection's
      // client too (a stolen refresh token replayed without its client_id gets nothing, and ends nothing).
      if (f.client_id !== prev.clientID) return bad;
      const again = issued.get(sha256(rt));
      // Not in memory (a restart within the grace): refused, the connection kept.
      return again && again.grantID === prev.id && again.until > now ? { ok: true, body: again.body } : bad;
    }
    log('mcp', 'refresh token replayed, connection revoked', { grant: prev.id });
    revokeGrant(prev.id);
    return bad;
  }
  return { ok: false, status: 400, error: 'unsupported_grant_type' };
}

/** RFC 7009: a refresh token revokes its connection, an access token itself; anything else is ignored (200 either way). */
export function revoke(t: string | undefined, now = Date.now()): void {
  if (!t) return;
  if (t.startsWith('kmat_')) {
    dropAccessToken(t);
    return;
  }
  const g = grantByRefresh(t, now);
  if (g) revokeGrant(g.id);
}

/** Ends a connection: its refresh token, its access tokens. */
export function revokeGrant(id: string): boolean {
  const gone = update((s) => {
    const n = s.grants.length;
    s.grants = s.grants.filter((g) => g.id !== id);
    return s.grants.length !== n;
  });
  dropAccess(id);
  forgetIssued(id);
  // What it sent can no longer be changed by anyone.
  forgetSends(id);
  if (gone) log('mcp', 'connection revoked', { grant: id });
  return gone;
}

/** Tests: forget the pending codes and the pairs kept for the refresh grace. */
export function resetCodes(): void {
  codes.clear();
  issued.clear();
}
