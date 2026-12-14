import { test } from 'node:test';
import assert from 'node:assert/strict';
import { insertAt } from '../client/src/insert.js';

test('an emoji goes at the caret, or in place of the selection, and the caret lands after it', () => {
  assert.deepEqual(insertAt('', 0, 0, '😀'), { text: '😀', caret: 2 });
  assert.deepEqual(insertAt('hello world', 5, 5, ' 👋'), { text: 'hello 👋 world', caret: 8 });
  assert.deepEqual(insertAt('I love it', 2, 6, '❤️'), { text: 'I ❤️ it', caret: 4 });
  // A selection made backwards, or out of range (a stale caret after the text changed): clamped.
  assert.deepEqual(insertAt('abc', 3, 1, '!'), { text: 'a!', caret: 2 });
  assert.deepEqual(insertAt('abc', 10, 10, '!'), { text: 'abc!', caret: 4 });
});
