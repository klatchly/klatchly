// A failed run's `error` (the server's Snapshot.error) -> what the conversation says and offers, without React.
// The server's own codes: `upstream <status>` (the runtime answered an HTTP error), `stream` (its event stream broke;
// also the browser's, when the run's events stop for good), `stopped` (the space was turned off mid-run). Anything
// else is the runtime's own words (Hermes' `error` event: up to 300 characters), shown as a detail under a sentence.

/**
 * `blocked`: the runtime refuses every new turn of this conversation (Hermes keeps it paused on its side:
 * `unknown_execution`); only a new conversation goes on. The others may pass on a second try.
 */
export type RunFailureKind = 'blocked' | 'unavailable' | 'busy' | 'limited' | 'unreachable' | 'stream' | 'stopped' | 'unknown';

export interface RunFailure {
  kind: RunFailureKind;
  /** What the conversation offers: a new conversation with the same agent, or sending the message again. */
  action: 'new' | 'retry';
  /** The raw error, in small under the sentence (null: the sentence says it all). */
  detail: string | null;
}

/**
 * Refusals after which this conversation cannot go on, matched as whole words in the runtime's message (Hermes says
 * `unknown_execution`, or `Session … paused: unknown_execution`). Kept short on purpose: a code listed here turns
 * "Try again" into "New conversation".
 */
const BLOCKED = /\bunknown_execution\b/i;
const UPSTREAM = /^upstream (\d{3})$/;

export function runFailure(error: string | null | undefined): RunFailure {
  const raw = (error ?? '').trim();
  if (BLOCKED.test(raw)) return { kind: 'blocked', action: 'new', detail: raw };
  if (raw === 'stream') return { kind: 'stream', action: 'retry', detail: null };
  if (raw === 'stopped') return { kind: 'stopped', action: 'retry', detail: null };
  const up = UPSTREAM.exec(raw);
  if (up) {
    const status = Number(up[1]);
    if (status === 503) return { kind: 'unavailable', action: 'retry', detail: null };
    if (status === 409) return { kind: 'busy', action: 'retry', detail: null };
    if (status === 429) return { kind: 'limited', action: 'retry', detail: null };
    return { kind: 'unreachable', action: 'retry', detail: raw };
  }
  // Nothing said, or Hermes' placeholder for an empty message.
  if (!raw || raw === 'error') return { kind: 'unknown', action: 'retry', detail: null };
  return { kind: 'unknown', action: 'retry', detail: raw };
}
