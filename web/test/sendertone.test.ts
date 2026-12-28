import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SENDER_TONES, TONE_HUES, hue, senderHue, senderTone } from '../client/src/tones.js';

// A group member's tone (styles.css .msg[data-tone]; the iOS app's SenderColor does the same): their place among the
// participants sorted by ID, a hash of their ID when they are missing from the list.
const people = (...ids: string[]) => ({ items: [{ id: '@me:beeper.local', isSelf: true }, ...ids.map((id) => ({ id }))] });

test('senderTone: the place among the other participants sorted by ID, ourselves left out', () => {
  const list = people('@carol:beeper.local', '@alice:beeper.local', '@bob:beeper.local');
  assert.equal(senderTone('@alice:beeper.local', list), 0);
  assert.equal(senderTone('@bob:beeper.local', list), 1);
  assert.equal(senderTone('@carol:beeper.local', list), 2);
  // The same whatever order the list comes in (every device agrees).
  assert.equal(senderTone('@carol:beeper.local', people('@bob:beeper.local', '@carol:beeper.local', '@alice:beeper.local')), 2);
});

test('senderTone: eight members, eight tones; past eight they repeat in order', () => {
  const ids = Array.from({ length: 10 }, (_, i) => `@m${i}:beeper.local`);
  const list = people(...ids);
  assert.deepEqual(ids.slice(0, 8).map((id) => senderTone(id, list)), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(senderTone(ids[8]!, list), 0);
  assert.equal(SENDER_TONES, 8);
});

test('senderTone: a member missing from the list (or no list) gets a hash of their ID', () => {
  const id = '@stranger:beeper.local';
  assert.equal(senderTone(id, people('@alice:beeper.local')), hue(id) % 8);
  assert.equal(senderTone(id), hue(id) % 8);
  // Pinned values: the iOS app's SenderColor.tone hashes the same way (UTF-16 units, h * 31 + c, mod 2^32, mod 360,
  // mod 8), so a member missing from the list has the same colour on both.
  assert.deepEqual(['a', 'Zoë', '@stranger:beeper.local'].map((s) => senderTone(s)), [1, 6, 4]);
});

test('senderHue: a member hue is their tone\'s (a thread\'s faces match their bubbles)', () => {
  const list = people('@carol:beeper.local', '@alice:beeper.local', '@bob:beeper.local');
  assert.equal(TONE_HUES.length, SENDER_TONES);
  assert.equal(senderHue('@alice:beeper.local', list), 150);
  assert.equal(senderHue('@bob:beeper.local', list), 28);
  const id = '@stranger:beeper.local';
  assert.equal(senderHue(id), TONE_HUES[senderTone(id)]);
});
