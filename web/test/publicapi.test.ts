import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { createApp } from '../server/app.js';
import { chatFormatting } from '../server/chatactor.js';
import { chatReader, SEARCH_MAX } from '../server/chatread.js';
import { config } from '../server/config.js';
import { sessions, store, type Env } from '../server/context.js';
import { Registry, space, type ServerPackage } from '../server/registry.js';
import { fakeSource, testPackage as definePackage } from './fakesource.js';

// A space's public API (ServerSpace.publicRoutes, API 2.2): mounted at /api/public/<id>/ before the origin check and
// the session guard (the cookie never read), 64 KB at most, 404 while off; its OAuth metadata (ServerSpace.oauth)
// served at every well-known variant clients try. And the other 2.2 additions: ChatReader.searchMessages across
// connectors, ChatInfo.formatting (chatFormatting).

const sid = store.mutate((s) => sessions.create(s));
const seen: { session?: string }[] = [];

function build(over: { oauth?: boolean; second?: boolean } = {}) {
  const fake = fakeSource();
  const routes = new Hono<Env>()
    .post('/v1', async (c) => {
      seen.push({ session: c.get('session') });
      return c.json({ got: (await c.req.text()).length });
    })
    .get('/hello', (c) => c.json({ hello: true }));
  const meta = {
    authorizationServer: (origin: string) => ({ issuer: `${origin}/api/public/pub` }),
    protectedResource: (origin: string) => ({ resource: `${origin}/api/public/pub/v1` }),
  };
  const mk = (id: string): ServerPackage =>
    definePackage({ id, modules: [space({ id, path: `/${id}`, publicRoutes: routes, ...(over.oauth === false ? {} : { oauth: meta }) })] });
  const registry = new Registry([fake.pkg, mk('pub'), ...(over.second ? [mk('pub2')] : [])]);
  return { app: createApp(registry), registry };
}

const req = (app: ReturnType<typeof createApp>, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
  app.request(path, { method: init.method ?? 'GET', headers: init.headers ?? {}, ...(init.body !== undefined ? { body: init.body } : {}) });

test('public API: no session, no Origin needed, the cookie never read; 404 off and outside its routes; 64 KB cap', async () => {
  const { app, registry } = build();
  await registry.start();
  seen.length = 0;
  // A POST from anywhere (no Origin) with a valid cookie: answered, and the session never resolved.
  const r = await req(app, '/api/public/pub/v1', { method: 'POST', headers: { cookie: `sid=${sid}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { got: 2 });
  assert.deepEqual(seen, [{ session: undefined }]);
  assert.equal((await req(app, '/api/public/pub/hello')).status, 200);
  // Unknown ids and paths under the prefix: 404 JSON, never the shell.
  for (const p of ['/api/public/nope/v1', '/api/public/pub/nope', '/api/public/']) assert.equal((await req(app, p)).status, 404, p);
  // Too big: refused before the module.
  const big = await req(app, '/api/public/pub/v1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(64 * 1024 + 1) });
  assert.equal(big.status, 413);
  // The details say the package has a public API.
  assert.equal(registry.details().packages.find((p) => p.id === 'pub')?.publicApi, true);
  // Off: 404, metadata gone too.
  await registry.setEnabled('pub', false);
  assert.equal((await req(app, '/api/public/pub/hello')).status, 404);
  assert.equal((await req(app, '/.well-known/oauth-protected-resource/api/public/pub/v1')).status, 404);
  await registry.stop();
});

test('OAuth metadata: every well-known variant answers, with the space path or alone; no-store, CORS open', async () => {
  const { app, registry } = build();
  await registry.start();
  const origin = config().origin;
  for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/api/public/pub', '/.well-known/openid-configuration', '/.well-known/openid-configuration/api/public/pub']) {
    const r = await req(app, p);
    assert.equal(r.status, 200, p);
    assert.deepEqual(await r.json(), { issuer: `${origin}/api/public/pub` }, p);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
  }
  for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/public/pub/v1', '/.well-known/oauth-protected-resource/api/public/pub']) {
    const r = await req(app, p);
    assert.equal(r.status, 200, p);
    assert.deepEqual(await r.json(), { resource: `${origin}/api/public/pub/v1` }, p);
  }
  assert.equal((await req(app, '/.well-known/oauth-protected-resource/api/public/other/v1')).status, 404);
  await registry.stop();
  // 2.3: the protected resource metadata is asked for the path read after the well-known name (one per address); an
  // implementation written for 2.2 (above) ignores it.
  const asked: (string | undefined)[] = [];
  const perPath = new Registry([
    fakeSource().pkg,
    definePackage({
      id: 'pub',
      modules: [space({ id: 'pub', path: '/pub', publicRoutes: new Hono<Env>(), oauth: { authorizationServer: () => ({}), protectedResource: (o: string, path?: string) => (asked.push(path), { resource: `${o}${path || '/api/public/pub/v1'}` }) } })],
    }),
  ]);
  const perApp = createApp(perPath);
  await perPath.start();
  const named = await req(perApp, '/.well-known/oauth-protected-resource/api/public/pub/james');
  assert.deepEqual(await named.json(), { resource: `${origin}/api/public/pub/james` });
  await req(perApp, '/.well-known/oauth-protected-resource');
  assert.deepEqual(asked, ['/api/public/pub/james', '']);
  await perPath.stop();
  // Two spaces with metadata: the address without a path names none of them.
  const two = build({ second: true });
  await two.registry.start();
  assert.equal((await req(two.app, '/.well-known/oauth-authorization-server')).status, 404);
  assert.equal((await req(two.app, '/.well-known/oauth-authorization-server/api/public/pub2')).status, 200);
  await two.registry.stop();
  // None: 404.
  const none = build({ oauth: false });
  await none.registry.start();
  assert.equal((await req(none.app, '/.well-known/oauth-authorization-server')).status, 404);
  await none.registry.stop();
});

test('publicRoutes and oauth: spaces only; oauth only with publicRoutes; "public" is a reserved id', () => {
  const meta = { authorizationServer: () => ({}), protectedResource: () => ({}) };
  assert.throws(() => new Registry([fakeSource().pkg, definePackage({ id: 'o', modules: [space({ id: 'o', path: '/o', oauth: meta })] })]), /oauth needs a space with publicRoutes/);
  assert.throws(() => new Registry([fakeSource().pkg, definePackage({ id: 'public', modules: [space({ id: 'public', path: '/public' })] })]));
});

test('searchMessages: every connector on, or the chats asked each of its own; merged newest first, capped; one failing left out', async () => {
  const at = (m: number) => new Date(Date.UTC(2026, 10, 1, 0, m)).toISOString();
  const asked: string[] = [];
  const a = fakeSource({
    searchMessages: async (q) => {
      asked.push(`a ${q.query} ${(q.chatIDs ?? []).join(',')}`);
      return { items: [{ id: '1', chatID: 'a1', text: 'hello a', timestamp: at(1), senderName: 'Ann' }, { id: '2', text: 'no chat id' }], hasMore: false, oldestCursor: null, newestCursor: null } as never;
    },
  });
  const b = fakeSource(
    {
      owns: (id) => id.startsWith('b'),
      ownsAccount: (id) => id === 'bb',
      searchMessages: async (q) => {
        asked.push(`b ${q.query} ${(q.chatIDs ?? []).join(',')}`);
        return { items: [{ id: '3', chatID: 'b1', text: 'hello b', timestamp: at(5) }], hasMore: false, oldestCursor: null, newestCursor: null } as never;
      },
    },
    'bb',
  );
  const registry = new Registry([a.pkg, b.pkg]);
  await registry.start();
  const r = chatReader('t');
  assert.deepEqual(await r.searchMessages('   '), []);
  const all = await r.searchMessages('hello');
  assert.deepEqual(all.map((h) => [h.chatID, h.text]), [['b1', 'hello b'], ['a1', 'hello a']]);
  assert.deepEqual(asked.sort(), ['a hello ', 'b hello ']);
  asked.length = 0;
  const only = await r.searchMessages('hello', { chatIDs: ['b1', 'b2'], limit: 1 });
  assert.deepEqual(only.map((h) => h.chatID), ['b1']);
  assert.deepEqual(asked, ['b hello b1,b2']);
  assert.ok(SEARCH_MAX >= 20);
  await registry.stop();
  // One connector down: the other's hits; all down: the error.
  const down = fakeSource({ searchMessages: async () => Promise.reject(new Error('down')) });
  const r2 = new Registry([down.pkg, b.pkg]);
  await r2.start();
  assert.deepEqual((await r.searchMessages('hello')).map((h) => h.chatID), ['b1']);
  await r2.setEnabled('bb', false);
  await assert.rejects(r.searchMessages('hello'));
  await r2.stop();
});

test('chatFormatting: Instagram shows none, the capabilities as listed, otherwise none unless the connector displays Markdown', () => {
  assert.deepEqual(chatFormatting({ network: 'Instagram', capabilities: { formatting: { bold: 2 } } }, true), {});
  assert.deepEqual(chatFormatting({ network: 'WhatsApp', capabilities: { formatting: { bold: 2, italic: 2, headers: 0, x: 'no' } } }, false), { bold: 2, italic: 2, headers: 0 });
  assert.equal(chatFormatting({ network: 'Matrix', capabilities: {} }, true), null);
  assert.deepEqual(chatFormatting({ network: 'LINE' }, false), {});
});
