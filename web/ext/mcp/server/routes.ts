import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { clientIp, jsonObject, log, requireStepUp, stepUpState, type Env } from '#core/sdk.js';
import { slugOK, type McpState, type ProfileDraft } from '../shapes.js';
import { activity } from './activity.js';
import { pickList, resetCatalog } from './caps.js';
import { dropDraft, listDrafts } from './drafts.js';
import { limits } from './limits.js';
import { approve, checkRequest, deny, endpointOf, ISSUER_PATH, revokeGrant } from './oauth.js';
import { origin } from './publicapi.js';
import { forgetSends } from './sent.js';
import { cleanName, parseProfile } from './scope.js';
import { client, createToken, deleteProfile, forgetUnusedClients, grantViews, profiles, revokeToken, saveProfile, tokenViews, unusedClientCount, updateGrant } from './store.js';

// Settings → Agents (MCP) and the OAuth consent page, at /api/mcp/ behind the passkey session and the origin check
// (the registry mounts it):
//   GET    state               profiles, tokens and connections (never a token or a hash), recent activity, drafts;
//   GET    chats               every chat for the profile editor's picker (id, title, network, connector, type);
//   POST   profiles            a new profile (step-up: it decides what an agent sees and may do);
//   PUT    profiles/:id        changes one (step-up); DELETE profiles/:id: one no token or connection uses;
//   POST   tokens              { name, profileID }: a token, after a step-up, shown in this answer only;
//   DELETE tokens/:id          revokes one;
//   PUT    grants/:id          { profileID, name? }: a connection's view, changed live (step-up);
//   DELETE grants/:id          ends a connection;
//   DELETE clients             forgets the registered apps that hold no connection;
//   GET    consent?<query>     the authorization request checked: who asks, where it returns, and for a profile's
//                              address that profile (fixed) or the slug a new one would take;
//   POST   consent             { query, name, profileID, allow, profile? }: the owner's answer (step-up to allow) →
//                              { redirect }; `profile`: the profile made right there, for an address no profile has
//                              or, at the generic address, instead of picking one (profileID then empty);
//                              at a profile's address, profileID must be the one the page showed (else 409
//                              profile_changed: the address moved to another profile meanwhile);
//   DELETE drafts/:id          drops a proposed reply.
// Taking access away (revoke, delete) never needs a step-up.

const small = bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });
const profileBody = bodyLimit({ maxSize: 48 * 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });

export const mcpState = (): McpState => ({
  profiles: profiles(),
  tokens: tokenViews(),
  grants: grantViews(),
  activity: activity().slice(0, 50),
  drafts: listDrafts(),
  endpoint: endpointOf(origin()),
  addressBase: `${origin()}${ISSUER_PATH}/`,
  unusedClients: unusedClientCount(),
});

const who = (c: Context<Env>) => ({ session: (c.get('session') ?? '').slice(0, 12), ip: clientIp(c) });

const FAILED = Symbol('failed');
/** Runs a change of the state file; a failed write answers 500 (logged without content). */
function saving<T>(f: () => T): T | typeof FAILED {
  try {
    return f();
  } catch {
    log('mcp', 'state not saved');
    return FAILED;
  }
}

/** A profile from a request body (no id: the route gives it); 'bad_slug' for an address name that cannot be one. */
function draftOf(v: unknown): ProfileDraft | 'bad_slug' | null {
  if (v && typeof v === 'object' && 'slug' in v && !slugOK((v as { slug: unknown }).slug)) return 'bad_slug';
  const p = parseProfile(v, 'p-00000000');
  if (!p) return null;
  const { id: _, ...rest } = p;
  return rest;
}
const bodyProfile = async (c: Context<Env>) => draftOf(await jsonObject(c));

const PROFILE_ID = ':id{p-[a-f0-9]{8}}';

export const mcpRoutes = new Hono<Env>()
  .get('/state', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(mcpState());
  })
  .get('/chats', async (c) => {
    try {
      return c.json({ chats: await pickList() });
    } catch {
      return c.json({ error: 'failed' }, 502);
    }
  })
  .post('/profiles', requireStepUp, profileBody, async (c) => {
    const p = await bodyProfile(c);
    if (!p || p === 'bad_slug') return c.json({ error: p ?? 'bad_request' }, 400);
    const made = saving(() => saveProfile(p));
    resetCatalog();
    if (made === FAILED) return c.json({ error: 'save_failed' }, 500);
    if (made === 'slug_taken') return c.json({ error: 'slug_taken' }, 409);
    if (!made) return c.json({ error: 'too_many' }, 409);
    log('mcp', 'profile created', { id: made.id, permissions: made.permissions.join(',') || 'read', ...who(c) });
    return c.json(mcpState());
  })
  .put(`/profiles/${PROFILE_ID}`, requireStepUp, profileBody, async (c) => {
    const id = c.req.param('id');
    const p = await bodyProfile(c);
    if (!p || p === 'bad_slug') return c.json({ error: p ?? 'bad_request' }, 400);
    const saved = saving(() => saveProfile(p, id));
    resetCatalog();
    if (saved === FAILED) return c.json({ error: 'save_failed' }, 500);
    if (saved === 'slug_taken') return c.json({ error: 'slug_taken' }, 409);
    if (!saved) return c.json({ error: 'not_found' }, 404);
    log('mcp', 'profile changed', { id, permissions: saved.permissions.join(',') || 'read', ...who(c) });
    return c.json(mcpState());
  })
  .delete(`/profiles/${PROFILE_ID}`, (c) => {
    const id = c.req.param('id');
    const r = saving(() => deleteProfile(id));
    if (r === FAILED) return c.json({ error: 'save_failed' }, 500);
    if (r === 'gone') return c.json({ error: 'not_found' }, 404);
    if (r === 'in_use') return c.json({ error: 'in_use' }, 409);
    log('mcp', 'profile deleted', { id, ...who(c) });
    return c.json(mcpState());
  })
  .post('/tokens', async (c, next) => (limits.create.allow(clientIp(c)) ? next() : c.json({ error: 'rate_limited' }, 429)), requireStepUp, small, async (c) => {
    const body = await jsonObject(c);
    const name = cleanName(body?.name);
    const profileID = typeof body?.profileID === 'string' ? body.profileID : '';
    if (!body || !name || Object.keys(body).some((k) => k !== 'name' && k !== 'profileID')) return c.json({ error: 'bad_request' }, 400);
    if (!profiles().some((p) => p.id === profileID)) return c.json({ error: 'unknown_profile' }, 400);
    const made = saving(() => createToken(name, profileID));
    if (made === FAILED) return c.json({ error: 'save_failed' }, 500);
    if (!made) return c.json({ error: 'too_many' }, 409);
    log('mcp', 'token created', { id: made.item.id, profile: profileID, ...who(c) });
    c.header('Cache-Control', 'no-store');
    return c.json({ ...made, state: mcpState() });
  })
  .delete('/tokens/:id{t-[a-f0-9]{8}}', (c) => {
    const id = c.req.param('id');
    const gone = saving(() => revokeToken(id));
    if (gone === FAILED) return c.json({ error: 'save_failed' }, 500);
    if (!gone) return c.json({ error: 'not_found' }, 404);
    forgetSends(id);
    log('mcp', 'token revoked', { id, ...who(c) });
    return c.json(mcpState());
  })
  .put('/grants/:id{g-[a-f0-9]{8}}', requireStepUp, small, async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    const profileID = typeof body?.profileID === 'string' ? body.profileID : '';
    const name = body?.name === undefined ? undefined : cleanName(body.name);
    if (!body || name === null || Object.keys(body).some((k) => k !== 'name' && k !== 'profileID')) return c.json({ error: 'bad_request' }, 400);
    if (!profiles().some((p) => p.id === profileID)) return c.json({ error: 'unknown_profile' }, 400);
    const ok = saving(() => updateGrant(id, profileID, name));
    resetCatalog();
    if (ok === FAILED) return c.json({ error: 'save_failed' }, 500);
    if (ok === 'bound') return c.json({ error: 'bound' }, 409);
    if (!ok) return c.json({ error: 'not_found' }, 404);
    log('mcp', 'connection changed', { id, profile: profileID, ...who(c) });
    return c.json(mcpState());
  })
  .delete('/grants/:id{g-[a-f0-9]{8}}', (c) => {
    const id = c.req.param('id');
    const gone = saving(() => revokeGrant(id));
    if (gone === FAILED) return c.json({ error: 'save_failed' }, 500);
    if (!gone) return c.json({ error: 'not_found' }, 404);
    log('mcp', 'connection ended', { id, ...who(c) });
    return c.json(mcpState());
  })
  .delete('/clients', (c) => {
    const n = saving(() => forgetUnusedClients());
    if (n === FAILED) return c.json({ error: 'save_failed' }, 500);
    log('mcp', 'unused clients forgotten', { count: n, ...who(c) });
    return c.json(mcpState());
  })
  .get('/consent', (c) => {
    const r = checkRequest(c.req.query(), origin());
    c.header('Cache-Control', 'no-store');
    return r.ok ? c.json(r.info) : c.json({ error: r.error }, 400);
  })
  .post('/consent', profileBody, async (c) => {
    const body = await jsonObject(c);
    const query = body?.query;
    if (!body || !query || typeof query !== 'object' || Array.isArray(query) || typeof body.allow !== 'boolean') return c.json({ error: 'bad_request' }, 400);
    const q: Record<string, string> = {};
    for (const [k, v] of Object.entries(query as Record<string, unknown>)) if (typeof v === 'string') q[k] = v;
    const r = checkRequest(q, origin());
    if (!r.ok) return c.json({ error: r.error }, 400);
    if (!body.allow) {
      // Refusing makes nothing (no profile, no code), whatever the page sent.
      log('mcp', 'consent refused', { client: r.req.clientID.slice(0, 8), ...who(c) });
      return c.json({ redirect: deny(r.req) });
    }
    // Saying yes opens the chats to an agent (and may make a profile): a recent sign-in or step-up, as for a token
    // or a profile made in Settings.
    if (stepUpState(c).leftMs <= 0) return c.json({ error: 'step_up' }, 403);
    const name = body.name === undefined || body.name === '' ? r.info.clientName : cleanName(body.name);
    if (!name) return c.json({ error: 'bad_request' }, 400);
    let profileID = typeof body.profileID === 'string' ? body.profileID : '';
    if (r.info.profile) {
      // A profile's address: that profile, and only the one the page showed (fixed). The address may have moved to
      // another profile since the page loaded: its rules were never shown, so nothing is made (the page reloads).
      if (body.profile !== undefined) return c.json({ error: 'slug_taken' }, 409);
      if (profileID !== r.info.profile.id) return c.json({ error: 'profile_changed' }, 409);
    } else if (r.req.slug !== undefined) {
      // The page showed a profile at this address, which no profile has any more: the same.
      if (body.profile === undefined && profileID) return c.json({ error: 'profile_changed' }, 409);
      // An address no profile has: the owner makes it here (its rules from the page, its slug the address's), then
      // the connection. Nothing is made without this explicit, step-up-confirmed answer.
      const draft = draftOf(body.profile);
      if (!draft || draft === 'bad_slug') return c.json({ error: body.profile === undefined ? 'unknown_profile' : 'bad_request' }, 400);
      if (draft.slug !== undefined && draft.slug !== r.req.slug) return c.json({ error: 'bad_request' }, 400);
      if (!client(r.req.clientID)) return c.json({ error: 'unknown_client' }, 400);
      const made = saving(() => saveProfile({ ...draft, slug: r.req.slug }));
      resetCatalog();
      if (made === FAILED) return c.json({ error: 'save_failed' }, 500);
      if (made === 'slug_taken') return c.json({ error: 'slug_taken' }, 409);
      if (!made) return c.json({ error: 'too_many' }, 409);
      log('mcp', 'profile created at consent', { id: made.id, permissions: made.permissions.join(',') || 'read', ...who(c) });
      profileID = made.id;
    } else if (body.profile !== undefined) {
      // The generic address, and the owner makes a new profile right here instead of picking one (its rules and slug
      // from the page, checked as in Settings), then the connection: not bound to it (the generic address's
      // connections all stay movable in Settings). Nothing is made without this explicit, step-up-confirmed answer.
      if (profileID) return c.json({ error: 'bad_request' }, 400);
      const draft = draftOf(body.profile);
      if (!draft || draft === 'bad_slug') return c.json({ error: 'bad_request' }, 400);
      if (!client(r.req.clientID)) return c.json({ error: 'unknown_client' }, 400);
      const made = saving(() => saveProfile(draft));
      resetCatalog();
      if (made === FAILED) return c.json({ error: 'save_failed' }, 500);
      if (made === 'slug_taken') return c.json({ error: 'slug_taken' }, 409);
      if (!made) return c.json({ error: 'too_many' }, 409);
      log('mcp', 'profile created at consent', { id: made.id, permissions: made.permissions.join(',') || 'read', ...who(c) });
      profileID = made.id;
    }
    const out = saving(() => approve(r.req, name, profileID));
    if (out === FAILED) return c.json({ error: 'save_failed' }, 500);
    if ('error' in out) return c.json({ error: out.error }, 400);
    c.header('Cache-Control', 'no-store');
    return c.json(out);
  })
  .delete('/drafts/:id{d-[a-f0-9]{8}}', (c) => {
    const gone = saving(() => dropDraft(c.req.param('id')));
    if (gone === FAILED) return c.json({ error: 'save_failed' }, 500);
    if (!gone) return c.json({ error: 'not_found' }, 404);
    return c.json(mcpState());
  });
