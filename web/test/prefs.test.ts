import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { Hono } from 'hono';
import { dataPath } from '../server/config.js';
import { currentPrefs, prefsRoutes, resetPrefs } from '../server/prefs.js';
import { validPrefs } from '../server/prefkeys.js';

// The owner's preferences that follow them on every device (server/prefs.ts, keys: prefkeys.ts): kept in the data
// volume, strictly validated (known keys, enumerated values), unknown or invalid ones refused.

const app = new Hono().route('/api', prefsRoutes);
const req = (method: string, body?: unknown, raw?: string) =>
  app.request('/api/prefs', { method, ...(body === undefined && raw === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: raw ?? JSON.stringify(body) }) });

function fresh() {
  rmSync(dataPath('prefs.json'), { force: true });
  resetPrefs();
}

test('validPrefs: known keys with valid values only; strict refuses the whole object otherwise', () => {
  assert.deepEqual(validPrefs({ oversizedPhotos: 'auto' }, true), { oversizedPhotos: 'auto' });
  assert.deepEqual(validPrefs({ oversizedPhotos: 'ask' }, true), { oversizedPhotos: 'ask' });
  assert.equal(validPrefs({ oversizedPhotos: 'always' }, true), undefined);
  assert.equal(validPrefs({ oversizedPhotos: true }, true), undefined);
  assert.equal(validPrefs({ oversizedPhotos: 'auto', admin: true }, true), undefined, 'unknown key');
  assert.equal(validPrefs(JSON.parse('{"__proto__": {"x": 1}}'), true), undefined, 'no prototype keys');
  assert.equal(validPrefs(JSON.parse('{"constructor": "auto"}'), true), undefined);
  assert.equal(validPrefs(['auto'], true), undefined);
  assert.equal(validPrefs(null, true), undefined);
  assert.equal(validPrefs('auto', true), undefined);
  // The stored file: what is invalid is dropped, the rest kept.
  assert.deepEqual(validPrefs({ oversizedPhotos: 'auto', old: 1 }, false), { oversizedPhotos: 'auto' });
  assert.deepEqual(validPrefs({ oversizedPhotos: 'x' }, false), {});
  assert.deepEqual(validPrefs(null, false), {});
});

test('GET: nothing chosen at first; PUT keeps a choice (0600) and returns them all', async () => {
  fresh();
  let r = await req('GET');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await r.json(), {});
  r = await req('PUT', { oversizedPhotos: 'auto' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { oversizedPhotos: 'auto' });
  assert.equal(statSync(dataPath('prefs.json')).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(dataPath('prefs.json'), 'utf8')), { v: 1, prefs: { oversizedPhotos: 'auto' } });
  resetPrefs();
  assert.deepEqual(await (await req('GET')).json(), { oversizedPhotos: 'auto' }, 'read back from the file');
  r = await req('PUT', { oversizedPhotos: 'ask' });
  assert.deepEqual(await r.json(), { oversizedPhotos: 'ask' });
});

test('PUT: anything but known keys with valid values is refused, the stored choice untouched', async () => {
  fresh();
  await req('PUT', { oversizedPhotos: 'auto' });
  for (const body of [{ oversizedPhotos: 'sometimes' }, { oversizedPhotos: null }, { other: 'auto' }, { oversizedPhotos: 'ask', extra: 1 }, {}, ['ask'], 'auto', null]) {
    const r = await req('PUT', body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal((await req('PUT', undefined, '{not json')).status, 400);
  assert.equal((await req('PUT', undefined, JSON.stringify({ oversizedPhotos: 'auto', pad: 'x'.repeat(2000) }))).status, 413, 'body limit');
  assert.deepEqual(currentPrefs(), { oversizedPhotos: 'auto' });
});

test('a damaged or hand-edited file: invalid values dropped, nothing thrown', () => {
  writeFileSync(dataPath('prefs.json'), JSON.stringify({ v: 1, prefs: { oversizedPhotos: 'maybe', x: 1 } }));
  resetPrefs();
  assert.deepEqual(currentPrefs(), {});
  writeFileSync(dataPath('prefs.json'), '{oops');
  resetPrefs();
  assert.deepEqual(currentPrefs(), {});
  fresh();
});
