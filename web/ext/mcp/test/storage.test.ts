import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dataPath } from '#core/sdk.js';
import { addDraft, listDrafts, resetDrafts } from '../server/drafts.js';
import { agentOf, client, createToken, grant, grantByRefresh, profiles, resetStore, saveProfile, sha256, update } from '../server/store.js';
import type { Profile } from '../shapes.js';

// The MCP package's files since it keeps them through the sdk's private files (API 2.6): mcp.json and
// mcp-drafts.json as 1.2.0 wrote them (JSON without a line end, a temporary file renamed) are read as before, so
// every token, OAuth client and connection keeps working without a new consent; what is written now is the same
// JSON (a rollback keeps working), 0600.

const mode = (name: string) => statSync(dataPath(name)).mode & 0o777;
/** The 1.2.0 writer (store.ts and drafts.ts save), as it was. */
function writeLikeOld(name: string, value: unknown): void {
  const path = dataPath(name);
  writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
const readLikeOld = (name: string): unknown => JSON.parse(readFileSync(dataPath(name), 'utf8'));

test('mcp.json written by 1.2.0: profiles, tokens, clients and connections all still work', () => {
  rmSync(dataPath('mcp.json'), { force: true });
  resetStore();
  // A state made by the store, then put on disk exactly as 1.2.0 wrote it.
  const p = saveProfile({ name: 'Avery', chats: ['c1'], permissions: ['draft'] }) as Profile;
  const made = createToken('Laptop', p.id)!;
  const refresh = 'kmrt_' + 'r'.repeat(43);
  update((s) => {
    s.clients.push({ id: 'c-' + 'a'.repeat(20), name: 'Claude', redirectURIs: ['https://claude.ai/cb'], createdAt: Date.now(), lastCodeAt: Date.now() });
    s.grants.push({ id: 'g-0123abcd', name: 'Claude', clientID: 'c-' + 'a'.repeat(20), profileID: p.id, refreshHash: sha256(refresh), refreshExpiresAt: Date.now() + 86_400_000, createdAt: Date.now() });
  });
  const state = readLikeOld('mcp.json');
  writeLikeOld('mcp.json', state);
  resetStore();

  assert.deepEqual(profiles(), [p]);
  assert.equal(agentOf(`Bearer ${made.token}`)?.name, 'Laptop');
  assert.equal(client('c-' + 'a'.repeat(20))?.name, 'Claude');
  assert.equal(grant('g-0123abcd')?.profileID, p.id);
  assert.equal(grantByRefresh(refresh)?.id, 'g-0123abcd');

  // Written now: 0600, and the JSON 1.2.0 reads.
  update(() => undefined);
  assert.equal(mode('mcp.json'), 0o600);
  const now = readLikeOld('mcp.json') as { tokens: unknown[]; grants: unknown[] };
  assert.equal(now.tokens.length, 1);
  assert.equal(now.grants.length, 1);
  // Malformed: empty, as before (logged without content), never a crash.
  writeFileSync(dataPath('mcp.json'), '{"profiles":');
  resetStore();
  assert.deepEqual(profiles(), []);
});

test('mcp-drafts.json written by 1.2.0 is read as before', () => {
  writeLikeOld('mcp-drafts.json', { drafts: [{ id: 'd-0123abcd', agent: 'Claude', chatID: '!r:beeper', chatTitle: 'Alex', text: 'Bonne nuit', createdAt: '2026-11-30T10:00:00.000Z' }] });
  resetDrafts();
  assert.equal(listDrafts()[0]?.text, 'Bonne nuit');
  addDraft('Claude', '!r:beeper', 'Alex', 'À demain');
  assert.equal(mode('mcp-drafts.json'), 0o600);
  assert.equal((readLikeOld('mcp-drafts.json') as { drafts: unknown[] }).drafts.length, 2);
});
