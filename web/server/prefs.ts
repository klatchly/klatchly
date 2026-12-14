import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { dataPath } from './config.js';
import { clientIp, type Env } from './context.js';
import { log } from './log.js';
import { RateLimiter } from './ratelimit.js';
import { validPrefs, type Prefs } from './prefkeys.js';

// The owner's app preferences that follow them on every device (Settings → General → Sending; keys and validation:
// prefkeys.ts): server-wide, like discreet reading and quiet hours (one owner, several devices). Kept in the data
// volume (prefs.json, mode 0600: known keys and their enumerated values, nothing else). Routes behind the session
// and the origin check (server/app.ts), like every /api route; values strictly validated, unknown keys refused.

let prefs: Prefs | undefined;
const file = () => dataPath('prefs.json');

function load(): Prefs {
  if (prefs) return prefs;
  prefs = {};
  try {
    prefs = validPrefs((JSON.parse(readFileSync(file(), 'utf8')) as { prefs?: unknown }).prefs, false) ?? {};
  } catch {
    // first run, or unreadable: every preference on its default
  }
  return prefs;
}

function save(next: Prefs): boolean {
  try {
    const tmp = `${file()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ v: 1, prefs: next })}\n`, { mode: 0o600 });
    renameSync(tmp, file());
    prefs = next;
    return true;
  } catch {
    log('prefs', 'state write failed');
    return false;
  }
}

/** Forgets the loaded preferences (tests: a fresh data file). */
export function resetPrefs(): void {
  prefs = undefined;
}

/** The preferences as they stand. */
export const currentPrefs = (): Prefs => ({ ...load() });

const limiter = new RateLimiter(10 * 60 * 1000, 60, 120);
const small = bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });

export const prefsRoutes = new Hono<Env>();

prefsRoutes.get('/prefs', (c) => c.json(currentPrefs(), 200, { 'Cache-Control': 'no-store' }));

// Some preferences changed: a JSON object of known keys with valid values, at least one; the others kept.
prefsRoutes.put('/prefs', small, async (c: Context<Env>) => {
  if (!limiter.allow(clientIp(c))) return c.json({ error: 'rate_limited' }, 429);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'bad_request' }, 400);
  }
  const change = validPrefs(body, true);
  if (!change || !Object.keys(change).length) return c.json({ error: 'bad_request' }, 400);
  if (!save({ ...load(), ...change })) return c.json({ error: 'write_failed' }, 500);
  log('prefs', 'changed', { keys: Object.keys(change).join(','), session: c.get('session')?.slice(0, 12) ?? '-', ip: clientIp(c) });
  return c.json(currentPrefs());
});

