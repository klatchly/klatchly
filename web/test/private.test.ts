import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, dataPath } from '../server/config.js';
import { PRIVATE_MAX_BYTES, readPrivateFileAt, readPrivateJson, removePrivate, writePrivateFileAt, writePrivateJson } from '../server/private.js';
import { PrivateFileError, readSecretFile, SECRET_MAX_BYTES } from '../server/secretfile.js';
import * as sdk from '../server/sdk.js';

// The sdk's private files and secret files (server/private.ts, server/secretfile.ts; API 2.6): 0600 whatever the
// umask or a leftover temporary file, written whole or not at all, writes of one file never interleaved, a missing
// file is undefined and a malformed one a clear error, names as dataPath allows, and never a value in a log line or
// an error message.

const SECRET = 'sk-test-0123456789abcdef-never-shown';
const mode = (p: string) => statSync(p).mode & 0o777;
const tmpLeft = () => readdirSync(config().dataDir).filter((f) => f.endsWith('.tmp'));

/** Runs fn with stdout, stderr and console captured: what they were given. */
function captured(fn: () => void): string {
  const out: string[] = [];
  const saved = { o: process.stdout.write, e: process.stderr.write, l: console.log, w: console.warn, er: console.error };
  process.stdout.write = ((s: unknown) => (out.push(String(s)), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: unknown) => (out.push(String(s)), true)) as typeof process.stderr.write;
  console.log = console.warn = console.error = (...a: unknown[]) => void out.push(a.map(String).join(' '));
  try {
    fn();
  } finally {
    process.stdout.write = saved.o;
    process.stderr.write = saved.e;
    console.log = saved.l;
    console.warn = saved.w;
    console.error = saved.er;
  }
  return out.join('');
}

test('the sdk exports the helpers (API 2.6)', () => {
  for (const name of ['readPrivateJson', 'writePrivateJson', 'removePrivate', 'readSecretFile', 'PrivateFileError'] as const) assert.equal(typeof sdk[name], 'function', name);
  assert.equal(sdk.PrivateFileError, PrivateFileError);
});

test('a value is written whole, 0600, with a line end, and read back', () => {
  writePrivateJson('p-round.json', { a: 1, s: SECRET, list: [1, 2] });
  assert.equal(mode(dataPath('p-round.json')), 0o600);
  assert.equal(readFileSync(dataPath('p-round.json'), 'utf8'), `${JSON.stringify({ a: 1, s: SECRET, list: [1, 2] })}\n`);
  assert.deepEqual(readPrivateJson('p-round.json'), { a: 1, s: SECRET, list: [1, 2] });
  assert.deepEqual(tmpLeft(), []);
});

test('0600 whatever the umask, over an existing file of another mode, and over a leftover <name>.tmp', () => {
  const was = process.umask();
  try {
    for (const mask of [0o000, 0o022, 0o277, 0o777]) {
      process.umask(mask);
      writePrivateJson('p-umask.json', { mask });
      assert.equal(mode(dataPath('p-umask.json')), 0o600, `umask ${mask.toString(8)}`);
      assert.deepEqual(readPrivateJson('p-umask.json'), { mask });
    }
  } finally {
    process.umask(was);
  }
  // A file left readable by others (an older writer, a restore) is replaced by a 0600 one.
  writeFileSync(dataPath('p-wide.json'), '{"old":true}');
  chmodSync(dataPath('p-wide.json'), 0o644);
  writePrivateJson('p-wide.json', { s: SECRET });
  assert.equal(mode(dataPath('p-wide.json')), 0o600);
  // The older writers' temporary file (<file>.tmp), world-readable and holding a secret: removed, never renamed in.
  writeFileSync(dataPath('p-left.json') + '.tmp', `{"s":"${SECRET}"}`, { mode: 0o644 });
  chmodSync(dataPath('p-left.json') + '.tmp', 0o644);
  writePrivateJson('p-left.json', { fresh: true });
  assert.equal(existsSync(dataPath('p-left.json') + '.tmp'), false);
  assert.equal(mode(dataPath('p-left.json')), 0o600);
  assert.deepEqual(readPrivateJson('p-left.json'), { fresh: true });
  assert.deepEqual(tmpLeft(), []);
});

test('a failed write leaves the old file as it was and no temporary file', () => {
  writePrivateJson('p-atomic.json', { v: 1 });
  const before = readFileSync(dataPath('p-atomic.json'), 'utf8');
  // A value JSON cannot hold, or whose serialization throws: nothing touches the disk.
  assert.throws(() => writePrivateJson('p-atomic.json', undefined), TypeError);
  assert.throws(() => writePrivateJson('p-atomic.json', () => 1), TypeError);
  assert.throws(() => writePrivateJson('p-atomic.json', { toJSON: () => { throw new Error('boom'); } }), /boom/);
  assert.throws(() => writePrivateJson('p-atomic.json', { n: 1n }), TypeError);
  assert.equal(readFileSync(dataPath('p-atomic.json'), 'utf8'), before);
  // The rename refused (a directory holds the name): the temporary file is removed.
  mkdirSync(dataPath('p-dir.json'));
  assert.throws(() => writePrivateJson('p-dir.json', { v: 2 }));
  assert.equal(statSync(dataPath('p-dir.json')).isDirectory(), true);
  assert.deepEqual(tmpLeft(), []);
  // A directory that does not exist (writePrivateFileAt, the core's absolute paths): thrown, nothing left.
  assert.throws(() => writePrivateFileAt(join(config().dataDir, 'nope', 'x.json'), '{}'), /ENOENT/);
});

test('writes of one file never interleave: concurrent writers leave the last whole value, readers never see a part', async () => {
  const seen: unknown[] = [];
  const writer = async (i: number) => {
    for (let k = 0; k < 20; k++) {
      await new Promise((r) => setImmediate(r));
      writePrivateJson('p-race.json', { i, k, pad: 'x'.repeat(2000 + i * 13) });
      seen.push(readPrivateJson('p-race.json'));
    }
  };
  await Promise.all(Array.from({ length: 12 }, (_, i) => writer(i)));
  for (const v of seen) assert.ok(v && typeof v === 'object' && 'pad' in v, 'a whole value each time');
  const last = readPrivateJson<{ k: number }>('p-race.json');
  assert.equal(last?.k, 19);
  assert.equal(mode(dataPath('p-race.json')), 0o600);
  assert.deepEqual(tmpLeft(), []);
});

test('missing is undefined; malformed is a clear PrivateFileError without the content; parse shapes the answer', () => {
  assert.equal(readPrivateJson('p-missing.json'), undefined);
  assert.equal(readPrivateJson('p-missing.json', () => 'never called'), undefined);
  writeFileSync(dataPath('p-bad.json'), `{"secret":"${SECRET}"`, { mode: 0o600 });
  const e = (() => {
    try {
      readPrivateJson('p-bad.json');
    } catch (err) {
      return err;
    }
  })();
  assert.ok(e instanceof PrivateFileError);
  assert.equal(e.problem, 'invalid');
  assert.equal(e.file, 'p-bad.json');
  assert.match(e.message, /p-bad\.json is not valid JSON/);
  assert.ok(!e.message.includes(SECRET) && !String(e.stack).includes(SECRET));
  // Parse: what it returns is the answer; undefined reads as absent.
  writePrivateJson('p-shape.json', { n: 3, junk: true });
  assert.deepEqual(readPrivateJson('p-shape.json', (v) => ({ n: (v as { n: number }).n })), { n: 3 });
  assert.equal(readPrivateJson('p-shape.json', () => undefined), undefined);
  // JSON null is a value (the parser decides).
  writeFileSync(dataPath('p-null.json'), 'null');
  assert.equal(readPrivateJson('p-null.json'), null);
  // Unreadable (no right): 'unreadable', with the reason, not the content (root reads anything: not checked then).
  if (process.getuid?.() !== 0) {
    writePrivateJson('p-locked.json', { s: SECRET });
    chmodSync(dataPath('p-locked.json'), 0o000);
    assert.throws(() => readPrivateJson('p-locked.json'), (err: unknown) => err instanceof PrivateFileError && err.problem === 'unreadable' && /EACCES/.test(err.message) && !err.message.includes(SECRET));
    chmodSync(dataPath('p-locked.json'), 0o600);
  }
  // A directory under the name: unreadable, not a crash.
  assert.throws(() => readPrivateJson('p-dir.json'), (err: unknown) => err instanceof PrivateFileError && err.problem === 'unreadable');
});

test('a private file over the size cap is refused', () => {
  assert.equal(PRIVATE_MAX_BYTES, 16 * 1024 * 1024);
  writeFileSync(dataPath('p-big.json'), Buffer.alloc(PRIVATE_MAX_BYTES + 1, 0x20));
  assert.throws(() => readPrivateJson('p-big.json'), (err: unknown) => err instanceof PrivateFileError && err.problem === 'too_large');
  removePrivate('p-big.json');
});

test('the same cap on writes: a file over it is refused before anything is written, the old one kept; maxBytes on both sides', () => {
  writePrivateJson('p-cap.json', { v: 'old' });
  const over = (err: unknown) => err instanceof PrivateFileError && err.problem === 'too_large' && err.file === 'p-cap.json' && !err.message.includes(SECRET);
  // Over the default: never a file readPrivateJson would refuse.
  assert.throws(() => writePrivateJson('p-cap.json', { s: SECRET, v: 'x'.repeat(PRIVATE_MAX_BYTES) }), over);
  assert.deepEqual(readPrivateJson('p-cap.json'), { v: 'old' });
  assert.deepEqual(tmpLeft(), []);
  // A store's own cap, the same for both.
  const value = { s: SECRET, v: 'y'.repeat(100) };
  assert.throws(() => writePrivateJson('p-cap.json', value, { maxBytes: 100 }), over);
  assert.deepEqual(readPrivateJson('p-cap.json'), { v: 'old' });
  writePrivateJson('p-cap.json', value, { maxBytes: 200 });
  assert.throws(() => readPrivateJson('p-cap.json', undefined, { maxBytes: 100 }), over);
  assert.deepEqual(readPrivateJson('p-cap.json', undefined, { maxBytes: 200 }), value);
  // A larger cap than the default reads a file the default would refuse.
  writeFileSync(dataPath('p-cap.json'), `"${'z'.repeat(PRIVATE_MAX_BYTES)}"`);
  assert.throws(() => readPrivateJson('p-cap.json'), over);
  assert.equal((readPrivateJson('p-cap.json', undefined, { maxBytes: 2 * PRIVATE_MAX_BYTES }) as string).length, PRIVATE_MAX_BYTES);
  // The core's path helpers: the same.
  assert.throws(() => writePrivateFileAt(dataPath('p-cap.json'), 'w'.repeat(PRIVATE_MAX_BYTES + 1)), (err: unknown) => err instanceof PrivateFileError && err.problem === 'too_large');
  removePrivate('p-cap.json');
});

test('names are data file names only, as dataPath enforces, for every helper', () => {
  for (const bad of ['../x.json', 'a/b.json', '/etc/passwd', 'X.json', 'x.txt', '.x.json', 'x..json', '', 'x.json/']) {
    assert.throws(() => readPrivateJson(bad), /bad data file name/, bad);
    assert.throws(() => writePrivateJson(bad, 1), /bad data file name/, bad);
    assert.throws(() => removePrivate(bad), /bad data file name/, bad);
  }
  assert.deepEqual(tmpLeft(), []);
});

test('removePrivate removes the file and an older writer leftover; a missing file is fine', () => {
  writePrivateJson('p-gone.json', { s: SECRET });
  writeFileSync(dataPath('p-gone.json') + '.tmp', 'x');
  removePrivate('p-gone.json');
  assert.equal(existsSync(dataPath('p-gone.json')), false);
  assert.equal(existsSync(dataPath('p-gone.json') + '.tmp'), false);
  removePrivate('p-gone.json');
  assert.equal(readPrivateJson('p-gone.json'), undefined);
});

test('the core path helpers: the same guarantees by path, the text as given', () => {
  const p = join(config().dataDir, 'p-at.json');
  writePrivateFileAt(p, '{"exact":1}');
  assert.equal(readFileSync(p, 'utf8'), '{"exact":1}');
  assert.equal(mode(p), 0o600);
  assert.equal(readPrivateFileAt(p), '{"exact":1}');
  assert.equal(readPrivateFileAt(join(config().dataDir, 'p-none.json')), undefined);
});

test('readSecretFile: trimmed; missing, empty, a directory, too large: a clear error naming the path, never the content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'klatchly-secret-'));
  const f = join(dir, 'key');
  writeFileSync(f, `  ${SECRET}\n\n`);
  assert.equal(readSecretFile(f), SECRET);
  const problem = (path: string, opts?: { maxBytes?: number }) => {
    try {
      readSecretFile(path, opts);
    } catch (e) {
      assert.ok(e instanceof PrivateFileError);
      assert.ok(e.message.includes(path));
      assert.ok(!e.message.includes(SECRET) && !String(e.stack).includes(SECRET));
      return e.problem;
    }
    return 'read';
  };
  assert.equal(problem(join(dir, 'none')), 'missing');
  writeFileSync(join(dir, 'blank'), ' \n\t\n');
  assert.equal(problem(join(dir, 'blank')), 'empty');
  assert.equal(problem(dir), 'unreadable');
  assert.equal(problem(f, { maxBytes: 10 }), 'too_large');
  assert.equal(SECRET_MAX_BYTES, 64 * 1024);
  writeFileSync(join(dir, 'huge'), 'k'.repeat(SECRET_MAX_BYTES + 1));
  assert.equal(problem(join(dir, 'huge')), 'too_large');
});

test('nothing is logged, whatever happens: no value, no secret', () => {
  const dir = mkdtempSync(join(tmpdir(), 'klatchly-secret-'));
  writeFileSync(join(dir, 'key'), SECRET);
  writeFileSync(dataPath('p-log-bad.json'), `{"${SECRET}"`);
  const out = captured(() => {
    writePrivateJson('p-log.json', { s: SECRET });
    readPrivateJson('p-log.json');
    readSecretFile(join(dir, 'key'));
    removePrivate('p-log.json');
    for (const f of [() => readPrivateJson('p-log-bad.json'), () => readSecretFile(join(dir, 'none')), () => writePrivateJson('p-log.json', { toJSON: () => { throw new Error('x'); } })]) {
      try {
        f();
      } catch {
        // expected
      }
    }
  });
  assert.equal(out, '');
});
