import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

// A paired app's step-up (server/appstepup.ts): the app asks for a ticket with its session and a PKCE challenge; the
// page /step-up/app (no session) gets assertion options for the ticket and confirms with the owner's passkey; the app
// redeems the confirmation with its verifier, and its session may then make sensitive changes for STEP_UP_MS. A
// ticket works once, for a few minutes, for its session only; a challenge of a ticket is for that ticket only (never
// a sign-in, never a browser's step-up, never another ticket); wrong assertions void it; the page and the app are
// limited; the other devices are alerted; the logs hold no ticket, verifier, session id or assertion.
const { createApp } = await import('../server/app.js');
const { config } = await import('../server/config.js');
const { sessions, store } = await import('../server/context.js');
const { addEnrollCode, newEnrollCode, sha256 } = await import('../server/sessions.js');
const { clearEnrollLimits } = await import('../server/webauthn.js');
const { STEP_UP_MS, stepUpLeft } = await import('../server/auth.js');
const { APP_STEP_UP_CALLBACK, APP_STEP_UP_PAGE, APP_STEP_UP_REDEEM_MS, APP_STEP_UP_TTL_MS, clearTickets, newTicket } = await import('../server/appstepup.js');
const { SoftAuthenticator } = await import('./softauthn.js');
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
const post = async (path: string, body: unknown, sid?: string, ip?: string) => json(await call(path, { method: 'POST', body, sid, ip }));

const browser = () => store.mutate((s) => sessions.create(s, Date.now(), 'Firefox · Linux'));
/** A paired app's session, as pairing.ts opens it (no authAt). */
const phone = (device = 'Test phone · app · iOS') =>
  store.mutate((s) => {
    const id = sessions.create(s, Date.now(), device, 'pairing');
    delete s.sessions.find((x) => x.hash === sha256(id))!.authAt;
    return id;
  });
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
const ticketOf = (url: string) => new URLSearchParams(new URL(url).hash.slice(1)).get('ticket')!;
/** A new ticket for the app session `sid`: the raw ticket and its verifier. */
async function ask(sid: string, ip?: string) {
  const p = pkce();
  const r = await post('/api/auth/app-step-up', { challenge: p.challenge }, sid, ip);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { ticket: ticketOf(r.body.url), ...p };
}
const options = (ticket: string, ip?: string) => post('/api/app-step-up/options', { ticket }, undefined, ip);
const userHandle = () => store.read().userHandle;
const left = (sid: string) => stepUpLeft(store.read(), sha256(sid));

const key = new SoftAuthenticator(origin, config().rpID);
const stranger = new SoftAuthenticator(origin, config().rpID);

/** The page's whole confirmation, with `k`; the confirm answer. */
async function confirm(ticket: string, k = key, bend: Parameters<InstanceType<typeof SoftAuthenticator>['assert']>[2] = {}) {
  const o = await options(ticket);
  assert.equal(o.status, 200, JSON.stringify(o.body));
  return post('/api/app-step-up/confirm', { ticket, response: k.assert(o.body.options, userHandle(), bend) });
}

test('no passkey yet: nothing to confirm with', async () => {
  const sid = phone();
  assert.deepEqual((await post('/api/auth/app-step-up', { challenge: pkce().challenge }, sid)).body, { error: 'no_passkey' });
});

test('setup: the owner enrolls a passkey', async () => {
  clearEnrollLimits();
  const c = newEnrollCode();
  store.mutate((s) => addEnrollCode(s, c, 10 * 60_000));
  const o = await post('/api/enroll/options', { code: c });
  assert.equal((await post('/api/enroll/verify', { code: c, response: key.register(o.body as { challenge: string }) })).status, 200);
});

test('asking: a paired app only, with a well-formed challenge; the page address carries the ticket in its fragment', async () => {
  // Signed out: to the sign-in page, as every session route; another site: refused by the origin check.
  assert.equal((await call('/api/auth/app-step-up', { method: 'POST', body: { challenge: pkce().challenge } })).status, 302);
  const sid = phone();
  assert.equal((await call('/api/auth/app-step-up', { sid, method: 'POST', body: { challenge: pkce().challenge }, headers: { origin: 'https://evil.example' } })).status, 400);
  // A browser confirms on its own page: no ticket for it.
  assert.deepEqual((await post('/api/auth/app-step-up', { challenge: pkce().challenge }, browser())).body, { error: 'not_app' });
  for (const body of [{}, { challenge: 'short' }, { challenge: 42 }, { challenge: pkce().challenge, extra: 1 }, { challenge: pkce().challenge, redirect: 'https://evil.example' }]) {
    assert.deepEqual((await post('/api/auth/app-step-up', body, sid)).body, { error: 'invalid' }, JSON.stringify(body));
  }
  const { challenge } = pkce();
  const r = await call('/api/auth/app-step-up', { sid, method: 'POST', body: { challenge } });
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const { status, body } = await json(r);
  assert.equal(status, 200);
  const url = new URL(body.url);
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, APP_STEP_UP_PAGE);
  assert.equal(url.search, '', 'nothing in the query (access logs)');
  assert.match(ticketOf(body.url), /^[A-Za-z0-9_-]{43}$/);
  assert.ok(body.expiresAt > Date.now() && body.expiresAt <= Date.now() + APP_STEP_UP_TTL_MS);
  assert.ok(!JSON.stringify(store.read()).includes(ticketOf(body.url)), 'never in the state file');
  // The page itself: the boot entry, with or without a session (an ephemeral sheet has none).
  assert.equal((await call(APP_STEP_UP_PAGE)).status, 200);
  assert.equal((await call(APP_STEP_UP_PAGE, { sid })).status, 200);
});

test('the whole flow: passkey on the page, then the app redeems with its verifier; a window for that session only, the others alerted, nothing secret logged', async () => {
  const sid = phone('Test phone · app · iOS');
  const other = browser();
  const pushed = fakeBrowser();
  const endpoint = 'https://fcm.googleapis.com/fcm/send/test-app-step-up';
  store.mutate((st) => void (st.push ??= []).push({ id: 'app-step-up-other', sessionHash: sha256(other), endpoint, ...pushed.keys, createdAt: Date.now(), lang: 'en' }));
  const sent: { url: string; body: Buffer }[] = [];
  const realFetch = globalThis.fetch;
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  // Seen and passed on (the test runner reports through this process's stdout too).
  process.stdout.write = ((s: string | Uint8Array, ...rest: never[]) => (lines.push(String(s)), write(s, ...rest))) as typeof process.stdout.write;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), body: Buffer.from(init.body as Uint8Array) });
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  let t!: Awaited<ReturnType<typeof ask>>;
  let o!: Awaited<ReturnType<typeof options>>;
  let assertion!: ReturnType<typeof key.assert>;
  let redeemed!: Awaited<ReturnType<typeof post>>;
  try {
    t = await ask(sid, '203.0.113.7');
    assert.equal(left(sid), 0, 'nothing before the passkey');
    o = await options(t.ticket);
    assert.equal(o.status, 200);
    assert.equal(o.body.device, 'Test phone · app · iOS', 'the page names the app that asks');
    // …when and from where it asked, and that the page is on another network (a warning on the page).
    assert.equal(o.body.from, '203.0.113.7');
    assert.ok(o.body.askedAgoS >= 0 && o.body.askedAgoS < 5);
    assert.equal(o.body.sameNetwork, false);
    assert.equal(o.body.options.userVerification, 'required');
    assert.equal(o.body.options.rpId, config().rpID);
    // Redeeming before the passkey: pending, the ticket kept.
    assert.deepEqual((await post('/api/auth/app-step-up/redeem', { verifier: t.verifier }, sid)).body, { error: 'pending' });
    assertion = key.assert(o.body.options, userHandle());
    const c = await post('/api/app-step-up/confirm', { ticket: t.ticket, response: assertion });
    assert.deepEqual([c.status, c.body], [200, { ok: true }]);
    // Confirmed only: the window opens when the app redeems.
    assert.equal(left(sid), 0);
    redeemed = await post('/api/auth/app-step-up/redeem', { verifier: t.verifier }, sid, '203.0.113.8');
    for (let i = 0; i < 50 && !sent.some((x) => x.url === endpoint); i++) await new Promise((ok) => setTimeout(ok, 20));
  } finally {
    globalThis.fetch = realFetch;
    process.stdout.write = write;
  }
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
  assert.equal(redeemed.body.ok, true);
  assert.ok(redeemed.body.leftMs > STEP_UP_MS - 5000 && redeemed.body.leftMs <= STEP_UP_MS);
  assert.ok(left(sid) > 0);
  // The sensitive routes now take the app's session (a pairing code here), and say how long is left.
  assert.ok((await json(await call('/api/auth/stepup', { sid }))).body.leftMs > 0);
  assert.equal((await call('/api/auth/pair', { sid, method: 'POST', body: {} })).status, 200);
  // Then it closes like a browser's.
  assert.equal(stepUpLeft(store.read(), sha256(sid), Date.now() + STEP_UP_MS + 1), 0);
  // The other device is told, never the app itself.
  const alert = sent.find((x) => x.url === endpoint);
  assert.ok(alert, 'the other device alerted');
  const note = JSON.parse(pushed.decrypt(alert.body)) as { notification: { title: string; body: string } };
  assert.equal(note.notification.title, 'Sensitive changes allowed from the app');
  assert.match(note.notification.body, /Test phone · app · iOS/);
  assert.match(note.notification.body, /from 203\.0\.113\.8/, 'the address that got the window');
  // Logs: what happened, never the ticket, the verifier, the challenge, the session id or the assertion.
  const log = lines.join('');
  assert.match(log, /app step-up asked/);
  assert.match(log, /app step-up confirmed/);
  assert.match(log, /app step-up ok/);
  for (const secret of [t.ticket, t.verifier, t.challenge, sid, assertion.response.signature, assertion.response.clientDataJSON, o.body.options.challenge]) {
    assert.ok(!log.includes(secret), 'nothing secret in the logs');
  }
  // Single use: the ticket is gone for the page and for the app.
  assert.deepEqual((await options(t.ticket)).body, { error: 'invalid' });
  assert.deepEqual((await post('/api/app-step-up/confirm', { ticket: t.ticket, response: assertion })).body, { error: 'invalid' });
  assert.deepEqual((await post('/api/auth/app-step-up/redeem', { verifier: t.verifier }, sid)).body, { error: 'invalid' });
});

test('binding: a ticket opens a window for its own session only, with its own verifier', async () => {
  const a = phone();
  const b = phone();
  const t = await ask(a);
  assert.equal((await confirm(t.ticket)).status, 200);
  // Another app session with A's verifier: it has no ticket; a browser session: not an app.
  assert.deepEqual((await post('/api/auth/app-step-up/redeem', { verifier: t.verifier }, b)).body, { error: 'invalid' });
  assert.deepEqual((await post('/api/auth/app-step-up/redeem', { verifier: t.verifier }, browser())).body, { error: 'not_app' });
  assert.equal(left(b), 0);
  // A's own call still works after those.
  assert.equal((await post('/api/auth/app-step-up/redeem', { verifier: t.verifier }, a)).status, 200);
  assert.ok(left(a) > 0);
  assert.equal(left(b), 0);

  // A wrong verifier voids the ticket: the right one after it opens nothing.
  const c = phone();
  const tc = await ask(c);
  assert.equal((await confirm(tc.ticket)).status, 200);
  assert.deepEqual((await post('/api/auth/app-step-up/redeem', { verifier: pkce().verifier }, c)).body, { error: 'invalid' });
  assert.deepEqual((await post('/api/auth/app-step-up/redeem', { verifier: tc.verifier }, c)).body, { error: 'invalid' });
  assert.equal(left(c), 0);
  for (const body of [{}, { verifier: 'short' }, { verifier: tc.verifier, ticket: tc.ticket }]) {
    assert.deepEqual((await post('/api/auth/app-step-up/redeem', body, c)).body, { error: 'invalid' }, JSON.stringify(body));
  }

  // A new ticket voids the one before.
  const d = phone();
  const first = await ask(d);
  const second = await ask(d);
  assert.deepEqual((await options(first.ticket)).body, { error: 'invalid' });
  assert.equal((await options(second.ticket)).status, 200);

  // Its session signed out meanwhile: the page cannot confirm it.
  const e = phone();
  const te = await ask(e);
  sessions.revoke(sha256(e));
  assert.deepEqual((await options(te.ticket)).body, { error: 'invalid' });

  // A browser session's own step-up never counts for an app (its authAt), nor the app's for a browser's route.
  const f = phone();
  store.mutate((st) => void (st.sessions.find((x) => x.hash === sha256(f))!.authAt = Date.now()));
  assert.equal(left(f), 0);
});

test('a ticket’s challenge is for that ticket only: never a sign-in, a browser’s step-up or another ticket', async () => {
  const sid = phone();
  const t1 = await ask(sid);
  const o1 = await options(t1.ticket);
  // Used for a sign-in: refused, no session opened.
  const signIn = await call('/api/auth/verify', { method: 'POST', body: { response: key.assert(o1.body.options, userHandle()) } });
  assert.equal(signIn.status, 400);
  assert.equal(signIn.headers.get('set-cookie'), null);
  // Used for a browser session's step-up: refused.
  const b = browser();
  store.mutate((st) => void (st.sessions.find((x) => x.hash === sha256(b))!.authAt = Date.now() - 3600_000));
  const o2 = await options(t1.ticket);
  assert.equal((await post('/api/auth/stepup/passkey', { response: key.assert(o2.body.options, userHandle()) }, b)).status, 400);
  assert.equal(stepUpLeft(store.read(), sha256(b)), 0);
  // Another ticket's challenge: refused for this one.
  const other = await ask(phone());
  const oo = await options(other.ticket);
  assert.deepEqual((await post('/api/app-step-up/confirm', { ticket: t1.ticket, response: key.assert(oo.body.options, userHandle()) })).body, { error: 'invalid' });
  // A sign-in challenge, or a browser step-up's: refused for a ticket.
  const t2 = await ask(phone());
  const login = (await post('/api/auth/options', {})).body as { challenge: string };
  assert.deepEqual((await post('/api/app-step-up/confirm', { ticket: t2.ticket, response: key.assert(login, userHandle()) })).body, { error: 'invalid' });
  const t3 = await ask(phone());
  const su = (await post('/api/auth/stepup/options', {}, b)).body as { challenge: string };
  assert.deepEqual((await post('/api/app-step-up/confirm', { ticket: t3.ticket, response: key.assert(su, userHandle()) })).body, { error: 'invalid' });
});

test('bad assertions are refused; three void the ticket', async () => {
  const t = await ask(phone());
  // Another origin, another RP ID, no user verification, an unknown passkey, another user handle: each refused.
  for (const [k, bend] of [[key, { origin: 'https://evil.example' }], [key, { rpID: 'evil.example' }], [key, { flags: 0x01 }]] as const) {
    assert.deepEqual((await confirm(t.ticket, k, bend)).body, { error: 'invalid' }, JSON.stringify(bend));
  }
  assert.deepEqual((await options(t.ticket)).body, { error: 'invalid' }, 'void after three');
  const u = await ask(phone());
  assert.deepEqual((await confirm(u.ticket, stranger)).body, { error: 'invalid' }, 'a passkey that is not the owner’s');
  assert.deepEqual((await confirm(u.ticket, key, { userHandle: randomBytes(32).toString('base64url') })).body, { error: 'invalid' });
  // Still one try left: a good one confirms.
  assert.equal((await confirm(u.ticket)).status, 200);
  // Confirmed: the page cannot confirm it again (one passkey, one window).
  assert.deepEqual((await options(u.ticket)).body, { error: 'invalid' });
  // Malformed tickets and unknown fields.
  for (const body of [{}, { ticket: 'short' }, { ticket: 42 }, { ticket: 'A'.repeat(43) }, { ticket: u.ticket, extra: 1 }]) {
    assert.deepEqual((await post('/api/app-step-up/options', body)).body, { error: 'invalid' }, JSON.stringify(body));
  }
  assert.deepEqual((await post('/api/app-step-up/confirm', { ticket: u.ticket, response: {}, redirect: 'https://evil.example' })).body, { error: 'invalid' });
  // The page's calls are changes: from this site only.
  assert.equal((await call('/api/app-step-up/options', { method: 'POST', body: { ticket: u.ticket }, headers: { origin: 'https://evil.example' } })).status, 400);
  assert.equal((await call('/api/app-step-up/options', { method: 'POST', body: { ticket: u.ticket }, headers: { 'sec-fetch-site': 'cross-site' } })).status, 400);
});

test('time limits: a ticket waits a few minutes for the passkey, then a minute for the app', async () => {
  const sid = phone();
  const { challenge, verifier } = pkce();
  const old = newTicket(sha256(sid), challenge, Date.now() - APP_STEP_UP_TTL_MS - 1);
  assert.deepEqual((await options(old)).body, { error: 'invalid' });
  assert.deepEqual((await post('/api/auth/app-step-up/redeem', { verifier }, sid)).body, { error: 'invalid' });

  const t = await ask(sid);
  assert.equal((await confirm(t.ticket)).status, 200);
  const real = Date.now;
  Date.now = () => real() + APP_STEP_UP_REDEEM_MS + 1;
  try {
    assert.deepEqual((await post('/api/auth/app-step-up/redeem', { verifier: t.verifier }, sid)).body, { error: 'invalid' });
  } finally {
    Date.now = real;
  }
  assert.equal(left(sid), 0);
});

test('the page says whether it is on the network that asked (a warning, never a refusal)', async () => {
  const t = await ask(phone(), '203.0.113.20');
  const same = await options(t.ticket, '203.0.113.20');
  assert.deepEqual([same.status, same.body.sameNetwork, same.body.from], [200, true, '203.0.113.20']);
  const v6 = await ask(phone(), '2001:db8:1:2::10');
  assert.equal((await options(v6.ticket, '2001:db8:1:2::99')).body.sameNetwork, true, 'IPv6: per /64');
  assert.equal((await options(v6.ticket, '2001:db8:1:3::10')).body.sameNetwork, false);
  // Another network can still confirm (iCloud Private Relay gives the sheet its own address).
  assert.equal((await confirm(t.ticket)).status, 200);
});

test('a ticket gives a few challenges only', async () => {
  const t = await ask(phone());
  const asked = [];
  for (let i = 0; i < 7; i++) asked.push((await options(t.ticket)).status);
  assert.deepEqual(asked, [200, 200, 200, 200, 200, 200, 400]);
});

test('limits: tickets per session, the page per address', async () => {
  clearTickets();
  const sid = phone();
  const asked = [];
  for (let i = 0; i < 11; i++) asked.push((await post('/api/auth/app-step-up', { challenge: pkce().challenge }, sid)).status);
  assert.deepEqual([asked[9], asked[10]], [200, 429]);
  const ip = '192.0.2.99';
  const tries = [];
  for (let i = 0; i < 31; i++) tries.push((await options('B'.repeat(43), ip)).status);
  assert.deepEqual([tries[29], tries[30]], [400, 429]);
  // A waiting ticket is looked up before those buckets: junk from that address, or from everyone, never blocks it.
  const own = await ask(phone(), ip);
  assert.equal((await options(own.ticket, ip)).status, 200);
  for (let k = 0; k < 21; k++) for (let i = 0; i < 30; i++) await options('C'.repeat(43), `198.18.${k}.1`);
  assert.equal((await options('C'.repeat(43), '198.18.200.1')).status, 429, 'the global bucket is full');
  const later = await ask(phone(), '198.18.201.1');
  assert.equal((await options(later.ticket, '198.18.201.1')).status, 200);
  assert.equal((await confirm(later.ticket)).status, 200);
});

test('the page sends the sheet back to the fixed app address only', () => {
  assert.equal(APP_STEP_UP_CALLBACK, 'klatchly://step-up');
  const src = readFileSync('client/src/Auth.tsx', 'utf8');
  assert.match(src, /const APP_CALLBACK = 'klatchly:\/\/step-up';/);
  // Every navigation of the page goes to that constant with a fixed query.
  const away = [...src.matchAll(/location\.(?:replace|assign|href)\b[^\n]*/g)].map((m) => m[0]);
  assert.ok(away.some((l) => l.includes('`${APP_CALLBACK}?${query}`')));
  assert.deepEqual(
    [...src.matchAll(/back\('([^']*)'\)/g)].map((m) => m[1]).sort(),
    ['error=cancelled', 'error=expired', 'ok=1'],
  );
});
