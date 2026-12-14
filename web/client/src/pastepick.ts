import { readHead } from './attachprep.js';

// What a paste attaches (Composer.tsx onPaste). macOS puts a copied photo on the clipboard in several ways, and a
// browser hands the page what it makes of them: a PNG it drew from the clipboard's picture, a file the clipboard
// links to (the Photos app may link to its library, which the browser may not be allowed to read), a TIFF or a HEIC
// (which only Safari decodes). Of the files offered, the ones this browser can read and decode are kept; when the
// only one is not, the clipboard is asked again through the async Clipboard API for its picture as a PNG (drawn by
// the browser from the system clipboard: a plain PNG it decodes, which then goes the usual way, header checked
// before any decoding), which may ask the owner's permission once. Pure here (the browser's answers are passed in),
// unit-tested (test/pastepick.test.ts); the browser side is decodable.ts.

/** Picture types some browsers do not decode (Safari does, through the system: Chromium and Firefox do not). */
export const MAYBE_UNDECODABLE = /^image\/(tiff|heic|heif|heic-sequence|heif-sequence)$/;

/** The short name of a picture type, for a message ("TIFF", "HEIC"). */
export function formatName(type: string): string {
  const t = type.toLowerCase();
  if (t === 'image/tiff') return 'TIFF';
  if (/^image\/hei[cf](-sequence)?$/.test(t)) return 'HEIC';
  const sub = t.split('/')[1];
  return sub ? sub.toUpperCase() : t;
}

/** What is wrong with a file offered by a paste, if anything. */
export type PasteState = 'ok' | 'unreadable' | 'undecodable';

/** The browser's answers (decodable.ts), or fakes in the tests. */
export interface PasteEnv {
  /** Whether the browser decodes pictures of this type. */
  decodes(type: string): Promise<boolean>;
  /** Whether the browser can read the file's bytes. */
  readable(file: Blob): Promise<boolean>;
  /** The clipboard's picture as a PNG (async Clipboard API), 'denied' when not allowed, null when there is none. */
  clipboardPng(): Promise<File | 'denied' | null>;
}

/** Why a file attached from a paste was not replaced by the clipboard's PNG ('denied': ask to allow it). */
export type PasteNote = 'denied' | 'none';

export interface PasteResult {
  files: File[];
  /** For a file kept although it is not readable or decodable: why the clipboard did not give a PNG instead. */
  notes: Map<File, PasteNote>;
}

/** The state of each file: unreadable first (nothing else can be known), then undecodable by its type. */
export async function pasteStates(files: Blob[], env: Pick<PasteEnv, 'decodes' | 'readable'>): Promise<PasteState[]> {
  return Promise.all(
    files.map(async (f): Promise<PasteState> => {
      if (!(await env.readable(f).catch(() => false))) return 'unreadable';
      const type = f.type.toLowerCase();
      return MAYBE_UNDECODABLE.test(type) && !(await env.decodes(type).catch(() => false)) ? 'undecodable' : 'ok';
    }),
  );
}

/**
 * Which of the files offered to keep, from their states: all of them when all are fine; the picture this browser
 * reads when the paste offers exactly two, one fine picture and one not (two representations of one picture: a PNG
 * beside a TIFF, or beside the unreadable file it was drawn from); 'clipboard' when the only file offered is not
 * fine (ask the clipboard for its PNG); else all of them (the ones not fine say why on their chips).
 */
export function choosePasted(files: { type: string }[], states: PasteState[]): number[] | 'clipboard' {
  const all = files.map((_, i) => i);
  const fine = all.filter((i) => states[i] === 'ok');
  if (fine.length === files.length) return all;
  if (files.length === 1) return 'clipboard';
  const image = (i: number) => files[i]!.type.toLowerCase().startsWith('image/');
  if (files.length === 2 && fine.length === 1 && image(fine[0]!) && all.every((i) => image(i) || states[i] === 'unreadable')) return fine;
  return all;
}

/** The files a paste attaches, the clipboard asked again when needed (call it from the paste only: a user gesture). */
export async function resolvePaste(files: File[], env: PasteEnv): Promise<PasteResult> {
  const notes = new Map<File, PasteNote>();
  if (!files.length) return { files, notes };
  const chosen = choosePasted(files, await pasteStates(files, env));
  if (chosen !== 'clipboard') return { files: chosen.map((i) => files[i]!), notes };
  const png = await env.clipboardPng().catch(() => null);
  if (png instanceof File && (await pasteStates([png], env))[0] === 'ok') return { files: [png], notes };
  notes.set(files[0]!, png === 'denied' ? 'denied' : 'none');
  return { files, notes };
}

/** Whether the browser reads a file's first bytes. */
export const readable = async (file: Blob) => (await readHead(file, 1)) !== null;
