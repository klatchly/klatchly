import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SAS_TABLE_SIZE, sasEmojis } from '../client/sas.js';
import { setupPageCatalog } from '../locales/setup.js';

// The emojis of a verification (client/sas.ts): beeper-server's one string split into its seven emojis, each named in
// the user's language from the copy of the Matrix SAS table; and the page's strings complete in French.

test('sas.emojis split into graphemes, named (English, French), variation selectors and spaces ignored', () => {
  assert.equal(SAS_TABLE_SIZE, 64);
  const seven = sasEmojis('🐶🐱🦁🐎🦄🐷🐘', 'en');
  assert.deepEqual(seven.map((e) => e.name), ['Dog', 'Cat', 'Lion', 'Horse', 'Unicorn', 'Pig', 'Elephant']);
  assert.deepEqual(sasEmojis('☁ ☂️ 👍  🔧', 'fr').map((e) => e.name), ['Nuage', 'Parapluie', 'Pouce levé', 'Clé à molette']);
  assert.deepEqual(sasEmojis('🐶, 🐱', 'fr-CA').map((e) => e.name), ['Chien', 'Chat']);
  assert.deepEqual(sasEmojis('🦖', 'en'), [{ emoji: '🦖' }], 'outside the table: shown without a name');
});

test('Settings → Beeper: every string in French too', () => {
  const keys = (o: object, at = ''): string[] =>
    Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? keys(v as object, `${at}${k}.`) : [`${at}${k}`]));
  assert.deepEqual(keys(setupPageCatalog.fr!).sort(), keys(setupPageCatalog.en!).sort());
});
