import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { BEEPER_DATA_TOKEN, BEEPER_IDENTITY, BEEPER_PENDING_TOKEN, dataPath, parseTokenRecord, writeIdentity, writeTokenRecord } from '#core/sdk.js';
import { readIdentity } from '../server/health.js';
import { dataRecord, readTokenRecord, tokenCandidates } from '../server/upstream.js';

// The Beeper token files since the core writes them through its private files and the package reads them through
// the sdk (API 2.6): the data token, the one kept aside and the expected account written by 1.3.0 and the CLI (the
// same paths, the same JSON) are read exactly as before, so beeper-server needs no new sign-in; and what is written
// now is byte for byte the JSON the older code wrote and read (a rollback keeps working).

const TOKEN = 'syt_bWU_compat_token_value_0123';
const mode = (name: string) => statSync(dataPath(name)).mode & 0o777;

/** writeTokenRecord as 0.33.0 wrote it. */
function oldWriteTokenRecord(path: string, record: { token: string; userID: string; deviceID: string }): void {
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...record, savedAt: '2026-11-30T10:00:00.000Z' }), { flag: 'wx', mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}
/** writeIdentity as 0.33.0 wrote it. */
function oldWriteIdentity(path: string, id: { userID: string; deviceID: string; homeserver: string }): void {
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...id, since: '2026-11-30T10:00:00.000Z' }), { flag: 'wx', mode: 0o600 });
  renameSync(tmp, path);
}

test('the data token written by 0.33.0 (app or CLI) is read as before and used first', () => {
  oldWriteTokenRecord(dataPath(BEEPER_DATA_TOKEN), { token: TOKEN, userID: '@me:beeper.com', deviceID: 'DEV1' });
  assert.deepEqual(dataRecord(), { token: TOKEN, userID: '@me:beeper.com', deviceID: 'DEV1', savedAt: '2026-11-30T10:00:00.000Z' });
  // The data token first, then the mounted file (test/env.ts's token file), as before.
  assert.deepEqual(tokenCandidates(), [
    { source: 'data', token: TOKEN },
    { source: 'secret', token: 'test-token' },
  ]);
  rmSync(dataPath(BEEPER_DATA_TOKEN));
  assert.equal(dataRecord(), null);
  assert.deepEqual(tokenCandidates(), [{ source: 'secret', token: 'test-token' }]);
  // Malformed, as before: no data token, no crash.
  writeFileSync(dataPath(BEEPER_DATA_TOKEN), '{"token":');
  assert.equal(dataRecord(), null);
  writeFileSync(dataPath(BEEPER_DATA_TOKEN), '{"token":"two words"}');
  assert.equal(dataRecord(), null);
  rmSync(dataPath(BEEPER_DATA_TOKEN));
});

test('the token kept aside and the expected account written by 0.33.0 are read as before', () => {
  oldWriteTokenRecord(dataPath(BEEPER_PENDING_TOKEN), { token: TOKEN, userID: '@other:beeper.com', deviceID: 'DEV2' });
  assert.equal(readTokenRecord(BEEPER_PENDING_TOKEN)?.userID, '@other:beeper.com');
  rmSync(dataPath(BEEPER_PENDING_TOKEN));
  oldWriteIdentity(dataPath(BEEPER_IDENTITY), { userID: '@me:beeper.com', deviceID: 'DEV1', homeserver: 'beeper.com' });
  assert.deepEqual(readIdentity(), { userID: '@me:beeper.com', deviceID: 'DEV1', homeserver: 'beeper.com', since: '2026-11-30T10:00:00.000Z' });
});

test('what the core writes now is the same JSON, 0600, read by the older reader too', () => {
  writeTokenRecord(dataPath(BEEPER_DATA_TOKEN), { token: TOKEN, userID: '@me:beeper.com', deviceID: 'DEV1' });
  assert.equal(mode(BEEPER_DATA_TOKEN), 0o600);
  const raw = readFileSync(dataPath(BEEPER_DATA_TOKEN), 'utf8');
  // No line end, the keys in the same order: the exact text 0.33.0 wrote.
  const savedAt = (JSON.parse(raw) as { savedAt: string }).savedAt;
  assert.equal(raw, JSON.stringify({ token: TOKEN, userID: '@me:beeper.com', deviceID: 'DEV1', savedAt }));
  assert.deepEqual(parseTokenRecord(raw), dataRecord());

  writeIdentity(dataPath(BEEPER_IDENTITY), { userID: '@me:beeper.com', deviceID: 'DEV1' });
  assert.equal(mode(BEEPER_IDENTITY), 0o600);
  const id = JSON.parse(readFileSync(dataPath(BEEPER_IDENTITY), 'utf8')) as Record<string, string>;
  assert.deepEqual(Object.keys(id), ['userID', 'deviceID', 'homeserver', 'since']);
  assert.equal(readIdentity()?.userID, '@me:beeper.com');
});
