import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noteUnavailable, unavailableNow } from '../client/src/sourcestate.js';
import { connectorName, useConnectorTraits } from '../client/src/connectors.js';

// The sources missing from the chat list (the server's `unavailable`, read by the client on each read of the whole
// list's top): the notice above the list names them, and goes once a read says every source answered.

test('the sources missing from the chat list: each read of its top replaces them; named by their connector', () => {
  assert.deepEqual(unavailableNow(), []);
  noteUnavailable(['beeper', 'other', 'beeper']);
  assert.deepEqual(unavailableNow(), ['beeper', 'other']);
  const same = unavailableNow();
  noteUnavailable(['other', 'beeper']);
  assert.equal(unavailableNow(), same, 'unchanged: the same list (no re-render)');
  noteUnavailable(undefined);
  assert.deepEqual(unavailableNow(), []);
  useConnectorTraits([{ id: 'beeper', name: 'Beeper' }]);
  assert.deepEqual(['beeper', 'gone'].map(connectorName), ['Beeper', 'gone']);
  useConnectorTraits([]);
});

test('filtered reads and searches add the sources they miss; only the whole list clears them', () => {
  noteUnavailable(undefined);
  noteUnavailable(['beeper'], false);
  assert.deepEqual(unavailableNow(), ['beeper']);
  noteUnavailable(undefined, false);
  assert.deepEqual(unavailableNow(), ['beeper'], 'a filtered read that names none clears nothing');
  noteUnavailable(['other'], false);
  assert.deepEqual(unavailableNow(), ['beeper', 'other']);
  noteUnavailable([]);
  assert.deepEqual(unavailableNow(), []);
});
