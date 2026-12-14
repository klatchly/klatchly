import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';

// Reading a file that holds a secret, bounded and without ever putting its content in an error (server/private.ts
// for the data volume's private files; config.ts and the packages for the *_FILE secrets). Kept apart from
// private.ts so that config.ts can use it without importing what imports config.ts.

/** Why a private file or a secret file could not be read (never with its content). */
export type PrivateFileProblem = 'missing' | 'unreadable' | 'invalid' | 'too_large' | 'empty';

/** A private file or a secret file that could not be read: `file` names it (a data file's name, a secret's path). */
export class PrivateFileError extends Error {
  constructor(
    readonly file: string,
    readonly problem: PrivateFileProblem,
    message: string,
  ) {
    super(message);
    this.name = 'PrivateFileError';
  }
}

/** The largest secret file read by default (a key, a token, a password). */
export const SECRET_MAX_BYTES = 64 * 1024;

const errno = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? 'error';

/** A file's bytes, at most `max` (undefined: it does not exist). `label` names it in errors. */
export function readCapped(path: string, label: string, max: number): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (e) {
    if (errno(e) === 'ENOENT') return undefined;
    throw new PrivateFileError(label, 'unreadable', `${label} cannot be read (${errno(e)})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new PrivateFileError(label, 'unreadable', `${label} is not a file`);
    if (st.size > max) throw new PrivateFileError(label, 'too_large', `${label} is larger than ${max} bytes`);
    const bytes = readFileSync(fd);
    if (bytes.length > max) throw new PrivateFileError(label, 'too_large', `${label} is larger than ${max} bytes`);
    return bytes;
  } catch (e) {
    if (e instanceof PrivateFileError) throw e;
    throw new PrivateFileError(label, 'unreadable', `${label} cannot be read (${errno(e)})`);
  } finally {
    closeSync(fd);
  }
}

/**
 * A secret given in a file (a `*_FILE` variable: a Compose or Docker secret), trimmed. Throws PrivateFileError,
 * whose message names the path and the reason, never the content: `missing`, `unreadable` (a directory, no right),
 * `too_large` (over `maxBytes`, default 64 KB), `empty` (nothing but blanks). Read at each call: the caller keeps it
 * as long as it wants (most read it once).
 */
export function readSecretFile(path: string, opts: { maxBytes?: number } = {}): string {
  const bytes = readCapped(path, path, opts.maxBytes ?? SECRET_MAX_BYTES);
  if (bytes === undefined) throw new PrivateFileError(path, 'missing', `${path} does not exist`);
  const value = bytes.toString('utf8').trim();
  if (!value) throw new PrivateFileError(path, 'empty', `${path} is empty`);
  return value;
}
