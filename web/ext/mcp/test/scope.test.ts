import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugFrom, slugOK, type Profile } from '../shapes.js';
import { can, cleanName, parseProfile, sinceOf, visible, type ChatMeta } from '../server/scope.js';

// A profile's view, decided on the server (scope.ts, the rule in shapes.ts): who sees what, exclusions, archived
// chats, the reading window, and profiles from requests checked field by field.

const chats: ChatMeta[] = [
  { id: '!alex:beeper', source: 'beeper', network: 'WhatsApp', type: 'single' },
  { id: '!fam:beeper', source: 'beeper', network: 'WhatsApp', type: 'group' },
  { id: '!work:beeper', source: 'beeper', network: 'Slack', type: 'group' },
  { id: '!old:beeper', source: 'beeper', network: 'Signal', type: 'single', isArchived: true },
  { id: 'zalo:123', source: 'zalo', network: 'Zalo', type: 'single' },
];
const seen = (p: Omit<Profile, 'id' | 'slug'>) => chats.filter((c) => visible(p, c)).map((c) => c.id);
const base = { permissions: [] as Profile['permissions'] };

test('Avery sees one WhatsApp chat; AveryAll every Beeper chat; Overview everything', () => {
  assert.deepEqual(seen({ ...base, name: 'Avery', chats: ['!alex:beeper'] }), ['!alex:beeper']);
  assert.deepEqual(seen({ ...base, name: 'AveryAll', connectors: ['beeper'] }), ['!alex:beeper', '!fam:beeper', '!work:beeper']);
  assert.deepEqual(seen({ ...base, name: 'Overview', all: true, archived: true }), chats.map((c) => c.id));
  // Without archived, archived chats stay out (unless listed by id).
  assert.deepEqual(seen({ ...base, name: 'G', all: true }), ['!alex:beeper', '!fam:beeper', '!work:beeper', 'zalo:123']);
  assert.deepEqual(seen({ ...base, name: 'G', chats: ['!old:beeper'] }), ['!old:beeper']);
});

test('filters combine (every one given must match); a profile with nothing sees nothing; exclusion always wins', () => {
  assert.deepEqual(seen({ ...base, name: 'x' }), []);
  assert.deepEqual(seen({ ...base, name: 'x', networks: ['whatsapp'], types: ['group'] }), ['!fam:beeper']);
  assert.deepEqual(seen({ ...base, name: 'x', connectors: ['beeper'], networks: ['Slack'], chats: ['zalo:123'] }), ['!work:beeper', 'zalo:123']);
  assert.deepEqual(seen({ ...base, name: 'x', all: true, exclude: ['!work:beeper', 'zalo:123'] }), ['!alex:beeper', '!fam:beeper']);
  assert.deepEqual(seen({ ...base, name: 'x', chats: ['!alex:beeper'], exclude: ['!alex:beeper'] }), []);
});

test('sinceOf: the reading window as an ISO date; none without sinceDays', () => {
  const now = Date.UTC(2026, 10, 26);
  assert.equal(sinceOf({ id: 'p', slug: 'x1', ...base, name: 'x', sinceDays: 7 }, now), new Date(Date.UTC(2026, 10, 19)).toISOString());
  assert.equal(sinceOf({ id: 'p', slug: 'x1', ...base, name: 'x' }, now), undefined);
});

test('parseProfile: known fields only, each checked; empty lists dropped; permissions from the list', () => {
  assert.deepEqual(parseProfile({ name: ' Avery ', chats: ['!alex:beeper', '!alex:beeper'], permissions: ['draft'] }, 'p-00000001'), {
    id: 'p-00000001',
    name: 'Avery',
    chats: ['!alex:beeper'],
    permissions: ['draft'],
  });
  assert.deepEqual(parseProfile({ name: 'All', all: true, connectors: [], networks: [], archived: false, sinceDays: 30, permissions: [] }, 'p-1'), { id: 'p-1', name: 'All', all: true, sinceDays: 30, permissions: [] });
  for (const bad of [
    null,
    [],
    { name: '' },
    { name: 'x', extra: 1 },
    { name: 'x', all: 'yes' },
    { name: 'x', connectors: ['Bad Id'] },
    { name: 'x', types: ['channel'] },
    { name: 'x', chats: ['has space'] },
    { name: 'x', permissions: ['admin'] },
    { name: 'x', sinceDays: 0 },
    { name: 'x', sinceDays: 1.5 },
    { name: 'x', chats: Array.from({ length: 501 }, (_, i) => `c${i}`) },
  ]) assert.equal(parseProfile(bad, 'p-1'), null, JSON.stringify(bad)?.slice(0, 60));
  assert.equal(can({ id: 'p', name: 'x', slug: 'x1', permissions: ['search'] }, 'search'), true);
  assert.equal(can({ id: 'p', name: 'x', slug: 'x1', permissions: ['search'] }, 'send'), false);
  // An address name, when given, checked for its form only.
  assert.equal(parseProfile({ name: 'x', slug: 'helper3', permissions: [] }, 'p-1')?.slug, 'helper3');
  for (const slug of ['v1', 'oauth', 'Bad', '3x', 'a', 'x'.repeat(32), 'a b', 1]) assert.equal(parseProfile({ name: 'x', slug, permissions: [] }, 'p-1'), null, String(slug));
  assert.equal(cleanName('a\u0000b\n'), 'ab');
  assert.equal(cleanName('   '), null);
  assert.equal(cleanName('x'.repeat(100))?.length, 40);
});

test('slugs: the form (a letter, then letters, digits, dashes; 2 to 31), reserved words and versions refused', () => {
  for (const ok of ['avery', 'helper3', 'ab', 'a-b-c', 'x'.repeat(31), 'averyall', 'v1x']) assert.ok(slugOK(ok), ok);
  for (const bad of ['', 'a', 'x'.repeat(32), 'Avery', '3x', '-x', 'a_b', 'a.b', 'a/b', 'v1', 'v2', 'v10', 'oauth', 'well-known', 'api', 'mcp', 'public', undefined, 7]) assert.ok(!slugOK(bad), String(bad));
});

test('slugFrom: made from a name, accents dropped, never reserved, never one already taken', () => {
  assert.equal(slugFrom('Avery'), 'avery');
  assert.equal(slugFrom('Léa & Noé — WhatsApp'), 'lea-noe-whatsapp');
  assert.equal(slugFrom('Élodie Ñoño'), 'elodie-nono');
  assert.equal(slugFrom('3 amis'), 'agent-3-amis');
  assert.equal(slugFrom('✨'), 'agent');
  assert.equal(slugFrom('x'), 'x-agent');
  assert.equal(slugFrom('V1'), 'v1-2');
  assert.equal(slugFrom('OAuth'), 'oauth-2');
  assert.equal(slugFrom('Avery', ['avery']), 'avery-2');
  assert.equal(slugFrom('Avery', ['avery', 'avery-2']), 'avery-3');
  const long = slugFrom('a'.repeat(50), ['a'.repeat(31)]);
  assert.equal(long, `${'a'.repeat(29)}-2`);
  assert.ok(slugOK(long));
});
