import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createApp } from '#core/app.js';
import { config, dataPath } from '#core/config.js';
import { sessions, store } from '#core/context.js';
import { Registry } from '#core/registry.js';
import { fakeSource } from '../../../test/fakesource.js';
import mcp from '../server/index.js';
import { limits, resetLimits } from '../server/limits.js';
import { resetCodes } from '../server/oauth.js';
import { findSend, recordSend, resetSent } from '../server/sent.js';
import { resetStore } from '../server/store.js';
import type { McpState } from '../shapes.js';

// The package inside the app: its public API (/api/public/mcp/: the MCP endpoint, OAuth registration, token and
// revocation; no cookie, CORS open, 401s rationed per address), its Settings routes behind the session (profiles and
// tokens after a step-up, connections, the consent), the metadata the core serves for it, and the consent page that
// opens signed out.

const sid = store.mutate((s) => sessions.create(s));
const ORIGIN = config().origin;
type App = ReturnType<typeof createApp>;

const browser = (app: App, path: string, init: { method?: string; body?: unknown } = {}) =>
  app.request(path, {
    method: init.method ?? 'GET',
    headers: { cookie: `sid=${sid}`, ...(init.method && init.method !== 'GET' ? { origin: ORIGIN } : {}), ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
const agentCall = (app: App, token: string | null, body: unknown, headers: Record<string, string> = {}) =>
  app.request('/api/public/mcp/v1', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const form = (app: App, path: string, fields: Record<string, string>) =>
  app.request(`/api/public/mcp/oauth/${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });

function setAuthAt(at: number) {
  store.mutate((s) => {
    s.sessions.find((x) => x.hash === sessions.validate(sid)!.hash)!.authAt = at;
  });
}

async function started(source: Parameters<typeof fakeSource>[0] = {}) {
  const fake = fakeSource(source);
  fake.chats.set('c1', { id: 'c1', accountID: 'fake', title: 'Alex', type: 'single', lastActivity: new Date().toISOString() } as never);
  fake.chats.set('c2', { id: 'c2', accountID: 'fake', title: 'Work', type: 'group', lastActivity: new Date().toISOString() } as never);
  const registry = new Registry([fake.pkg, mcp]);
  const app = createApp(registry);
  await registry.start();
  return { app, registry, fake };
}

beforeEach(() => {
  for (const f of ['mcp.json', 'mcp-drafts.json', 'mcp-sent.json']) rmSync(dataPath(f), { force: true });
  resetStore();
  resetSent();
  resetLimits();
  resetCodes();
  setAuthAt(Date.now());
});

async function profileAndToken(app: App, body: Record<string, unknown> = { name: 'Avery', chats: ['c1'], permissions: ['draft'] }) {
  const st = (await (await browser(app, '/api/mcp/profiles', { method: 'POST', body })).json()) as McpState;
  const p = st.profiles.at(-1)!;
  const r = await browser(app, '/api/mcp/tokens', { method: 'POST', body: { name: 'Hermes', profileID: p.id } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  return { profile: p, token: ((await r.json()) as { token: string }).token };
}

test('no token: 401 with the discovery header, at most 3 a minute per address, then 429 (CrowdSec counts 401s)', async () => {
  const { app, registry } = await started();
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    const r = await agentCall(app, i % 2 ? 'kmcp_' + 'x'.repeat(43) : null, { jsonrpc: '2.0', id: 1, method: 'initialize' });
    statuses.push(r.status);
    // The discovery header on the 429s too: a client can still find the metadata.
    assert.equal(r.headers.get('www-authenticate')?.startsWith(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/public/mcp/v1"`), true);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    if (r.status !== 401) assert.equal(r.headers.get('retry-after'), '60');
  }
  assert.deepEqual(statuses, [401, 401, 401, 429, 429, 429]);
  // Per address only: thousands of other addresses using their ration leave a new one's intact (no cap in all).
  for (let i = 0; i < 3000; i++) for (let k = 0; k < 4; k++) limits.unauthorized.allow(`198.51.${i >> 8}.${i & 255}`);
  assert.ok(limits.unauthorized.allow('203.0.113.9'));
  // The metadata it points to.
  const meta = await app.request('/.well-known/oauth-protected-resource/api/public/mcp/v1');
  assert.equal(((await meta.json()) as { resource: string }).resource, `${ORIGIN}/api/public/mcp/v1`);
  const as = await app.request('/.well-known/oauth-authorization-server/api/public/mcp');
  assert.equal(((await as.json()) as { registration_endpoint: string }).registration_endpoint, `${ORIGIN}/api/public/mcp/oauth/register`);
  await registry.stop();
});

test('a batch counts each of its messages against the agent\'s call limit', async () => {
  const { app, registry } = await started();
  const { token } = await profileAndToken(app);
  const ping = (id: number) => ({ jsonrpc: '2.0', id, method: 'ping' });
  assert.equal((await agentCall(app, token, ping(0))).status, 200);
  // 1 + 5 × 20 = 101 calls; the sixth batch passes the 120 limit at its 20th message: that one is refused alone.
  for (let b = 0; b < 5; b++) assert.equal((await agentCall(app, token, Array.from({ length: 20 }, (_, i) => ping(i + 1)))).status, 200);
  const last = (await (await agentCall(app, token, Array.from({ length: 20 }, (_, i) => ping(i + 1)))).json()) as { id: number; result?: unknown; error?: { code: number } }[];
  assert.equal(last.length, 20);
  assert.deepEqual(last.slice(0, 19).map((x) => !!x.result), Array(19).fill(true));
  assert.deepEqual(last[19], { jsonrpc: '2.0', id: 20, error: { code: -32000, message: 'Too many requests' } });
  assert.equal((await agentCall(app, token, ping(1))).status, 429);
  await registry.stop();
});

test('CORS preflight, GET and DELETE refused (no stream, no session), a cookie is no way in', async () => {
  const { app, registry } = await started();
  const pre = await app.request('/api/public/mcp/v1', { method: 'OPTIONS', headers: { origin: 'https://claude.ai', 'access-control-request-method': 'POST' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  assert.match(pre.headers.get('access-control-allow-headers') ?? '', /Authorization/);
  for (const method of ['GET', 'DELETE']) assert.equal((await app.request('/api/public/mcp/v1', { method })).status, 405, method);
  const withCookie = await app.request('/api/public/mcp/v1', { method: 'POST', headers: { cookie: `sid=${sid}`, 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
  assert.equal(withCookie.status, 401);
  await registry.stop();
});

test('a Settings token: JSON-RPC answered, notifications 202, batches, the view kept; profiles need a step-up', async () => {
  const { app, registry, fake } = await started();
  setAuthAt(Date.now() - 60 * 60 * 1000);
  assert.equal((await browser(app, '/api/mcp/profiles', { method: 'POST', body: { name: 'x', permissions: [] } })).status, 403);
  setAuthAt(Date.now());
  assert.equal((await browser(app, '/api/mcp/profiles', { method: 'POST', body: { name: 'x', permissions: ['root'] } })).status, 400);
  const { profile, token } = await profileAndToken(app);
  const init = await agentCall(app, token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.status, 200);
  assert.deepEqual(((await init.json()) as { result: { serverInfo: { name: string; title: string } } }).result.serverInfo, { name: 'klatchly-avery', title: 'Klatchly · Avery', version: '1.3.0' });
  const note = await agentCall(app, token, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-protocol-version': '2025-06-18' });
  assert.equal(note.status, 202);
  assert.equal(await note.text(), '');
  assert.equal((await agentCall(app, token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': '1999-01-01' })).status, 400);
  assert.equal((await agentCall(app, token, '{not json')).status, 400);
  const batch = (await (await agentCall(app, token, [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_chats', arguments: {} } }])).json()) as { id: number; result: { content: { text: string }[] } }[];
  assert.deepEqual(batch.map((x) => x.id), [1, 2]);
  assert.deepEqual((JSON.parse(batch[1]!.result.content[0]!.text) as { chats: { id: string }[] }).chats.map((c) => c.id), ['c1']);
  // Reading never marks read.
  assert.ok(!fake.calls.some((c) => c.startsWith('read ')));
  // A profile in use cannot be deleted; its token revoked, it can.
  assert.equal((await browser(app, `/api/mcp/profiles/${profile.id}`, { method: 'DELETE' })).status, 409);
  const st = (await (await browser(app, '/api/mcp/state')).json()) as McpState;
  assert.equal(st.endpoint, `${ORIGIN}/api/public/mcp/v1`);
  assert.equal(st.tokens.length, 1);
  assert.ok(!JSON.stringify(st).includes(token));
  assert.ok(st.activity.some((a) => a.tool === 'list_chats' && a.agent === 'Hermes'));
  recordSend(st.tokens[0]!.id, 'c1', 'p-sent', 'hello');
  assert.equal((await browser(app, `/api/mcp/tokens/${st.tokens[0]!.id}`, { method: 'DELETE' })).status, 200);
  // What it sent is forgotten with it.
  assert.equal(findSend(st.tokens[0]!.id, 'c1', 'p-sent'), undefined);
  assert.equal((await agentCall(app, token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  assert.equal((await browser(app, `/api/mcp/profiles/${profile.id}`, { method: 'DELETE' })).status, 200);
  // The picker lists every chat.
  const picks = (await (await browser(app, '/api/mcp/chats')).json()) as { chats: { id: string }[] };
  assert.deepEqual(picks.chats.map((c) => c.id).sort(), ['c1', 'c2']);
  await registry.stop();
});

test('OAuth over HTTP: register, consent (step-up to allow), token with PKCE, MCP call, profile changed live, revoke', async () => {
  const { app, registry } = await started();
  const { profile } = await profileAndToken(app, { name: 'Avery', chats: ['c1'], permissions: [] });
  const reg = await app.request('/api/public/mcp/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) });
  assert.equal(reg.status, 201);
  const clientID = ((await reg.json()) as { client_id: string }).client_id;
  const verifier = randomBytes(32).toString('base64url');
  const query = { response_type: 'code', client_id: clientID, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 's1' };
  const info = await browser(app, `/api/mcp/consent?${new URLSearchParams(query)}`);
  assert.deepEqual(await info.json(), { clientName: 'Claude', redirectHost: 'claude.ai', local: false });
  assert.equal((await browser(app, `/api/mcp/consent?${new URLSearchParams({ ...query, client_id: 'c-unknown' })}`)).status, 400);
  // The consent page itself opens signed out (the shell signs in, then shows it with its query).
  assert.equal((await app.request(`/mcp?${new URLSearchParams(query)}`)).status, 200);
  // Allowing needs a recent sign-in; denying does not.
  setAuthAt(Date.now() - 60 * 60 * 1000);
  assert.equal((await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'Claude web', profileID: profile.id, allow: true } })).status, 403);
  const denied = (await (await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, allow: false } })).json()) as { redirect: string };
  assert.equal(denied.redirect, 'https://claude.ai/api/mcp/auth_callback?error=access_denied&state=s1');
  setAuthAt(Date.now());
  const ok = (await (await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'Claude web', profileID: profile.id, allow: true } })).json()) as { redirect: string };
  const code = new URL(ok.redirect).searchParams.get('code')!;
  // The token endpoint: form fields, no-store, OAuth errors in JSON (never a 401).
  const bad = await form(app, 'token', { grant_type: 'authorization_code', code: 'nope', client_id: clientID, code_verifier: verifier });
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as { error: string }).error, 'invalid_grant');
  const t = await form(app, 'token', { grant_type: 'authorization_code', code, client_id: clientID, redirect_uri: query.redirect_uri, code_verifier: verifier });
  assert.equal(t.status, 200);
  assert.equal(t.headers.get('cache-control'), 'no-store');
  const tokens = (await t.json()) as { access_token: string; refresh_token: string };
  const list = async () => {
    const r = (await (await agentCall(app, tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_chats', arguments: {} } })).json()) as { result: { content: { text: string }[] } };
    return (JSON.parse(r.result.content[0]!.text) as { chats: { id: string }[] }).chats.map((c) => c.id);
  };
  assert.deepEqual(await list(), ['c1']);
  // Settings: the connection, its profile changed, seen at the next call.
  const st = (await (await browser(app, '/api/mcp/state')).json()) as McpState;
  assert.deepEqual(st.grants.map((g) => [g.name, g.clientName, g.redirectHost]), [['Claude web', 'Claude', 'claude.ai']]);
  const wide = ((await (await browser(app, '/api/mcp/profiles', { method: 'POST', body: { name: 'All', all: true, permissions: [] } })).json()) as McpState).profiles.at(-1)!;
  assert.equal((await browser(app, `/api/mcp/grants/${st.grants[0]!.id}`, { method: 'PUT', body: { profileID: wide.id } })).status, 200);
  assert.deepEqual((await list()).sort(), ['c1', 'c2']);
  // Revoked by the client (RFC 7009): 200, and the access token is gone with the connection.
  assert.equal((await form(app, 'revoke', { token: tokens.refresh_token })).status, 200);
  assert.equal((await agentCall(app, tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  assert.equal((await form(app, 'revoke', { token: 'whatever' })).status, 200);
  await registry.stop();
});

test('off: the public API and the metadata answer 404', async () => {
  const { app, registry } = await started();
  await registry.setEnabled('mcp', false);
  assert.equal((await agentCall(app, null, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
  assert.equal((await app.request('/.well-known/oauth-authorization-server/api/public/mcp')).status, 404);
  await registry.stop();
});

// ── One address per profile ──

const callAt = (app: App, slug: string, token: string | null, body: unknown = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) =>
  app.request(`/api/public/mcp/${slug}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

test('profile addresses: a token works on its profile\'s address and /v1; refused on another\'s like a bad token', async () => {
  const { app, registry } = await started();
  const a = await profileAndToken(app, { name: 'Avery', chats: ['c1'], permissions: [] });
  const b = await profileAndToken(app, { name: 'Work', slug: 'helper3', chats: ['c2'], permissions: [] });
  assert.deepEqual([a.profile.slug, b.profile.slug], ['avery', 'helper3']);
  const st = (await (await browser(app, '/api/mcp/state')).json()) as McpState;
  assert.equal(st.addressBase, `${ORIGIN}/api/public/mcp/`);
  const own = await callAt(app, 'avery', a.token);
  assert.equal(own.status, 200);
  assert.deepEqual(((await own.json()) as { result: { serverInfo: unknown } }).result.serverInfo, { name: 'klatchly-avery', title: 'Klatchly · Avery', version: '1.3.0' });
  assert.equal((await agentCall(app, a.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
  // A's token on B's address: exactly a bad token's answer (with B's metadata), never B's view.
  const cross = await callAt(app, 'helper3', a.token);
  assert.equal(cross.status, 401);
  assert.deepEqual(await cross.json(), { error: 'invalid_token' });
  assert.equal(cross.headers.get('www-authenticate'), `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/public/mcp/helper3", error="invalid_token"`);
  const list = (await (await callAt(app, 'helper3', b.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_chats', arguments: {} } })).json()) as { result: { content: { text: string }[] } };
  assert.deepEqual((JSON.parse(list.result.content[0]!.text) as { chats: { id: string }[] }).chats.map((c) => c.id), ['c2']);
  // GET and DELETE: 405 as on /v1; a reserved word is no address (404), nor a bad form.
  for (const method of ['GET', 'DELETE']) assert.equal((await app.request('/api/public/mcp/avery', { method })).status, 405, method);
  assert.equal((await callAt(app, 'oauth', a.token)).status, 404);
  assert.equal((await callAt(app, 'Avery', a.token)).status, 404);
  // Its metadata names that address.
  const meta = (await (await app.request('/.well-known/oauth-protected-resource/api/public/mcp/helper3')).json()) as { resource: string };
  assert.equal(meta.resource, `${ORIGIN}/api/public/mcp/helper3`);
  // Settings: an address name that cannot be one, or another profile's, refused.
  assert.equal((await browser(app, '/api/mcp/profiles', { method: 'POST', body: { name: 'x', slug: 'v1', permissions: [] } })).status, 400);
  const taken = await browser(app, `/api/mcp/profiles/${a.profile.id}`, { method: 'PUT', body: { name: 'Avery', slug: 'helper3', permissions: [] } });
  assert.equal(taken.status, 409);
  assert.deepEqual(await taken.json(), { error: 'slug_taken' });
  await registry.stop();
});

test('an unknown address: 401 with its own metadata (OAuth starts), rationed with every 401, nothing made', async () => {
  const { app, registry } = await started();
  const statuses: number[] = [];
  for (let i = 0; i < 2; i++) statuses.push((await agentCall(app, null, { jsonrpc: '2.0', id: 1, method: 'ping' })).status);
  for (let i = 0; i < 3; i++) {
    const r = await callAt(app, 'made-up', null);
    statuses.push(r.status);
    assert.equal(r.headers.get('www-authenticate'), `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/public/mcp/made-up"`);
  }
  // One ration per address for the generic endpoint and every profile address (the proxy counts them all).
  assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
  const meta = (await (await app.request('/.well-known/oauth-protected-resource/api/public/mcp/made-up')).json()) as { resource: string };
  assert.equal(meta.resource, `${ORIGIN}/api/public/mcp/made-up`);
  const st = (await (await browser(app, '/api/mcp/state')).json()) as McpState;
  assert.equal(st.profiles.length, 0);
  await registry.stop();
});

async function oauthClient(app: App) {
  const reg = await app.request('/api/public/mcp/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) });
  const clientID = ((await reg.json()) as { client_id: string }).client_id;
  const verifier = randomBytes(32).toString('base64url');
  return { clientID, verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

test('consent at a profile address over HTTP: only the profile the page showed; the connection bound to it', async () => {
  const { app, registry } = await started();
  const { profile: avery } = await profileAndToken(app, { name: 'Avery', chats: ['c1'], permissions: [] });
  const { profile: all } = await profileAndToken(app, { name: 'All', all: true, permissions: [] });
  const { clientID, verifier, challenge } = await oauthClient(app);
  const resource = `${ORIGIN}/api/public/mcp/avery`;
  const query = { response_type: 'code', client_id: clientID, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: challenge, code_challenge_method: 'S256', resource };
  const info = (await (await browser(app, `/api/mcp/consent?${new URLSearchParams(query)}`)).json()) as { profile?: { id: string; name: string }; address?: string };
  assert.deepEqual(info.profile, { id: avery.id, name: 'Avery', slug: 'avery' });
  assert.equal(info.address, resource);
  // The page sends another profile (or none): refused, nothing made (the page shows Avery's and reloads).
  for (const profileID of [all.id, '', undefined]) {
    const r = await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'Claude Avery', profileID, allow: true } });
    assert.equal(r.status, 409, String(profileID));
    assert.deepEqual(await r.json(), { error: 'profile_changed' });
  }
  assert.equal(((await (await browser(app, '/api/mcp/state')).json()) as McpState).grants.length, 0);
  const ok = (await (await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'Claude Avery', profileID: avery.id, allow: true } })).json()) as { redirect: string };
  const code = new URL(ok.redirect).searchParams.get('code')!;
  const t = (await (await form(app, 'token', { grant_type: 'authorization_code', code, client_id: clientID, code_verifier: verifier, resource })).json()) as { access_token: string };
  assert.equal((await callAt(app, 'avery', t.access_token)).status, 200);
  assert.equal((await agentCall(app, t.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
  assert.equal((await callAt(app, all.slug, t.access_token)).status, 401);
  const st = (await (await browser(app, '/api/mcp/state')).json()) as McpState;
  const g = st.grants.find((x) => x.name === 'Claude Avery')!;
  assert.deepEqual([g.profileID, g.bound], [avery.id, true]);
  const moved = await browser(app, `/api/mcp/grants/${g.id}`, { method: 'PUT', body: { profileID: all.id } });
  assert.equal(moved.status, 409);
  assert.deepEqual(await moved.json(), { error: 'bound' });
  await registry.stop();
});

test('consent: the address moved to another profile after the page loaded → 409 profile_changed, nothing bound', async () => {
  const { app, registry } = await started();
  const { profile: avery } = await profileAndToken(app, { name: 'Avery', chats: ['c1'], permissions: [] });
  const { profile: all } = await profileAndToken(app, { name: 'All', all: true, permissions: ['send'] });
  const { clientID, challenge } = await oauthClient(app);
  const query = { response_type: 'code', client_id: clientID, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: challenge, code_challenge_method: 'S256', resource: `${ORIGIN}/api/public/mcp/avery` };
  const shown = (await (await browser(app, `/api/mcp/consent?${new URLSearchParams(query)}`)).json()) as { profile: { id: string } };
  assert.equal(shown.profile.id, avery.id);
  // Meanwhile, in Settings: Avery's address renamed, All takes "avery".
  const put = (p: typeof avery, slug: string) => {
    const { id: _, ...rest } = p;
    return browser(app, `/api/mcp/profiles/${p.id}`, { method: 'PUT', body: { ...rest, slug } });
  };
  assert.equal((await put(avery, 'avery-old')).status, 200);
  assert.equal((await put(all, 'avery')).status, 200);
  // The page answers for the profile it showed: refused, no connection.
  const r = await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'Claude', profileID: avery.id, allow: true } });
  assert.equal(r.status, 409);
  assert.deepEqual(await r.json(), { error: 'profile_changed' });
  assert.equal(((await (await browser(app, '/api/mcp/state')).json()) as McpState).grants.length, 0);
  // Reloaded, the page shows All (send included); allowing that one works.
  const now = (await (await browser(app, `/api/mcp/consent?${new URLSearchParams(query)}`)).json()) as { profile: { id: string } };
  assert.equal(now.profile.id, all.id);
  assert.equal((await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'Claude', profileID: all.id, allow: true } })).status, 200);
  await registry.stop();
});

test('consent at an address no profile has: created only on a step-up-confirmed Allow, with the rules sent; then MCP works there', async () => {
  const { app, registry } = await started();
  const { profile: other, token: otherToken } = await profileAndToken(app, { name: 'Avery', chats: ['c1'], permissions: [] });
  const { clientID, verifier, challenge } = await oauthClient(app);
  const resource = `${ORIGIN}/api/public/mcp/helper3`;
  const query = { response_type: 'code', client_id: clientID, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: challenge, code_challenge_method: 'S256', resource, state: 's' };
  const count = async () => ((await (await browser(app, '/api/mcp/state')).json()) as McpState).profiles.length;
  const info = (await (await browser(app, `/api/mcp/consent?${new URLSearchParams(query)}`)).json()) as { newSlug?: string; profile?: unknown };
  assert.deepEqual([info.newSlug, info.profile], ['helper3', undefined]);
  // An invalid address: the error page.
  const bad = await browser(app, `/api/mcp/consent?${new URLSearchParams({ ...query, resource: `${ORIGIN}/api/public/mcp/Not_Valid` })}`);
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: 'bad_resource' });
  const rules = { name: 'Assistant 3', chats: ['c2'], permissions: [] };
  // Denied: nothing made. Without a recent sign-in: refused, nothing made. Without the rules: nothing made.
  assert.match(((await (await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, allow: false, profile: rules } })).json()) as { redirect: string }).redirect, /error=access_denied/);
  setAuthAt(Date.now() - 60 * 60 * 1000);
  assert.equal((await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'A3', profileID: '', allow: true, profile: rules } })).status, 403);
  setAuthAt(Date.now());
  // A profile id without rules: the page showed a profile at this address, which no profile has now.
  const moved = await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'A3', profileID: other.id, allow: true } });
  assert.equal(moved.status, 409);
  assert.deepEqual(await moved.json(), { error: 'profile_changed' });
  assert.equal((await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'A3', profileID: '', allow: true } })).status, 400);
  assert.equal((await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'A3', allow: true, profile: { ...rules, slug: 'something-else' } } })).status, 400);
  assert.equal((await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'A3', allow: true, profile: { ...rules, permissions: ['root'] } } })).status, 400);
  assert.equal(await count(), 1);
  // Allowed with its rules: the profile with that address, then the connection.
  const ok = await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'A3', profileID: '', allow: true, profile: rules } });
  assert.equal(ok.status, 200);
  const code = new URL(((await ok.json()) as { redirect: string }).redirect).searchParams.get('code')!;
  const st = (await (await browser(app, '/api/mcp/state')).json()) as McpState;
  const made = st.profiles.find((p) => p.slug === 'helper3')!;
  assert.deepEqual({ ...made, id: '' }, { id: '', name: 'Assistant 3', slug: 'helper3', chats: ['c2'], permissions: [] });
  // The same request again now finds the profile: fixed, and a second creation is refused.
  assert.equal((await browser(app, '/api/mcp/consent', { method: 'POST', body: { query, name: 'A3', allow: true, profile: rules } })).status, 409);
  const t = (await (await form(app, 'token', { grant_type: 'authorization_code', code, client_id: clientID, code_verifier: verifier, resource })).json()) as { access_token: string };
  const list = (await (await callAt(app, 'helper3', t.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_chats', arguments: {} } })).json()) as { result: { content: { text: string }[] } };
  assert.deepEqual((JSON.parse(list.result.content[0]!.text) as { chats: { id: string }[] }).chats.map((c) => c.id), ['c2']);
  // The other profile's token is refused there; this connection is refused on the other's address.
  assert.equal((await callAt(app, 'helper3', otherToken)).status, 401);
  assert.equal((await callAt(app, 'avery', t.access_token)).status, 401);
  await registry.stop();
});

test('consent at the generic address with a new profile: made only on a step-up-confirmed Allow; the connection not bound', async () => {
  const { app, registry } = await started();
  const { profile: other } = await profileAndToken(app, { name: 'Avery', chats: ['c1'], permissions: [] });
  const { clientID, verifier, challenge } = await oauthClient(app);
  const query = { response_type: 'code', client_id: clientID, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: challenge, code_challenge_method: 'S256', state: 's' };
  const count = async () => ((await (await browser(app, '/api/mcp/state')).json()) as McpState).profiles.length;
  const consent = (body: Record<string, unknown>) => browser(app, '/api/mcp/consent', { method: 'POST', body: { query, ...body } });
  const rules = { name: 'Helper', slug: 'helper', chats: ['c2'], permissions: ['search'] };
  // Denied: nothing made. Without a recent sign-in: refused, nothing made.
  assert.match(((await (await consent({ allow: false, profile: rules })).json()) as { redirect: string }).redirect, /error=access_denied/);
  setAuthAt(Date.now() - 60 * 60 * 1000);
  assert.equal((await consent({ name: 'H', profileID: '', allow: true, profile: rules })).status, 403);
  setAuthAt(Date.now());
  // Invalid rules (as in Settings), a slug that cannot be one, or a profile picked as well: refused, nothing made.
  assert.equal((await consent({ name: 'H', allow: true, profile: { ...rules, permissions: ['root'] } })).status, 400);
  assert.equal((await consent({ name: 'H', allow: true, profile: { ...rules, name: '' } })).status, 400);
  assert.equal((await consent({ name: 'H', allow: true, profile: { ...rules, slug: 'v1' } })).status, 400);
  assert.equal((await consent({ name: 'H', allow: true, profile: { ...rules, color: 'red' } })).status, 400);
  assert.equal((await consent({ name: 'H', profileID: other.id, allow: true, profile: rules })).status, 400);
  // Another profile's address name: 409 slug_taken, nothing made.
  const taken = await consent({ name: 'H', allow: true, profile: { ...rules, slug: other.slug } });
  assert.equal(taken.status, 409);
  assert.deepEqual(await taken.json(), { error: 'slug_taken' });
  assert.equal(await count(), 1);
  // Allowed with its rules: the profile, then the connection.
  const ok = await consent({ name: 'Helper app', profileID: '', allow: true, profile: rules });
  assert.equal(ok.status, 200);
  const code = new URL(((await ok.json()) as { redirect: string }).redirect).searchParams.get('code')!;
  let st = (await (await browser(app, '/api/mcp/state')).json()) as McpState;
  const made = st.profiles.find((p) => p.slug === 'helper')!;
  assert.deepEqual({ ...made, id: '' }, { id: '', name: 'Helper', slug: 'helper', chats: ['c2'], permissions: ['search'] });
  // Without a slug, one is made from the name (as in Settings).
  const { clientID: c2, challenge: ch2 } = await oauthClient(app);
  assert.equal((await browser(app, '/api/mcp/consent', { method: 'POST', body: { query: { ...query, client_id: c2, code_challenge: ch2 }, name: 'H2', allow: true, profile: { name: 'Helper', permissions: [] } } })).status, 200);
  assert.equal(((await (await browser(app, '/api/mcp/state')).json()) as McpState).profiles.at(-1)!.slug, 'helper-2');
  const t = (await (await form(app, 'token', { grant_type: 'authorization_code', code, client_id: clientID, code_verifier: verifier })).json()) as { access_token: string };
  const ids = async (r: Response) => (JSON.parse(((await r.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text) as { chats: { id: string }[] }).chats.map((c) => c.id);
  const listChats = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_chats', arguments: {} } };
  // It works on /v1 and on the new profile's own address, with that view.
  assert.deepEqual(await ids(await agentCall(app, t.access_token, listChats)), ['c2']);
  assert.deepEqual(await ids(await callAt(app, 'helper', t.access_token, listChats)), ['c2']);
  // Not bound: its profile can be changed in Settings, like any connection made at the generic address.
  st = (await (await browser(app, '/api/mcp/state')).json()) as McpState;
  const g = st.grants.find((x) => x.name === 'Helper app')!;
  assert.equal(g.profileID, made.id);
  assert.equal(g.bound, undefined);
  assert.equal((await browser(app, `/api/mcp/grants/${g.id}`, { method: 'PUT', body: { profileID: other.id } })).status, 200);
  assert.deepEqual(await ids(await agentCall(app, t.access_token, listChats)), ['c1']);
  await registry.stop();
});

test("edit_message and delete_message through the core's sender: the chat's connector changes the connection's own send", async () => {
  const changed: string[] = [];
  const { app, registry, fake } = await started({
    edit: async (chatID, messageID, text) => {
      changed.push(`edit ${chatID} ${messageID} ${text}`);
    },
    deleteMessage: async (chatID, messageID, forEveryone) => {
      changed.push(`delete ${chatID} ${messageID} ${forEveryone}`);
    },
  });
  const { token } = await profileAndToken(app, { name: 'Avery', chats: ['c1'], permissions: ['send'] });
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = (await (await agentCall(app, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { error: !!r.result.isError, text: r.result.content[0]!.text };
  };
  const s = await tool('send_message', { chatID: 'c1', text: 'hello' });
  assert.equal(s.error, false, s.text);
  const pending = (JSON.parse(s.text) as { messageID: string }).messageID;
  assert.ok(pending);
  // Stored under another id, read back by its pending one (as Beeper's Desktop API does).
  fake.messages.set('c1', [{ id: 'stored-1', chatID: 'c1', text: 'hello', isSender: true, timestamp: new Date().toISOString() }]);
  const real = fake.module.message.bind(fake.module);
  fake.module.message = async (chatID, id) => real(chatID, id === pending ? 'stored-1' : id);
  assert.equal((await tool('edit_message', { chatID: 'c1', messageID: pending, text: 'hello again' })).error, false);
  assert.equal((await tool('delete_message', { chatID: 'c1', messageID: 'stored-1' })).error, false);
  assert.deepEqual(changed, ['edit c1 stored-1 hello again', 'delete c1 stored-1 true']);
  await registry.stop();
});
