import { MAYBE_UNDECODABLE, readable, type PasteEnv } from './pastepick';

// The browser side of a paste (pastepick.ts) and of a picture that may not be decodable here (Composer.tsx): whether
// this browser decodes TIFF and HEIC, and the clipboard's picture as a PNG (async Clipboard API). No decoder of our
// own: a picture is only ever decoded by the browser.

/**
 * A 1 × 1 grey baseline TIFF (little-endian, uncompressed, with the fields baseline readers require), decoded once
 * to learn whether this browser decodes TIFF at all, without handing it the owner's picture.
 */
function tinyTiff(): Uint8Array {
  const entries: [tag: number, type: number, value: number][] = [
    [256, 3, 1], // ImageWidth
    [257, 3, 1], // ImageLength
    [258, 3, 8], // BitsPerSample
    [259, 3, 1], // Compression: none
    [262, 3, 1], // PhotometricInterpretation: black is zero
    [273, 4, 0], // StripOffsets (set below)
    [277, 3, 1], // SamplesPerPixel
    [278, 3, 1], // RowsPerStrip
    [279, 4, 1], // StripByteCounts
    [282, 5, 0], // XResolution (offset, set below)
    [283, 5, 0], // YResolution
    [296, 3, 2], // ResolutionUnit: inch
  ];
  const ifd = 8;
  const rationals = ifd + 2 + entries.length * 12 + 4;
  const pixel = rationals + 16;
  const b = new DataView(new ArrayBuffer(pixel + 1));
  [0x49, 0x49, 0x2a, 0x00].forEach((v, i) => b.setUint8(i, v));
  b.setUint32(4, ifd, true);
  b.setUint16(ifd, entries.length, true);
  entries.forEach(([tag, type, value], k) => {
    const e = ifd + 2 + k * 12;
    if (tag === 273) value = pixel;
    if (tag === 282) value = rationals;
    if (tag === 283) value = rationals + 8;
    b.setUint16(e, tag, true);
    b.setUint16(e + 2, type, true);
    b.setUint32(e + 4, 1, true);
    if (type === 3) b.setUint16(e + 8, value, true);
    else b.setUint32(e + 8, value, true);
  });
  for (const off of [rationals, rationals + 8]) {
    b.setUint32(off, 72, true);
    b.setUint32(off + 4, 1, true);
  }
  b.setUint8(pixel, 0x80);
  return new Uint8Array(b.buffer);
}

let tiff: Promise<boolean> | undefined;

/**
 * Whether this browser decodes pictures of this type. TIFF: the tiny one above decoded once. HEIC: no tiny sample
 * fits here, so the same answer: the browsers that decode one decode the other through the system (Safari on
 * Apple's systems); Chromium and Firefox decode neither.
 */
export function decodes(type: string): Promise<boolean> {
  if (!MAYBE_UNDECODABLE.test(type.toLowerCase())) return Promise.resolve(true);
  tiff ??= (async () => {
    if (typeof createImageBitmap !== 'function') return false;
    try {
      const bmp = await createImageBitmap(new Blob([tinyTiff() as Uint8Array<ArrayBuffer>], { type: 'image/tiff' }));
      const ok = bmp.width === 1 && bmp.height === 1;
      bmp.close();
      return ok;
    } catch {
      return false;
    }
  })();
  return tiff;
}

/**
 * The clipboard's picture as a PNG (async Clipboard API: a PNG the browser draws from the system clipboard), 'denied'
 * when the owner or the browser refuses the clipboard (Chromium asks once), null when it holds no picture or the API
 * is missing. Only on a paste (a user gesture), never on its own.
 */
export async function clipboardPng(): Promise<File | 'denied' | null> {
  const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (!clip || typeof clip.read !== 'function') return null;
  try {
    for (const item of await clip.read()) {
      if (!item.types.includes('image/png')) continue;
      const blob = await item.getType('image/png');
      if (blob.size) return new File([blob], 'image.png', { type: 'image/png', lastModified: Date.now() });
    }
    return null;
  } catch (e) {
    return e instanceof DOMException && e.name === 'NotAllowedError' ? 'denied' : null;
  }
}

/** The browser's answers for a paste (pastepick.ts resolvePaste). */
export const pasteEnv: PasteEnv = { decodes, readable, clipboardPng };
