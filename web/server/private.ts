import { closeSync, fchmodSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { dataPath } from './config.js';
import { PrivateFileError, readCapped } from './secretfile.js';

export { PrivateFileError, readSecretFile, type PrivateFileProblem } from './secretfile.js';

// Private files of the data volume: credentials, tokens, keys, and any state a package keeps for itself. One way to
// write them for the core and every package (API 2.6), instead of each re-implementing "a temporary file, then
// renamed":
// - a file is written whole into a NEW temporary file of the same directory (created exclusively, mode 0600 set on
//   its descriptor whatever the umask), synced to disk, then renamed over the old one: a reader sees the old content
//   or the new, never a part; a failure leaves the old file and no temporary one;
// - the writes are synchronous, so two writes of one file in this process never interleave (each ends before any
//   other code runs); between processes (the CLI and the server) the last rename wins and neither file is torn;
// - a temporary file left by an older writer (<name>.tmp, maybe with another mode) is removed, never renamed in;
// - nothing here logs, and no error carries a file's content: only its name and why.
//
// What this does NOT do: encrypt. The protection of what is kept is the file modes (0600, the server's uid) and the
// host's security (the data volume, its backups). Encryption at rest, if it is ever wanted, goes in encode() and
// decode() below, the one place where bytes meet the disk for these files.

/**
 * The largest private file read or written by default (a store of a few hundred entries is far below). The same cap
 * on both sides: a file this process writes is always one it can read back. A store that can grow past it (many
 * long texts) gives its own `maxBytes` to both readPrivateJson and writePrivateJson, and keeps what it writes below.
 */
export const PRIVATE_MAX_BYTES = 16 * 1024 * 1024;

/** Options of the private JSON helpers: `maxBytes`, the largest file read or written (default PRIVATE_MAX_BYTES). */
export interface PrivateFileOptions {
  maxBytes?: number;
}

const tooLarge = (label: string, max: number) => new PrivateFileError(label, 'too_large', `${label} is larger than ${max} bytes`);

// The one place where the private files' bytes are produced and read back: plain UTF-8 today.
const encode = (text: string): Buffer => Buffer.from(text, 'utf8');
const decode = (bytes: Buffer): string => bytes.toString('utf8');

/**
 * Core: a private file by its path (the CLI's data directory, the data token's record). Undefined when it does not
 * exist; PrivateFileError when it cannot be read or is too large.
 */
export function readPrivateFileAt(path: string, label = basename(path), maxBytes = PRIVATE_MAX_BYTES): string | undefined {
  const bytes = readCapped(path, label, maxBytes);
  return bytes === undefined ? undefined : decode(bytes);
}

/**
 * Core: writes a private file by its path (mode 0600, synced, renamed over the old one; see above). PrivateFileError
 * 'too_large', before anything is written, when the text is over `maxBytes`: never a file the reader would refuse.
 */
export function writePrivateFileAt(path: string, text: string, label = basename(path), maxBytes = PRIVATE_MAX_BYTES): void {
  const bytes = encode(text);
  if (bytes.length > maxBytes) throw tooLarge(label, maxBytes);
  // A leftover of the older writers (they all used <file>.tmp): gone, whatever its mode.
  rmSync(`${path}.tmp`, { force: true });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd: number | undefined;
  try {
    // Exclusive: created now, by this write, never a file someone else prepared.
    fd = openSync(tmp, 'wx', 0o600);
    // The umask may have taken bits off (or a stricter one left it unwritable to us later): 0600 exactly.
    fchmodSync(fd, 0o600);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } catch (e) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
    rmSync(tmp, { force: true });
    throw e;
  }
  // The rename itself made durable (best effort: not every file system lets a directory be synced).
  try {
    const d = openSync(dirname(path), 'r');
    try {
      fsyncSync(d);
    } finally {
      closeSync(d);
    }
  } catch {
    // the file is written; only its durability across a power cut is less certain
  }
}

/**
 * A private JSON file of the data volume (`name` as for dataPath: a plain `*.json` name, never a path).
 *
 * - undefined when the file does not exist (a first run, or removed);
 * - `parse` (optional) checks and shapes what was read: what it returns is the answer (undefined: nothing usable,
 *   read as absent); without it, the parsed JSON as is;
 * - throws PrivateFileError when the file exists but cannot be read (`unreadable`), is too large (`too_large`) or
 *   is not JSON (`invalid`): the caller decides (start empty, set it aside, refuse), and a later write replaces it;
 * - `opts.maxBytes`: the largest file read (default PRIVATE_MAX_BYTES, 16 MB), the same as given to writePrivateJson.
 */
export function readPrivateJson<T = unknown>(name: string, parse?: (value: unknown) => T | undefined, opts: PrivateFileOptions = {}): T | undefined {
  const text = readPrivateFileAt(dataPath(name), name, opts.maxBytes ?? PRIVATE_MAX_BYTES);
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PrivateFileError(name, 'invalid', `${name} is not valid JSON`);
  }
  return parse ? parse(value) : (value as T);
}

/**
 * Writes a private JSON file of the data volume: the whole value (JSON and a line end), mode 0600, atomically (see
 * the top of server/private.ts). Throws on a value JSON cannot hold, a PrivateFileError 'too_large' when it is over
 * `opts.maxBytes` (default PRIVATE_MAX_BYTES: what readPrivateJson reads), or when the disk refuses; the old file
 * stays.
 */
export function writePrivateJson(name: string, value: unknown, opts: PrivateFileOptions = {}): void {
  const path = dataPath(name);
  const text = JSON.stringify(value);
  if (typeof text !== 'string') throw new TypeError(`${name}: the value is not JSON`);
  writePrivateFileAt(path, `${text}\n`, name, opts.maxBytes ?? PRIVATE_MAX_BYTES);
}

/** Removes a private file of the data volume (nothing to do when it does not exist), and an older writer's leftover. */
export function removePrivate(name: string): void {
  const path = dataPath(name);
  rmSync(path, { force: true });
  rmSync(`${path}.tmp`, { force: true });
}
