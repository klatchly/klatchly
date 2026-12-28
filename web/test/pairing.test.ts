import { test } from 'node:test';
import assert from 'node:assert/strict';

// Pairing a mobile app (server/pairing.ts): Settings → Sign-in makes a one-time code after a step-up (a QR of
// klatchly://pair?server=…&code=…); the app trades it, with an Origin header of this site, for a session of its own,
// which every cookie route takes, which never gets a step-up window, and which is listed and signed out like any
// device; the other devices are alerted. A code works once, for 5 minutes, one per session (a new one or Cancel voids
// it, and so does signing that session out); a wrong or old one opens nothing; the exchange is limited per address.
const { createApp } = await import('../server/app.js');
const { config } = await import('../server/config.js');
const { sessions, store } = await import('../server/context.js');
const { sha256 } = await import('../server/sessions.js');
const { addPairCode, pairedDevice, PAIR_CODE_TTL_MS, takePairCode } = await import('../server/pairing.js');
const { fakeBrowser } = await import('./webpush.js');
type Env = import('../server/context.js').Env;

const app: import('hono').Hono<Env> = createApp();
const origin = config().origin;

let n = 0;
function call(path: string, { sid, method = 'GET', body, headers = {}, ip }: { sid?: string; method?: string; body?: unknown; headers?: Record<string, string>; ip?: string } = {}) {
  return app.request(
    path,
    {
      method,
      headers: {
        'x-forwarded-for': ip ?? `198.51.100.${(++n % 250) + 1}`,
        ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}),
        ...(sid ? { cookie: `sid=${sid}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    { incoming: { socket: { remoteAddress: '127.0.0.1' } } },
  );
}
const json = async (r: Response) => ({ status: r.status, body: (await r.json()) as Record<string, any> });
const browser = (authAgo = 0) =>
  store.mutate((s) => {
    const id = sessions.create(s, Date.now(), 'Firefox · Linux');
    s.sessions[s.sessions.length - 1]!.authAt = Date.now() - authAgo;
    return id;
  });
const codeOf = (link: string) => new URL(link.replace('klatchly://', 'https://x/')).searchParams.get('code')!;

test('a code needs a step-up; it is a QR of a klatchly:// link to this server, and is never stored raw', async () => {
  const stale = browser(3600_000);
  const refused = await json(await call('/api/auth/pair', { sid: stale, method: 'POST', body: {} }));
  assert.deepEqual([refused.status, refused.body.error], [403, 'step_up']);
  // Signed out: to the sign-in page, as every session route.
  assert.equal((await call('/api/auth/pair', { method: 'POST', body: {} })).status, 302);

  const sid = browser();
  const r = await call('/api/auth/pair', { sid, method: 'POST', body: {} });
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const { status, body } = await json(r);
  assert.equal(status, 200);
  assert.ok(Buffer.from(body.qr, 'base64').subarray(1, 4).toString() === 'PNG', 'a PNG');
  const link = new URL(body.link.replace('klatchly://', 'https://x/'));
  assert.equal(body.link.split('?')[0], 'klatchly://pair');
  assert.equal(link.searchParams.get('server'), origin);
  assert.match(link.searchParams.get('code')!, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(body.expiresAt > Date.now() && body.expiresAt <= Date.now() + PAIR_CODE_TTL_MS);
  assert.ok(!JSON.stringify(store.read()).includes(link.searchParams.get('code')!), 'hashed in the state');
});

test('the app trades the code once for a session every cookie route takes, never with a step-up window', async () => {
  const sid = browser();
  // Another device with notifications on: told of the pairing.
  const other = browser();
  const phone = fakeBrowser();
  const endpoint = 'https://fcm.googleapis.com/fcm/send/test-paired';
  store.mutate((st) => void (st.push ??= []).push({ id: 'paired-other', sessionHash: sha256(other), endpoint, ...phone.keys, createdAt: Date.now(), lang: 'fr' }));
  const sent: { url: string; body: Buffer }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), body: Buffer.from(init.body as Uint8Array) });
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  const code = codeOf((await json(await call('/api/auth/pair', { sid, method: 'POST', body: {} }))).body.link);
  // Without this site's Origin (a page elsewhere, or none): refused by the origin check, the code kept.
  assert.equal((await call('/api/pair', { method: 'POST', body: { code }, headers: { origin: 'https://evil.example' } })).status, 400);
  let r: Response;
  try {
    r = await call('/api/pair', { method: 'POST', body: { code, name: 'Avery’s iPhone\u202e', platform: 'ios' } });
    for (let i = 0; i < 50 && !sent.some((x) => x.url === endpoint); i++) await new Promise((ok) => setTimeout(ok, 20));
  } finally {
    globalThis.fetch = realFetch;
  }
  const alert = sent.find((x) => x.url === endpoint);
  assert.ok(alert, 'the other device alerted');
  const note = JSON.parse(phone.decrypt(alert.body)) as { notification: { title: string; body: string } };
  assert.equal(note.notification.title, 'App mobile jumelée');
  assert.match(note.notification.body, /Avery’s iPhone · app · iOS/);
  assert.equal(r.headers.get('set-cookie'), null, 'no cookie set: the app keeps the id itself');
  const { status, body } = await json(r);
  assert.equal(status, 200);
  assert.match(body.session, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(body.origin, origin);
  assert.ok(body.expiresAt > Date.now());
  // Used once.
  assert.deepEqual((await json(await call('/api/pair', { method: 'POST', body: { code } }))).body, { error: 'invalid' });

  const app1 = body.session as string;
  const stored = store.read().sessions.find((s) => s.hash === sha256(app1))!;
  assert.deepEqual([stored.method, stored.device, stored.authAt], ['pairing', 'Avery’s iPhone · app · iOS', undefined]);
  // Its cookie opens the API; no sensitive change (no step-up window), not even a new pairing code; not even with a
  // sign-in time set again (a passkey step-up from the app): a paired session never confirms.
  assert.equal((await call('/api/auth/settings', { sid: app1 })).status, 200);
  assert.deepEqual((await json(await call('/api/auth/pair', { sid: app1, method: 'POST', body: {} }))).body, { error: 'step_up' });
  store.mutate((st) => void (st.sessions.find((x) => x.hash === sha256(app1))!.authAt = Date.now()));
  assert.equal((await json(await call('/api/auth/settings', { sid: app1 }))).body.stepUp.leftMs, 0);
  assert.deepEqual((await json(await call('/api/auth/pair', { sid: app1, method: 'POST', body: {} }))).body, { error: 'step_up' });
  // Listed among the devices, and signed out from the browser like any other.
  const listed = (await json(await call('/api/auth/settings', { sid }))).body.devices as { id: string; method: string; device: string }[];
  const mine = listed.find((d) => d.method === 'pairing' && d.device === 'Avery’s iPhone · app · iOS')!;
  assert.ok(mine);
  assert.equal((await call(`/api/auth/sessions/${mine.id}`, { sid, method: 'DELETE' })).status, 200);
  assert.equal(sessions.validate(app1), null);
});

test('wrong, malformed or expired codes open nothing; unknown fields are refused; the exchange is limited per address', async () => {
  const bad = async (body: unknown, ip?: string) => (await call('/api/pair', { method: 'POST', body, ...(ip ? { ip } : {}) })).status;
  const pairedNow = () => store.read().sessions.filter((x) => x.method === 'pairing').length;
  const before = pairedNow();
  assert.equal(await bad({ code: 'A'.repeat(43) }), 400);
  assert.equal(await bad({ code: 'short' }), 400);
  assert.equal(await bad({ code: 42 }), 400);
  const owner = browser();
  const ownerHash = sha256(owner);
  const fresh = store.mutate((s) => addPairCode(s, ownerHash));
  assert.equal(await bad({ code: fresh, extra: 1 }), 400);
  assert.equal(await bad({ code: fresh, platform: 'windows' }), 400);
  assert.equal(await bad({ code: fresh, name: 7 }), 400);
  // Expired.
  const old = store.mutate((s) => addPairCode(s, sha256(browser()), Date.now() - PAIR_CODE_TTL_MS - 1));
  assert.equal(await bad({ code: old }), 400);
  assert.equal(pairedNow(), before, 'no app session opened');
  // One code per session: a new one voids the one before.
  const first = store.mutate((s) => addPairCode(s, ownerHash));
  const second = store.mutate((s) => addPairCode(s, ownerHash));
  assert.equal(store.mutate((s) => takePairCode(s, first)), false);
  assert.equal(store.mutate((s) => takePairCode(s, second)), true);
  // Cancel voids it; so does signing out the session that showed it.
  const shown = codeOf((await json(await call('/api/auth/pair', { sid: owner, method: 'POST', body: {} }))).body.link);
  assert.equal((await call('/api/auth/pair', { sid: owner, method: 'DELETE' })).status, 200);
  assert.equal(await bad({ code: shown }), 400);
  const third = codeOf((await json(await call('/api/auth/pair', { sid: owner, method: 'POST', body: {} }))).body.link);
  sessions.revoke(ownerHash);
  assert.equal(await bad({ code: third }), 400, 'its session gone: the code is void');
  // Ten tries per address in ten minutes.
  const ip = '192.0.2.77';
  const tries = [];
  for (let i = 0; i < 11; i++) tries.push(await bad({ code: 'B'.repeat(43) }, ip));
  assert.deepEqual([tries[9], tries[10]], [400, 429]);
});

test('the device name shown: sanitized, with the platform', () => {
  assert.equal(pairedDevice('Pixel 9', 'android'), 'Pixel 9 · app · Android');
  assert.equal(pairedDevice(undefined, undefined), 'Klatchly · app');
  assert.equal(pairedDevice('‮\u0000', 'ios'), 'Klatchly · app · iOS');
  assert.equal(pairedDevice('x'.repeat(100), 'ios').length, 60 + ' · app · iOS'.length);
});
