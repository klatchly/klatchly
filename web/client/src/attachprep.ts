import { imageConversion, type AttachmentCaps, type ConvertTarget } from '../../server/attachplan.js';

// A file as the composer gets it (picked, dropped, pasted) made ready for the chat's network before its plan
// (caps.ts attachmentPlan) and its upload. A pasted picture may come with no type or a generic one and no name
// (some clipboards, some apps): its type is read from its first bytes and it gets a name. A picture the network
// refuses as such (caps: attachmentPlanFor) but would take as a PNG or JPEG is re-encoded (attachplan.ts
// imageConversion; redraw.ts: in the browser, shrink.ts) rather than refused. GIFs are not: an animation would
// silently become a still. One that is only too large is not made smaller here: the composer offers it (shrink.ts),
// or does it when the owner chose so. The pure parts are unit-tested (test/attachprep.test.ts); the canvas in the
// browser by the end-to-end tests of a connector whose network takes pictures only as PNG or JPEG.

const HEAD = 16;

/** The picture type of these first bytes, or undefined. */
export function sniffImage(b: Uint8Array): string | undefined {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v)) return 'image/png';
  if (b.length >= 4 && ascii(0, 4) === 'GIF8') return 'image/gif';
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (b.length >= 12 && ['ftypavif', 'ftypavis'].includes(ascii(4, 12))) return 'image/avif';
  if (b.length >= 2 && ascii(0, 2) === 'BM') return 'image/bmp';
  if (b.length >= 4 && (ascii(0, 4) === 'II*\0' || ascii(0, 4) === 'MM\0*')) return 'image/tiff';
  if (b.length >= 12 && ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx'].includes(brand)) return 'image/heic';
    if (['mif1', 'msf1'].includes(brand)) return 'image/heif';
  }
  return undefined;
}

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

/**
 * A file whose bytes the browser cannot read at all (no error from the picture: the read itself fails). macOS gives
 * this for a photo pasted from the Photos app as a link to its library, which the browser may not open.
 */
export class UnreadableFile extends Error {
  constructor(readonly type: string) {
    super('unreadable file');
  }
}

/** The file's first `n` bytes, or null when the browser cannot read them. */
export async function readHead(file: Blob, n = HEAD): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await file.slice(0, n).arrayBuffer());
  } catch {
    return null;
  }
}

/** Whether the browser said nothing useful about the file's type. */
export const untyped = (type: string) => !type || type === 'application/octet-stream';

/**
 * The name to send a file under: its own, its extension changed when its type did (a conversion), or "image.png"
 * style when it has none (a pasted picture). A name made here has no control characters or path separators, and
 * its extension is always the one of its new type.
 */
export function nameFor(name: string, type: string, converted: boolean): string {
  const ext = EXT[type];
  if (!name.trim()) return ext ? `image.${ext}` : 'file';
  if (!converted || !ext) return name;
  const dot = name.lastIndexOf('.');
  const base = (dot > 0 ? name.slice(0, dot) : name).replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 200);
  return `${base}.${ext}`;
}

/**
 * Re-encodes a picture as `type`, at its size (smaller only past what a canvas holds); null when it cannot
 * (redraw.ts: in the browser, shrink.ts).
 */
export type Redraw = (file: Blob, type: ConvertTarget) => Promise<Blob | null>;

/**
 * The type to plan a file under: what its first bytes say when the browser said nothing useful, or when it said a
 * picture type its bytes contradict (a HEIC or TIFF named .jpg: planned, and refused, as what it really is).
 */
export function typeFor(declared: string, head: Uint8Array): string {
  const type = declared.toLowerCase();
  const sniffed = sniffImage(head);
  if (!sniffed) return type;
  return untyped(type) || (type.startsWith('image/') && type !== sniffed) ? sniffed : type;
}

/**
 * The file to plan and upload for a chat with these capabilities (the same file when nothing needs doing). Its
 * plan is made on what comes out: a re-encoded picture still too large is refused for its size, with the limit.
 * Throws UnreadableFile when the browser cannot read its bytes (nothing would upload either).
 */
export async function prepareFile(file: File, caps: AttachmentCaps | null | undefined, redraw: Redraw): Promise<File> {
  const head = await readHead(file);
  if (!head) throw new UnreadableFile(file.type);
  const type = typeFor(file.type, head);
  const name = nameFor(file.name, type, false);
  let out = type === file.type && name === file.name ? file : new File([file], name, { type, lastModified: file.lastModified });
  const conv = imageConversion(caps, out.type, out.size);
  const redrawn = conv ? await redraw(out, conv.type).catch(() => null) : null;
  if (conv && redrawn) out = new File([redrawn], nameFor(out.name, conv.type, true), { type: conv.type, lastModified: file.lastModified });
  return out;
}
