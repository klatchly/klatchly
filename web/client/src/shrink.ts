import type { OversizedPhotos } from '../../server/prefkeys.js';

// A picture too large for the chat's network, made smaller in the browser (never on the server: the original is
// not uploaded). Pure here, unit-tested (test/shrink.test.ts): the header read that refuses decompression bombs
// before anything is decoded, the sizes and qualities tried, the search for the first one under the network's
// limit, and what the composer does under the owner's choice (Settings → General → Oversized photos). The browser
// side (decoding with the browser's own decoder, drawing, encoding) is shrinkcanvas.ts, run in a worker
// (shrink.worker.ts) by shrinkrun.ts. Only re-encoded pixels come out: no EXIF (place, camera), no other metadata.

/** At most this many pixels are decoded (a picture claiming more is refused before decoding). */
export const MAX_PIXELS = 100_000_000;
/** Nor a side longer than this (what a canvas or a bitmap holds at most in browsers). */
export const MAX_EDGE = 32_767;
/** The largest canvas drawn: 4096 × 4096, iOS Safari's canvas area limit (a larger one silently draws nothing). */
export const CANVAS_MAX_PIXELS = 4096 * 4096;
/** Long edges tried, largest first (never larger than the picture's own). Below the last one: refused. */
export const EDGES = [4096, 3072, 2560, 2048, 1600] as const;
/** JPEG qualities tried at each edge; the floor only at the smallest one. */
export const QUALITIES = [0.9, 0.8] as const;
export const QUALITY_FLOOR = 0.7;
/** The result must weigh at most this share of the limit (some networks count a little more than the file). */
export const MARGIN = 0.95;
/** The quality of a plain conversion (a type the network refuses, same size). */
export const CONVERT_QUALITY = 0.92;
/** A header holding the picture's size is looked for in this many first bytes (JPEG: past EXIF and its thumbnail). */
export const HEAD_BYTES = 1024 * 1024;
/**
 * Then, when none was found there, in this many (a JPEG with many large segments before its frame header, an
 * AVIF/HEIC with a large box before its `meta`). Past it, or with none at all, the picture is refused undecoded.
 */
export const HEAD_MAX_BYTES = 16 * 1024 * 1024;

export type OutType = 'image/jpeg' | 'image/png';

export interface Size {
  width: number;
  height: number;
}

/** One encoding to try. */
export interface Attempt extends Size {
  type: OutType;
  quality: number;
}

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!);
const u32le = (b: Uint8Array, i: number) => ((b[i + 3]! << 24) >>> 0) + ((b[i + 2]! << 16) | (b[i + 1]! << 8) | b[i]!);
const i32le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24);
const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

const sized = (width: number, height: number): Size | undefined => (width > 0 && height > 0 ? { width, height } : undefined);
const larger = (a: Size | undefined, b: Size | undefined) => (!a || (b && b.width * b.height > a.width * a.height) ? b : a);

/**
 * The content [start, end) of the first ISOBMFF box of type `want` among the boxes in [from, to): undefined when it
 * is not there, or when a box before it (or it) runs past `to` (more bytes are needed, or the file is malformed).
 */
function box(b: Uint8Array, from: number, to: number, want: string): [number, number] | undefined {
  let i = from;
  while (i + 8 <= to) {
    let size = u32be(b, i);
    const type = ascii(b, i + 4, i + 8);
    let head = 8;
    if (size === 1) {
      // A 64-bit size: past 4 GB never fits in the bytes read.
      if (i + 16 > to || u32be(b, i + 8) !== 0) return undefined;
      size = u32be(b, i + 12);
      head = 16;
    } else if (size === 0) size = to - i; // to the end
    if (size < head || i + size > to) return undefined;
    if (type === want) return [i + head, i + size];
    i += size;
  }
  return undefined;
}

/**
 * AVIF / HEIC: the largest `ispe` (image spatial extents) among the item properties (meta → iprp → ipco), which
 * covers the primary item, a grid's output and its tiles alike.
 */
function isobmffSize(b: Uint8Array): Size | undefined {
  const meta = box(b, 0, b.length, 'meta');
  if (!meta || meta[0] + 4 > meta[1]) return undefined;
  const iprp = box(b, meta[0] + 4, meta[1], 'iprp'); // meta is a full box: version and flags first
  const ipco = iprp && box(b, iprp[0], iprp[1], 'ipco');
  if (!ipco) return undefined;
  let best: Size | undefined;
  for (let i = ipco[0]; i + 8 <= ipco[1]; ) {
    const size = u32be(b, i);
    if (size < 8 || i + size > ipco[1]) return undefined;
    if (ascii(b, i + 4, i + 8) === 'ispe') {
      if (size < 20) return undefined;
      const s = sized(u32be(b, i + 12), u32be(b, i + 16));
      if (!s) return undefined;
      best = larger(best, s);
    }
    i += size;
  }
  return best;
}

/** TIFF: ImageWidth (256) and ImageLength (257) of the first image (the one a browser shows). */
function tiffSize(b: Uint8Array): Size | undefined {
  const le = b[0] === 0x49;
  const u16 = (i: number) => (le ? u16le(b, i) : u16be(b, i));
  const u32 = (i: number) => (le ? u32le(b, i) : u32be(b, i));
  const ifd = u32(4);
  if (ifd + 2 > b.length) return undefined;
  let width = 0;
  let height = 0;
  for (let k = 0, n = u16(ifd); k < n; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > b.length) return undefined;
    const tag = u16(e);
    const type = u16(e + 2);
    const v = type === 3 ? u16(e + 8) : type === 4 ? u32(e + 8) : 0;
    if (tag === 256) width = v;
    else if (tag === 257) height = v;
  }
  return sized(width, height);
}

/** ICO: the largest of its images, as its directory says (256 at most) or as the PNG or BMP inside says. */
function icoSize(b: Uint8Array): Size | undefined {
  const n = u16le(b, 4);
  let best: Size | undefined;
  for (let k = 0; k < n; k++) {
    const e = 6 + k * 16;
    if (e + 16 > b.length) return undefined;
    const off = u32le(b, e + 12);
    if (off + 24 > b.length) return undefined;
    best = larger(best, sized(b[e] || 256, b[e + 1] || 256));
    const inner =
      b[off] === 0x89 && ascii(b, off + 1, off + 4) === 'PNG'
        ? sized(u32be(b, off + 16), u32be(b, off + 20))
        : sized(Math.abs(i32le(b, off + 4)), Math.ceil(Math.abs(i32le(b, off + 8)) / 2)); // a BMP: its height twice (mask)
    if (!inner) return undefined;
    best = larger(best, inner);
  }
  return best;
}

/**
 * The picture's size as its header states it (PNG, JPEG, GIF, WebP, BMP, AVIF/HEIC, TIFF, ICO), or undefined
 * (another type, a truncated header, or none found in these bytes). Reads only fixed offsets, JPEG segment lengths,
 * ISOBMFF box sizes and TIFF/ICO directories, every read bounded by the buffer: nothing is decoded. As stored (an
 * EXIF rotation swaps the sides, not their product). Of several images (a grid, an icon's sizes): the largest.
 */
export function imageSize(b: Uint8Array): Size | undefined {
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 4) === 'PNG' && ascii(b, 12, 16) === 'IHDR') return sized(u32be(b, 16), u32be(b, 20));
  if (b.length >= 10 && ascii(b, 0, 4) === 'GIF8') return sized(u16le(b, 6), u16le(b, 8));
  if (b.length >= 26 && ascii(b, 0, 2) === 'BM') {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return sized(Math.abs(dv.getInt32(18, true)), Math.abs(dv.getInt32(22, true)));
  }
  if (b.length >= 30 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') {
    const chunk = ascii(b, 12, 16);
    if (chunk === 'VP8 ') return sized(u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff);
    if (chunk === 'VP8L') return sized(1 + (((b[22]! & 0x3f) << 8) | b[21]!), 1 + (((b[24]! & 0x0f) << 10) | (b[23]! << 2) | ((b[22]! & 0xc0) >> 6)));
    if (chunk === 'VP8X') return sized(1 + u24le(b, 24), 1 + u24le(b, 27));
    return undefined;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return undefined;
      const m = b[i + 1]!;
      if (m === 0xff) {
        i++; // fill byte
        continue;
      }
      // Start of frame (baseline, progressive, lossless, arithmetic…): not DHT (C4), JPG (C8) or DAC (CC).
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return sized(u16be(b, i + 7), u16be(b, i + 5));
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
        i += 2;
        continue;
      }
      if (m === 0xd9 || m === 0xda) return undefined; // end, or the scan before any frame header
      const len = u16be(b, i + 2);
      if (len < 2) return undefined;
      i += 2 + len;
    }
    return undefined;
  }
  if (b.length >= 16 && ascii(b, 4, 8) === 'ftyp') return isobmffSize(b);
  if (b.length >= 8 && (ascii(b, 0, 4) === 'II*\0' || ascii(b, 0, 4) === 'MM\0*')) return tiffSize(b);
  if (b.length >= 6 && u16le(b, 0) === 0 && u16le(b, 2) === 1 && u16le(b, 4) > 0) return icoSize(b);
  return undefined;
}

/** Whether a picture of this size may be decoded: 'too-big' past the limits (a decompression bomb, or simply huge). */
export function checkSize(s: Size): 'ok' | 'too-big' | 'invalid' {
  if (!(s.width > 0 && s.height > 0) || !Number.isFinite(s.width) || !Number.isFinite(s.height)) return 'invalid';
  if (s.width > MAX_EDGE || s.height > MAX_EDGE || s.width * s.height > MAX_PIXELS) return 'too-big';
  return 'ok';
}

/** The size within a long edge of `edge`, ratio kept, never enlarged. */
export function fitEdge(s: Size, edge: number): Size {
  const k = edge / Math.max(s.width, s.height);
  if (k >= 1) return { width: s.width, height: s.height };
  return { width: Math.max(1, Math.round(s.width * k)), height: Math.max(1, Math.round(s.height * k)) };
}

/** The size within a canvas's area (CANVAS_MAX_PIXELS), ratio kept, never enlarged. */
export function fitCanvas(s: Size): Size {
  const k = Math.sqrt(CANVAS_MAX_PIXELS / (s.width * s.height));
  if (k >= 1) return { width: s.width, height: s.height };
  return { width: Math.max(1, Math.floor(s.width * k)), height: Math.max(1, Math.floor(s.height * k)) };
}

/**
 * The encodings to try, in order, for a picture of this size: its own long edge (at most 4096), then 3072, 2560,
 * 2048 and 1600 when smaller than it; JPEG at 0.9 then 0.8 at each, 0.7 only at the last. With `png` (transparency
 * that a PNG within the limit would keep): a PNG at the first edge and at 2048 first.
 */
export function attempts(s: Size, png = false): Attempt[] {
  const first = Math.min(Math.max(s.width, s.height), EDGES[0]);
  const edges = [first, ...EDGES.filter((e) => e < first)];
  const out: Attempt[] = [];
  if (png) for (const e of new Set([first, Math.min(first, 2048)])) out.push({ ...fitEdge(s, e), type: 'image/png', quality: 1 });
  edges.forEach((e, i) => {
    const qs = i === edges.length - 1 ? [...QUALITIES, QUALITY_FLOOR] : QUALITIES;
    for (const q of qs) out.push({ ...fitEdge(s, e), type: 'image/jpeg', quality: q });
  });
  return out;
}

/** What a result may weigh for a network limit of `max` bytes. */
export const budget = (max: number) => Math.floor(max * MARGIN);

/** A decoded picture (an ImageBitmap in the browser). */
export interface Decoded extends Size {
  close(): void;
}
/** An encoded result (a Blob in the browser). */
export interface Encoded {
  size: number;
  type: string;
}

/** The browser side of a shrink (shrinkcanvas.ts), or a fake in the tests. */
export interface ShrinkEnv<D extends Decoded, B extends Encoded> {
  /** The file's first `bytes` bytes (fewer when it is shorter). */
  head(bytes: number): Promise<Uint8Array>;
  /** Decodes it with the browser's own decoder, its EXIF orientation applied. */
  decode(): Promise<D>;
  /** Whether it has transparent pixels. */
  hasAlpha(d: D): Promise<boolean>;
  /** Draws it at the attempt's size and encodes it; null when the browser cannot. */
  encode(d: D, a: Attempt): Promise<B | null>;
}

export interface ShrinkRequest {
  /** The network's limit for a JPEG picture: the search. Without it, a plain conversion to `type`. */
  maxBytes?: number;
  /** Its limit for a PNG picture, when a PNG may keep this one's transparency. */
  pngMaxBytes?: number;
  /** A plain conversion's type (no maxBytes). */
  type?: OutType;
}

/** 'unreadable': the browser could not read the file's bytes at all (not a picture problem: the read failed). */
export type ShrinkFailure = 'too-big' | 'unreadable' | 'decode' | 'no-fit' | 'failed';
export type ShrinkOutcome<B> =
  | { ok: true; blob: B; type: OutType; width: number; height: number; srcWidth: number; srcHeight: number; quality: number }
  | { ok: false; reason: ShrinkFailure };

/**
 * Makes the picture fit: refused when its header claims too many pixels, or states no size that can be read (both
 * before decoding: a decompression bomb is never handed to the decoder), or its decoded size does (before any canvas); then each attempt in order until one weighs at most MARGIN of its limit, of exactly the type
 * asked (a browser that cannot encode a type silently gives a PNG). 'no-fit' when none does above the quality floor
 * and the smallest edge: never a heavier degradation without saying so. 'failed': the browser could not draw or
 * encode (out of memory).
 */
export async function runShrink<D extends Decoded, B extends Encoded>(req: ShrinkRequest, env: ShrinkEnv<D, B>, progress?: (done: number, of: number) => void): Promise<ShrinkOutcome<B>> {
  const head = (n: number) => env.head(n).catch(() => new Uint8Array(0));
  let first: Uint8Array;
  try {
    first = await env.head(HEAD_BYTES);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  let declared = imageSize(first);
  if (!declared && first.length >= HEAD_BYTES) declared = imageSize(await head(HEAD_MAX_BYTES));
  // Fails closed: no size read from the header (an unknown type, a truncated or odd header), no decoding.
  if (!declared) return { ok: false, reason: 'decode' };
  if (checkSize(declared) !== 'ok') return { ok: false, reason: 'too-big' };
  let d: D;
  try {
    d = await env.decode();
  } catch {
    return { ok: false, reason: 'decode' };
  }
  try {
    const src = { width: d.width, height: d.height };
    const sized = checkSize(src);
    if (sized !== 'ok') return { ok: false, reason: sized === 'too-big' ? 'too-big' : 'decode' };
    const done = (blob: B, a: Attempt): ShrinkOutcome<B> => ({ ok: true, blob, type: a.type, width: a.width, height: a.height, srcWidth: src.width, srcHeight: src.height, quality: a.quality });
    if (!req.maxBytes) {
      const a: Attempt = { ...fitCanvas(src), type: req.type ?? 'image/png', quality: CONVERT_QUALITY };
      const blob = await env.encode(d, a);
      return blob && blob.type === a.type ? done(blob, a) : { ok: false, reason: 'failed' };
    }
    const png = req.pngMaxBytes !== undefined && (await env.hasAlpha(d).catch(() => false));
    const list = attempts(src, png);
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!;
      progress?.(i, list.length);
      const blob = await env.encode(d, a);
      if (!blob) return { ok: false, reason: 'failed' };
      if (blob.type !== a.type) continue;
      if (blob.size <= budget(a.type === 'image/png' ? req.pngMaxBytes! : req.maxBytes)) return done(blob, a);
    }
    return { ok: false, reason: 'no-fit' };
  } catch {
    return { ok: false, reason: 'failed' };
  } finally {
    d.close();
  }
}

/** How many shrinks or conversions run at once: each decodes a whole picture (up to 400 MB at MAX_PIXELS). */
export const MAX_RUNNING = 1;

/** A place to run in (Slots.take): `ready` once it is this one's turn; `release` frees it, or leaves the line. */
export interface Slot {
  ready: Promise<void>;
  release(): void;
}

/**
 * At most `n` at a time, the others waiting in line, first come first served: several large photos attached at
 * once are decoded one after the other, never together (a phone's tab would run out of memory).
 */
export function slots(n: number) {
  let busy = 0;
  const line: (() => void)[] = [];
  const next = () => {
    while (busy < n && line.length) {
      busy++;
      line.shift()!();
    }
  };
  return {
    take(): Slot {
      let granted = false;
      let released = false;
      let grant!: () => void;
      const ready = new Promise<void>((ok) => {
        grant = () => {
          granted = true;
          ok();
        };
      });
      line.push(grant);
      next();
      return {
        ready,
        release() {
          if (released) return;
          released = true;
          if (granted) busy--;
          else line.splice(line.indexOf(grant), 1);
          next();
        },
      };
    },
    get running() {
      return busy;
    },
    get waiting() {
      return line.length;
    },
  };
}

/**
 * What the composer does with an oversized picture under the owner's choice: `auto`, shrink it as soon as it is
 * attached; otherwise offer it on the chip, with the explanation first (`confirm`) while no choice was ever made.
 */
export function oversizedAction(pref: OversizedPhotos | undefined): { auto: boolean; confirm: boolean } {
  return { auto: pref === 'auto', confirm: pref === undefined };
}
