import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dataPath } from '#core/sdk.js';
import { REFRESH_GRACE_MS, approve, authorizationServer, checkRequest, deny, protectedResource, redirectOK, register, resetCodes, revoke, revokeGrant, token } from '../server/oauth.js';
import { CLIENT_TTL_MS, MAX_CLIENTS, agentOf, client as storedClient, createToken, forgetUnusedClients, grant, grantViews, profile, profileBySlug, profiles, resetStore, saveProfile, unusedClientCount, update, updateGrant } from '../server/store.js';
import type { Profile } from '../shapes.js';
import { networkKey } from '../server/limits.js';
import { findSend, recordSend } from '../server/sent.js';

// OAuth 2.1 for MCP clients, without HTTP: registration (public clients, safe redirects), the consent's request
// checked, the code with PKCE S256, refresh tokens rotated, revocation; and agentOf, which turns a header into an
// agent (a Settings token or an access token) with its profile. Secrets are kept as hashes only.

const ORIGIN = 'http://localhost:3095';
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

beforeEach(() => {
  rmSync(dataPath('mcp.json'), { force: true });
  resetStore();
  resetCodes();
});

function client(redirect = 'http://127.0.0.1:33418/callback', name = 'Claude') {
  const r = register({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
  assert.ok(r.ok);
  return r.body.client_id as string;
}

test('metadata: issuer, endpoints, PKCE S256, public clients; the resource is the MCP endpoint', () => {
  const as = authorizationServer(ORIGIN);
  assert.equal(as.issuer, `${ORIGIN}/api/public/mcp`);
  assert.equal(as.authorization_endpoint, `${ORIGIN}/mcp`);
  assert.equal(as.token_endpoint, `${ORIGIN}/api/public/mcp/oauth/token`);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(as.token_endpoint_auth_methods_supported, ['none']);
  const pr = protectedResource(ORIGIN);
  assert.equal(pr.resource, `${ORIGIN}/api/public/mcp/v1`);
  assert.deepEqual(pr.authorization_servers, [`${ORIGIN}/api/public/mcp`]);
});

test('registration: https, loopback http or an app scheme; never javascript:, data:, a fragment, a confidential client', () => {
  for (const u of ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:6274/cb', 'http://127.0.0.1:1/x', 'cursor://anysphere.cursor-retrieval/oauth/callback']) assert.ok(redirectOK(u), u);
  for (const u of ['http://evil.example/cb', 'javascript:alert(1)', 'data:text/html,x', 'https://a.b/cb#frag', 'https://user:pw@a.b/', 'file:///etc/passwd', 'not a url']) assert.ok(!redirectOK(u), u);
  // App schemes: a reverse domain name (RFC 8252 §7.1) or a known desktop client's; never one a browser opens.
  for (const u of ['vscode://vscode.github-authentication/did-authenticate', 'com.example.app:/oauth2redirect', 'windsurf://codeium.windsurf/cb']) assert.ok(redirectOK(u), u);
  for (const u of ['googlechrome://evil.example/x', 'googlechromes://evil.example/x', 'microsoft-edge:https://evil.example', 'x-safari-https://evil.example', 'firefox://open-url?url=https://evil.example', 'opera-https://evil.example', 'brave://evil.example', 'intent://evil.example#Intent;scheme=https;end', 'myapp://cb', 'mailto:a@b.c']) assert.ok(!redirectOK(u), u);
  assert.equal(register(null).ok, false);
  assert.equal(register({ redirect_uris: [] }).ok, false);
  assert.equal(register({ redirect_uris: ['https://a.b/cb'], token_endpoint_auth_method: 'client_secret_basic' }).ok, false);
  assert.equal(register({ redirect_uris: ['https://a.b/cb'], grant_types: ['client_credentials'] }).ok, false);
  const r = register({ redirect_uris: ['https://a.b/cb'], client_name: 'X\u0000Y' });
  assert.ok(r.ok && r.body.client_name === 'XY' && /^c-/.test(String(r.body.client_id)));
  // Stored with no secret (0600).
  assert.equal(statSync(dataPath('mcp.json')).mode & 0o777, 0o600);
});

test('consent info: only loopback http is "this device"; an app scheme is named scheme://host, with the warning', () => {
  const ask = (redirect: string) => {
    const id = client(redirect);
    const r = checkRequest({ response_type: 'code', client_id: id, code_challenge: pkce().challenge, code_challenge_method: 'S256' }, ORIGIN);
    assert.ok(r.ok);
    return r.info;
  };
  assert.deepEqual(ask('http://localhost:6274/cb'), { clientName: 'Claude', redirectHost: 'localhost:6274', local: true });
  assert.deepEqual(ask('https://claude.ai/api/mcp/auth_callback'), { clientName: 'Claude', redirectHost: 'claude.ai', local: false });
  assert.deepEqual(ask('cursor://anysphere.cursor-mcp/oauth/callback'), { clientName: 'Claude', redirectHost: 'cursor://anysphere.cursor-mcp', local: false, app: true });
  // A client stored before the rules tightened (a browser scheme): refused at the consent page.
  const id = client();
  update((s) => {
    s.clients = s.clients.map((c) => (c.id === id ? { ...c, redirectURIs: ['googlechrome://evil.example/x'] } : c));
  });
  assert.deepEqual(checkRequest({ response_type: 'code', client_id: id, code_challenge: pkce().challenge, code_challenge_method: 'S256' }, ORIGIN), { ok: false, error: 'bad_redirect' });
});

test('client table: unused clients last a day, a recent code keeps one; full, the oldest unused gives way', () => {
  const t0 = Date.now();
  const reg = (now: number, name = 'x') => register({ client_name: name, redirect_uris: ['https://a.b/cb'] }, now);
  const first = reg(t0);
  assert.ok(first.ok);
  const firstID = first.body.client_id as string;
  // A client the owner consented through (a code) a moment ago is kept past its first day.
  const used = reg(t0 + 1);
  assert.ok(used.ok);
  const usedID = used.body.client_id as string;
  const p = saveProfile({ name: 'Avery', chats: ['c1'], permissions: [] }) as Profile;
  const c = checkRequest({ response_type: 'code', client_id: usedID, code_challenge: pkce().challenge, code_challenge_method: 'S256' }, ORIGIN);
  assert.ok(c.ok);
  assert.ok('redirect' in approve(c.req, 'Avery', p.id, t0 + CLIENT_TTL_MS - 10));
  assert.ok(reg(t0 + CLIENT_TTL_MS).ok);
  assert.equal(storedClient(firstID), undefined);
  assert.ok(storedClient(usedID));
  // A flood fills the table: each new registration replaces the oldest unused one, never a connected client.
  resetStore();
  rmSync(dataPath('mcp.json'), { force: true });
  const { id: connectedID } = connected();
  const ids: string[] = [];
  for (let i = 0; i < MAX_CLIENTS + 5; i++) {
    const r = reg(t0 + i, `flood${i}`);
    assert.ok(r.ok, `registration ${i}`);
    ids.push(r.body.client_id as string);
  }
  assert.ok(storedClient(connectedID));
  assert.equal(storedClient(ids[0]!), undefined);
  assert.ok(storedClient(ids.at(-1)!));
  assert.equal(unusedClientCount(), MAX_CLIENTS - 1);
  // Every slot holding a connection: refused.
  update((s) => {
    s.grants = s.clients.map((x, i) => ({ id: `g-${i.toString(16).padStart(8, '0')}`, name: 'n', clientID: x.id, profileID: 'p-00000000', refreshHash: 'a'.repeat(64), refreshExpiresAt: t0 + 1e9, createdAt: t0 }));
  });
  assert.deepEqual(reg(t0 + 100), { ok: false, error: 'temporarily_unavailable', description: 'too many clients registered' });
  // Settings: forget the unused ones at once.
  update((s) => {
    s.grants = s.grants.slice(0, 10);
  });
  assert.equal(forgetUnusedClients(), MAX_CLIENTS - 10);
  assert.equal(unusedClientCount(), 0);
});

test('registration limit key: an IPv6 address counts by its /64, IPv4 as is', () => {
  assert.equal(networkKey('203.0.113.7'), '203.0.113.7');
  assert.equal(networkKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
  assert.equal(networkKey('2001:db8:1:2:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64');
  assert.equal(networkKey('2001:0db8:0001:0002::'), '2001:db8:1:2::/64');
  assert.equal(networkKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(networkKey('::1'), '0:0:0:0::/64');
  assert.equal(networkKey('::ffff:198.51.100.1'), '198.51.100.1');
  assert.equal(networkKey('[2001:db8:1:2::5]'), '2001:db8:1:2::/64');
  assert.equal(networkKey('unknown'), 'unknown');
  assert.equal(networkKey('1:2:3:4:5:6:7:8::9'), '1:2:3:4::/64');
});

test('the full flow: consent → code → tokens (PKCE) → MCP access → refresh rotated → revoked', () => {
  const p = saveProfile({ name: 'Avery', chats: ['!alex:beeper'], permissions: ['draft'] }) as Profile;
  const id = client();
  const { verifier, challenge } = pkce();
  const q = { response_type: 'code', client_id: id, redirect_uri: 'http://127.0.0.1:33418/callback', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', resource: `${ORIGIN}/api/public/mcp/v1` };
  const checked = checkRequest(q, ORIGIN);
  assert.ok(checked.ok);
  assert.deepEqual(checked.info, { clientName: 'Claude', redirectHost: '127.0.0.1:33418', local: true });
  // Bad requests are refused before any consent.
  assert.deepEqual(checkRequest({ ...q, code_challenge_method: 'plain' }, ORIGIN), { ok: false, error: 'pkce_required' });
  assert.deepEqual(checkRequest({ ...q, redirect_uri: 'http://127.0.0.1:1/other' }, ORIGIN), { ok: false, error: 'bad_redirect' });
  assert.deepEqual(checkRequest({ ...q, client_id: 'c-nope' }, ORIGIN), { ok: false, error: 'unknown_client' });
  assert.deepEqual(checkRequest({ ...q, resource: 'https://elsewhere.example/mcp' }, ORIGIN), { ok: false, error: 'bad_resource' });
  // A refusal goes back as access_denied with the state.
  assert.equal(deny(checked.req), 'http://127.0.0.1:33418/callback?error=access_denied&state=xyz');
  assert.deepEqual(approve(checked.req, 'My Claude', 'p-ffffffff'), { error: 'unknown_profile' });

  const a = approve(checked.req, 'My Claude', p.id);
  assert.ok('redirect' in a);
  const back = new URL(a.redirect);
  assert.equal(back.searchParams.get('state'), 'xyz');
  const code = back.searchParams.get('code')!;
  // Wrong verifier: refused, and the code is spent.
  assert.equal(token({ grant_type: 'authorization_code', code, client_id: id, code_verifier: pkce().verifier }).ok, false);
  const again = approve(checked.req, 'My Claude', p.id) as { redirect: string };
  const code2 = new URL(again.redirect).searchParams.get('code')!;
  assert.equal(token({ grant_type: 'authorization_code', code: code2, client_id: 'c-other', code_verifier: verifier }).ok, false, 'client mismatch');
  const third = new URL((approve(checked.req, 'My Claude', p.id) as { redirect: string }).redirect).searchParams.get('code')!;
  const t = token({ grant_type: 'authorization_code', code: third, client_id: id, redirect_uri: q.redirect_uri, code_verifier: verifier });
  assert.ok(t.ok);
  const access = t.body.access_token as string;
  const refresh = t.body.refresh_token as string;
  assert.equal(t.body.token_type, 'Bearer');
  assert.equal(t.body.expires_in, 3600);
  // Used once only.
  assert.equal(token({ grant_type: 'authorization_code', code: third, client_id: id, code_verifier: verifier }).ok, false);
  // Nothing secret on disk.
  const disk = readFileSync(dataPath('mcp.json'), 'utf8');
  assert.ok(!disk.includes(access) && !disk.includes(refresh) && !disk.includes(third));

  const agent = agentOf(`Bearer ${access}`)!;
  assert.equal(agent.name, 'My Claude');
  assert.equal(agent.kind, 'grant');
  assert.equal(agent.profile.id, p.id);
  assert.equal(grantViews().length, 1);
  assert.equal(grantViews()[0]!.lastUsedAt !== undefined, true);

  // The view changed from Settings: the next call has it.
  const wide = saveProfile({ name: 'All', all: true, permissions: ['search'] }) as Profile;
  assert.ok(updateGrant(agent.id, wide.id));
  assert.equal(agentOf(`Bearer ${access}`)!.profile.name, 'All');

  // Refresh: new pair, the old access token stops working (the old refresh token too, once its grace is over).
  const r = token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: id });
  assert.ok(r.ok);
  assert.notEqual(r.body.refresh_token, refresh);
  assert.equal(agentOf(`Bearer ${access}`), null);
  assert.ok(agentOf(`Bearer ${r.body.access_token as string}`));
  assert.equal(token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: 'c-other' }).ok, false, 'client mismatch');
  assert.ok(!readFileSync(dataPath('mcp.json'), 'utf8').includes(r.body.refresh_token as string));
  assert.equal(token({ grant_type: 'password' }).ok, false);

  // Revoked with its refresh token: the connection is gone.
  revoke(r.body.refresh_token as string);
  assert.equal(agentOf(`Bearer ${r.body.access_token as string}`), null);
  assert.equal(grantViews().length, 0);
  assert.equal(revokeGrant('g-00000000'), false);
});

function connected(redirect = 'http://127.0.0.1:33418/callback') {
  const p = saveProfile({ name: 'Avery', chats: ['c1'], permissions: [] }) as Profile;
  const id = client(redirect);
  const { verifier, challenge } = pkce();
  const c = checkRequest({ response_type: 'code', client_id: id, code_challenge: challenge, code_challenge_method: 'S256' }, ORIGIN);
  assert.ok(c.ok);
  const code = new URL((approve(c.req, 'Avery', p.id) as { redirect: string }).redirect).searchParams.get('code')!;
  const t = token({ grant_type: 'authorization_code', code, client_id: id, code_verifier: verifier });
  assert.ok(t.ok);
  return { id, access: t.body.access_token as string, refresh: t.body.refresh_token as string };
}

test('refresh grace: two refreshes at once with the same token both get the same new pair', () => {
  const { id, refresh } = connected();
  const now = Date.now();
  const a = token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: id }, now);
  const b = token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: id }, now + REFRESH_GRACE_MS - 1);
  assert.ok(a.ok && b.ok);
  assert.deepEqual(b.body, a.body);
  assert.ok(agentOf(`Bearer ${a.body.access_token as string}`, now + 1));
  // The new pair keeps working and rotates as usual; nothing secret on disk.
  const disk = readFileSync(dataPath('mcp.json'), 'utf8');
  assert.ok(!disk.includes(refresh) && !disk.includes(a.body.refresh_token as string) && !disk.includes(a.body.access_token as string));
  const c = token({ grant_type: 'refresh_token', refresh_token: a.body.refresh_token as string, client_id: id }, now + 1000);
  assert.ok(c.ok);
  assert.notEqual(c.body.refresh_token, a.body.refresh_token);
  assert.equal(grantViews().length, 1);
});

test('refresh grace: the retry must name the connection\'s client, or it gets nothing (and ends nothing)', () => {
  const { id, refresh } = connected();
  const now = Date.now();
  const a = token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: id }, now);
  assert.ok(a.ok);
  assert.equal(token({ grant_type: 'refresh_token', refresh_token: refresh }, now + 1).ok, false);
  assert.equal(token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: 'c-someoneelse000000' }, now + 2).ok, false);
  assert.equal(grantViews().length, 1);
  const b = token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: id }, now + 3);
  assert.ok(b.ok);
  assert.deepEqual(b.body, a.body);
});

test('refresh replay: the old token used after the grace fails and revokes the connection', () => {
  const { id, refresh } = connected();
  const now = Date.now();
  const a = token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: id }, now);
  assert.ok(a.ok);
  const replay = token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: id }, now + REFRESH_GRACE_MS);
  assert.deepEqual(replay, { ok: false, status: 400, error: 'invalid_grant', description: 'unknown or ended refresh token' });
  assert.equal(grantViews().length, 0);
  assert.equal(agentOf(`Bearer ${a.body.access_token as string}`, now + REFRESH_GRACE_MS), null);
  assert.equal(token({ grant_type: 'refresh_token', refresh_token: a.body.refresh_token as string, client_id: id }, now + REFRESH_GRACE_MS).ok, false);
});

test('refresh grace: a restart within the grace (the pair forgotten) refuses the retry but keeps the connection', () => {
  const { id, refresh } = connected();
  const now = Date.now();
  const a = token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: id }, now);
  assert.ok(a.ok);
  resetCodes();
  assert.equal(token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: id }, now + 1000).ok, false);
  assert.equal(grantViews().length, 1);
  assert.ok(token({ grant_type: 'refresh_token', refresh_token: a.body.refresh_token as string, client_id: id }, now + 2000).ok);
});

test('each consent makes its own connection, even through the same client; each is revoked on its own', () => {
  const p = saveProfile({ name: 'Avery', chats: ['c1'], permissions: [] }) as Profile;
  const id = client('https://claude.ai/api/mcp/auth_callback');
  const flow = (name: string) => {
    const { verifier, challenge } = pkce();
    const c = checkRequest({ response_type: 'code', client_id: id, code_challenge: challenge, code_challenge_method: 'S256' }, ORIGIN);
    assert.ok(c.ok);
    assert.equal(c.info.local, false);
    const code = new URL((approve(c.req, name, p.id) as { redirect: string }).redirect).searchParams.get('code')!;
    const t = token({ grant_type: 'authorization_code', code, client_id: id, code_verifier: verifier });
    assert.ok(t.ok);
    return t.body.access_token as string;
  };
  const first = flow('Avery');
  const second = flow('AveryAll');
  const a = agentOf(`Bearer ${first}`)!;
  const b = agentOf(`Bearer ${second}`)!;
  assert.deepEqual([a.name, b.name], ['Avery', 'AveryAll']);
  assert.notEqual(a.id, b.id);
  // Each shows its own name and profile in Settings.
  const wide = saveProfile({ name: 'All', all: true, permissions: ['search'] }) as Profile;
  assert.ok(updateGrant(b.id, wide.id));
  assert.deepEqual(grantViews().map((g) => [g.name, g.profileID]), [['Avery', p.id], ['AveryAll', wide.id]]);
  // What each sent: forgotten with its connection only.
  recordSend(a.id, 'c1', 'pa', 'hello');
  recordSend(b.id, 'c1', 'pb', 'hello');
  assert.ok(revokeGrant(a.id));
  assert.equal(findSend(a.id, 'c1', 'pa'), undefined);
  assert.ok(findSend(b.id, 'c1', 'pb'));
  assert.equal(agentOf(`Bearer ${first}`), null);
  assert.equal(agentOf(`Bearer ${second}`)!.name, 'AveryAll');
  assert.deepEqual(grantViews().map((g) => g.name), ['AveryAll']);
});

test('agentOf: Settings tokens (hashed), access tokens; anything else, ended or orphaned: null', () => {
  const p = saveProfile({ name: 'Avery', chats: ['c1'], permissions: [] }) as Profile;
  const made = createToken('Hermes', p.id)!;
  assert.match(made.token, /^kmcp_[A-Za-z0-9_-]{43}$/);
  assert.ok(!readFileSync(dataPath('mcp.json'), 'utf8').includes(made.token));
  const a = agentOf(`Bearer ${made.token}`)!;
  assert.deepEqual([a.name, a.kind, a.profile.name], ['Hermes', 'token', 'Avery']);
  for (const h of [undefined, '', 'Bearer', `Basic ${made.token}`, `Bearer ${made.token}x`, 'Bearer kmcp_short', `bearer ${made.token}`]) assert.equal(agentOf(h), null, String(h));
  assert.equal(createToken('x', 'p-ffffffff'), null);
  assert.ok(profile(p.id));
});

// ── One address per profile ──

test('slugs: profiles saved before addresses get one from their name on load (unique), written at the next save', () => {
  const raw = {
    profiles: [
      { id: 'p-00000001', name: 'Avery', permissions: [] },
      { id: 'p-00000002', name: 'Avery', permissions: [] },
      { id: 'p-00000003', name: 'Kept', slug: 'helper3', permissions: [] },
      // A slug no longer valid (a reserved word): made afresh, the profile kept.
      { id: 'p-00000004', name: 'Old', slug: 'v1', permissions: [] },
      // A duplicate slug: the first keeps it.
      { id: 'p-00000005', name: 'Twin', slug: 'helper3', permissions: [] },
    ],
    tokens: [],
    clients: [],
    grants: [],
  };
  writeFileSync(dataPath('mcp.json'), JSON.stringify(raw), { mode: 0o600 });
  resetStore();
  assert.deepEqual(profiles().map((p) => [p.id, p.slug]), [
    ['p-00000001', 'avery'],
    ['p-00000002', 'avery-2'],
    ['p-00000003', 'helper3'],
    ['p-00000004', 'old'],
    ['p-00000005', 'twin'],
  ]);
  // Read only: the file is unchanged until something is saved.
  assert.ok(!readFileSync(dataPath('mcp.json'), 'utf8').includes('avery-2'));
  saveProfile({ name: 'New', permissions: [] });
  const disk = JSON.parse(readFileSync(dataPath('mcp.json'), 'utf8')) as { profiles: { slug: string }[] };
  assert.deepEqual(disk.profiles.map((p) => p.slug), ['avery', 'avery-2', 'helper3', 'old', 'twin', 'new']);
  resetStore();
  assert.equal(profileBySlug('avery-2')?.id, 'p-00000002');
});

test('state file: a profile key this version does not know (a later one wrote it) is dropped, the profile kept', () => {
  const raw = {
    profiles: [
      { id: 'p-00000001', name: 'Avery', slug: 'avery', chats: ['c1'], permissions: ['search'], colour: 'blue', future: { nested: true } },
      // A known key with a bad value still refuses the profile (only unknown keys are dropped).
      { id: 'p-00000002', name: 'Bad', permissions: ['root'] },
    ],
    tokens: [],
    clients: [],
    grants: [],
  };
  writeFileSync(dataPath('mcp.json'), JSON.stringify(raw), { mode: 0o600 });
  resetStore();
  assert.deepEqual(profiles(), [{ id: 'p-00000001', name: 'Avery', slug: 'avery', chats: ['c1'], permissions: ['search'] }]);
  // Saved again without it.
  saveProfile({ name: 'New', permissions: [] });
  assert.ok(!readFileSync(dataPath('mcp.json'), 'utf8').includes('colour'));
});

test('slugs: unique on save; a change keeps the slug unless given; another profile\'s slug refused', () => {
  const a = saveProfile({ name: 'Avery', permissions: [] }) as Profile;
  assert.equal(a.slug, 'avery');
  const b = saveProfile({ name: 'Avery', permissions: [] }) as Profile;
  assert.equal(b.slug, 'avery-2');
  assert.equal(saveProfile({ name: 'X', slug: 'avery', permissions: [] }), 'slug_taken');
  assert.equal(saveProfile({ name: 'B', slug: 'avery', permissions: [] }, b.id), 'slug_taken');
  assert.equal((saveProfile({ name: 'Renamed', permissions: ['search'] }, a.id) as Profile).slug, 'avery');
  assert.equal((saveProfile({ name: 'Renamed', slug: 'avery', permissions: [] }, a.id) as Profile).slug, 'avery');
  assert.equal((saveProfile({ name: 'B', slug: 'helper3', permissions: [] }, b.id) as Profile).slug, 'helper3');
  assert.equal(profileBySlug('helper3')?.id, b.id);
  assert.equal(profileBySlug('avery-2'), undefined);
});

test('metadata per address: a profile address names itself, known or not (nothing made); anything else, the endpoint', () => {
  saveProfile({ name: 'Avery', permissions: [] });
  const before = readFileSync(dataPath('mcp.json'), 'utf8');
  assert.equal(protectedResource(ORIGIN, '/api/public/mcp/avery').resource, `${ORIGIN}/api/public/mcp/avery`);
  // An address no profile has: the same shape of answer, and nothing is made.
  const unknown = protectedResource(ORIGIN, '/api/public/mcp/helper3');
  assert.equal(unknown.resource, `${ORIGIN}/api/public/mcp/helper3`);
  assert.equal(unknown.resource_name, 'Klatchly');
  assert.deepEqual(unknown.authorization_servers, [`${ORIGIN}/api/public/mcp`]);
  assert.equal(readFileSync(dataPath('mcp.json'), 'utf8'), before);
  assert.equal(profiles().length, 1);
  for (const path of [undefined, '', '/api/public/mcp', '/api/public/mcp/v1', '/api/public/mcp/oauth', '/api/public/mcp/Bad', '/api/public/mcp/a/b', '/api/public/other/avery']) {
    assert.equal(protectedResource(ORIGIN, path).resource, `${ORIGIN}/api/public/mcp/v1`, String(path));
  }
});

/** A consent through a fresh client for `resource`; the code traded; the access token and the grant id. */
function consentFor(resource: string | undefined, profileID: string) {
  const id = client('https://claude.ai/api/mcp/auth_callback');
  const { verifier, challenge } = pkce();
  const c = checkRequest({ response_type: 'code', client_id: id, code_challenge: challenge, code_challenge_method: 'S256', ...(resource ? { resource } : {}) }, ORIGIN);
  assert.ok(c.ok);
  const a = approve(c.req, 'Claude', profileID);
  if (!('redirect' in a)) return { error: a.error };
  const code = new URL(a.redirect).searchParams.get('code')!;
  const t = token({ grant_type: 'authorization_code', code, client_id: id, code_verifier: verifier, ...(resource ? { resource } : {}) }, Date.now(), ORIGIN);
  assert.ok(t.ok);
  const agent = agentOf(`Bearer ${t.body.access_token as string}`)!;
  return { access: t.body.access_token as string, grantID: agent.id, refresh: t.body.refresh_token as string, clientID: id };
}

test('consent for a profile address: the profile fixed; another refused; the connection bound to it', () => {
  const avery = saveProfile({ name: 'Avery', permissions: [] }) as Profile;
  const all = saveProfile({ name: 'All', all: true, permissions: [] }) as Profile;
  const id = client('https://claude.ai/api/mcp/auth_callback');
  const ask = (resource: string) => checkRequest({ response_type: 'code', client_id: id, code_challenge: pkce().challenge, code_challenge_method: 'S256', resource }, ORIGIN);
  const fixed = ask(`${ORIGIN}/api/public/mcp/avery`);
  assert.ok(fixed.ok);
  assert.deepEqual(fixed.info, { clientName: 'Claude', redirectHost: 'claude.ai', local: false, address: `${ORIGIN}/api/public/mcp/avery`, profile: { id: avery.id, name: 'Avery', slug: 'avery' } });
  assert.equal(fixed.req.slug, 'avery');
  // Never another profile through that address.
  assert.deepEqual(approve(fixed.req, 'Claude', all.id), { error: 'unknown_profile' });
  // A resource elsewhere, or an address that cannot be a profile's: refused before any consent.
  for (const r of [`${ORIGIN}/api/public/mcp/Bad`, `${ORIGIN}/api/public/mcp/oauth`, `${ORIGIN}/api/public/mcp/a/b`, 'https://elsewhere.example/api/public/mcp/avery']) assert.deepEqual(ask(r), { ok: false, error: 'bad_resource' }, r);
  const made = consentFor(`${ORIGIN}/api/public/mcp/avery`, avery.id);
  assert.ok(made.grantID);
  const g = grant(made.grantID!)!;
  assert.equal(g.bound, true);
  assert.equal(grantViews().find((x) => x.id === g.id)?.bound, true);
  // Settings cannot move it to another profile (its client knows that address only); its own profile, yes.
  assert.equal(updateGrant(g.id, all.id), 'bound');
  assert.equal(updateGrant(g.id, avery.id, 'Claude web'), true);
  assert.equal(grant(g.id)?.profileID, avery.id);
  // Through the generic endpoint: not bound, the profile can change.
  const free = consentFor(`${ORIGIN}/api/public/mcp/v1`, avery.id);
  assert.equal(grant(free.grantID!)?.bound, undefined);
  assert.equal(updateGrant(free.grantID!, all.id), true);
  // Kept across a reload.
  resetStore();
  assert.equal(grant(g.id)?.bound, true);
});

test('consent for an address no profile has: the slug offered, nothing made; the token endpoint checks resource', () => {
  const id = client('https://claude.ai/api/mcp/auth_callback');
  const { verifier, challenge } = pkce();
  const c = checkRequest({ response_type: 'code', client_id: id, code_challenge: challenge, code_challenge_method: 'S256', resource: `${ORIGIN}/api/public/mcp/helper3` }, ORIGIN);
  assert.ok(c.ok);
  assert.deepEqual(c.info, { clientName: 'Claude', redirectHost: 'claude.ai', local: false, address: `${ORIGIN}/api/public/mcp/helper3`, newSlug: 'helper3' });
  assert.equal(profiles().length, 0);
  assert.equal(profileBySlug('helper3'), undefined);
  // Another profile cannot take that consent either.
  const other = saveProfile({ name: 'Other', permissions: [] }) as Profile;
  assert.deepEqual(approve(c.req, 'Claude', other.id), { error: 'unknown_profile' });
  // Made (as the consent route does, after the owner's step-up-confirmed Allow): then the code works.
  const p = saveProfile({ name: 'Assistant 3', slug: 'helper3', permissions: [] }) as Profile;
  const a = approve(c.req, 'Claude', p.id) as { redirect: string };
  const code = new URL(a.redirect).searchParams.get('code')!;
  assert.deepEqual(token({ grant_type: 'authorization_code', code, client_id: id, code_verifier: verifier, resource: 'https://elsewhere.example/mcp' }, Date.now(), ORIGIN), { ok: false, status: 400, error: 'invalid_target', description: 'resource is not this server' });
  const code2 = new URL((approve(c.req, 'Claude', p.id) as { redirect: string }).redirect).searchParams.get('code')!;
  const t = token({ grant_type: 'authorization_code', code: code2, client_id: id, code_verifier: verifier, resource: `${ORIGIN}/api/public/mcp/helper3` }, Date.now(), ORIGIN);
  assert.ok(t.ok);
  assert.ok(!token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token as string, client_id: id, resource: 'https://elsewhere.example/' }, Date.now(), ORIGIN).ok);
  assert.ok(token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token as string, client_id: id, resource: `${ORIGIN}/api/public/mcp/v1` }, Date.now(), ORIGIN).ok);
});

test('a consent for an address whose profile changed its slug before the code was traded no longer holds', () => {
  const p = saveProfile({ name: 'Avery', permissions: [] }) as Profile;
  const id = client('https://claude.ai/api/mcp/auth_callback');
  const { verifier, challenge } = pkce();
  const c = checkRequest({ response_type: 'code', client_id: id, code_challenge: challenge, code_challenge_method: 'S256', resource: `${ORIGIN}/api/public/mcp/avery` }, ORIGIN);
  assert.ok(c.ok);
  const code = new URL((approve(c.req, 'Claude', p.id) as { redirect: string }).redirect).searchParams.get('code')!;
  saveProfile({ name: 'Avery', slug: 'averyall', permissions: [] }, p.id);
  assert.equal(token({ grant_type: 'authorization_code', code, client_id: id, code_verifier: verifier }, Date.now(), ORIGIN).ok, false);
  assert.equal(grantViews().length, 0);
});
