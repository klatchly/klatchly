import { test } from 'node:test';
import assert from 'node:assert/strict';

// Pairing a mobile app is off by default (config.ts mobileApp, KLATCHLY_MOBILE_APP unset): the native app is not
// published, so its routes are not mounted, Settings → Sign-in is told to hide the section, and the app's step-up page
// is not served. test/env.ts turns it on for the other tests; this file runs in its own process, so it turns it off
// before the server modules read their config.
delete process.env.KLATCHLY_MOBILE_APP;

const { createApp } = await import('../server/app.js');
const { config } = await import('../server/config.js');
const { sessions, store } = await import('../server/context.js');
const { APP_STEP_UP_PAGE } = await import('../server/appstepup.js');
type Env = import('../server/context.js').Env;

const app: import('hono').Hono<Env> = createApp();
const origin = config().origin;

function call(path: string, { sid, method = 'GET', body }: { sid?: string; method?: string; body?: unknown } = {}) {
  return app.request(
    path,
    {
      method,
      headers: {
        'x-forwarded-for': '198.51.100.7',
        ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}),
        ...(sid ? { cookie: `sid=${sid}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    { incoming: { socket: { remoteAddress: '127.0.0.1' } } },
  );
}

const signedIn = () =>
  store.mutate((s) => {
    const id = sessions.create(s, Date.now(), 'Firefox · Linux');
    return id;
  });

test('off by default: the config says so and Settings is told to hide the section', async () => {
  assert.equal(config().mobileApp, false);
  const r = await call('/api/auth/settings', { sid: signedIn() });
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { mobileApp?: boolean }).mobileApp, false);
});

test('off: no pairing code is made, and none can be traded for a session', async () => {
  const sid = signedIn();
  const made = await call('/api/auth/pair', { sid, method: 'POST' });
  assert.equal(made.status, 404);
  const before = store.read().sessions.length;
  const traded = await call('/api/pair', { method: 'POST', body: { code: 'x'.repeat(43), name: 'Phone', platform: 'ios' } });
  assert.notEqual(traded.status, 200);
  assert.equal(store.read().sessions.length, before, 'no session opened');
});

test("off: the app's step-up routes and page are not served", async () => {
  const sid = signedIn();
  assert.equal((await call('/api/auth/app-step-up', { sid, method: 'POST', body: {} })).status, 404);
  assert.notEqual((await call('/api/app-step-up/options', { method: 'POST', body: {} })).status, 200);
  const page = await call(APP_STEP_UP_PAGE);
  assert.ok(!(await page.text()).includes('<title>test</title>'), 'not the app shell');
});
