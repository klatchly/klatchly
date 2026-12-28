import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFailure, type RunFailureKind } from '../client/runerror.js';
import { agentsCatalog } from '../locales/index.js';

// A failed answer's error -> what the conversation says and offers (client/runerror.ts), without React: a conversation
// Hermes refuses for good gets "New conversation", the rest "Try again"; the raw error only as a small detail.

test('a conversation Hermes keeps paused (unknown_execution): blocked, a new conversation, the raw words as detail', () => {
  assert.deepEqual(runFailure('unknown_execution'), { kind: 'blocked', action: 'new', detail: 'unknown_execution' });
  const long = 'Session klatchly_0123abcd paused: unknown_execution';
  assert.deepEqual(runFailure(long), { kind: 'blocked', action: 'new', detail: long });
  assert.equal(runFailure('UNKNOWN_EXECUTION').kind, 'blocked');
  // A whole word only: a longer code is not that refusal.
  assert.equal(runFailure('unknown_execution_id').kind, 'unknown');
  assert.equal(runFailure('my_unknown_execution').kind, 'unknown');
});

test("the server's own codes: a sentence each, Try again, no detail where the sentence says it all", () => {
  assert.deepEqual(runFailure('stream'), { kind: 'stream', action: 'retry', detail: null });
  assert.deepEqual(runFailure('stopped'), { kind: 'stopped', action: 'retry', detail: null });
  assert.deepEqual(runFailure('upstream 503'), { kind: 'unavailable', action: 'retry', detail: null });
  assert.deepEqual(runFailure('upstream 409'), { kind: 'busy', action: 'retry', detail: null });
  assert.deepEqual(runFailure('upstream 429'), { kind: 'limited', action: 'retry', detail: null });
  assert.deepEqual(runFailure('upstream 502'), { kind: 'unreachable', action: 'retry', detail: 'upstream 502' });
  assert.deepEqual(runFailure('upstream 401'), { kind: 'unreachable', action: 'retry', detail: 'upstream 401' });
});

test('anything else: a general sentence, the runtime\'s words as detail; nothing said: no detail', () => {
  assert.deepEqual(runFailure('Rate limit reached for model'), { kind: 'unknown', action: 'retry', detail: 'Rate limit reached for model' });
  assert.deepEqual(runFailure('  upstream nope  '), { kind: 'unknown', action: 'retry', detail: 'upstream nope' });
  for (const none of [null, undefined, '', '   ', 'error']) assert.deepEqual(runFailure(none), { kind: 'unknown', action: 'retry', detail: null }, String(none));
});

test('every kind has its sentence in every language, with the agent named where it fits', () => {
  const kinds: RunFailureKind[] = ['blocked', 'unavailable', 'busy', 'limited', 'unreachable', 'stream', 'stopped', 'unknown'];
  for (const [lang, t] of Object.entries(agentsCatalog)) {
    for (const k of kinds) {
      const line = t.agentSpace.runError[k]('Lou');
      assert.ok(line.trim().length > 10, `${lang} ${k}`);
      assert.ok(!/unknown_execution|upstream|undefined/.test(line), `${lang} ${k}: ${line}`);
      if (k !== 'stopped') assert.ok(line.includes('Lou'), `${lang} ${k} names the agent`);
    }
    assert.ok(t.agentSpace.runErrorNew && t.agentSpace.runErrorRetry && t.agentSpace.runErrorContinue, lang);
    // "Continue here" (capability recover): the line under a blocked conversation says what it does.
    assert.ok(t.agentSpace.runErrorLost('Lou').includes('Lou'), `${lang} lost`);
    assert.ok(t.agentSpace.runErrorNotRecovered.length > 10 && t.agentSpace.runErrorRecoverFailed.length > 10, lang);
  }
  assert.equal(agentsCatalog.fr!.agentSpace.runError.blocked('Hermes'), 'Cette conversation est bloquée du côté d’Hermes. Continuez dans une nouvelle conversation.');
});
