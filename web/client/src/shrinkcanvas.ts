import { type Attempt, type ShrinkEnv } from './shrink';

// The browser side of a shrink or a conversion (shrink.ts runShrink): the browser's own decoder (createImageBitmap,
// EXIF orientation applied), a canvas, its encoder. In the worker (shrink.worker.ts) an OffscreenCanvas; on the page
// (no worker, or no OffscreenCanvas) a <canvas>. No third-party parser: only re-encoded pixels come out, so no EXIF,
// GPS or other metadata of the original.

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;
type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

const makeCanvas = (w: number, h: number): AnyCanvas => {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
};

const toBlob = (c: AnyCanvas, type: string, quality: number): Promise<Blob | null> =>
  'convertToBlob' in c ? c.convertToBlob({ type, quality }).catch(() => null) : new Promise((ok) => c.toBlob(ok, type, quality));

/** Lets go of a canvas's pixels at once (browsers keep them until collected otherwise). */
const release = (c: AnyCanvas) => {
  c.width = 0;
  c.height = 0;
};

/** Whether a side of 512 px at most of the picture has a pixel that is not opaque. */
async function hasAlpha(bmp: ImageBitmap): Promise<boolean> {
  const k = Math.min(1, 512 / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * k));
  const h = Math.max(1, Math.round(bmp.height * k));
  const c = makeCanvas(w, h);
  try {
    const g = c.getContext('2d', { willReadFrequently: true }) as Ctx | null;
    if (!g) return false;
    g.drawImage(bmp, 0, 0, w, h);
    const px = g.getImageData(0, 0, w, h).data;
    for (let i = 3; i < px.length; i += 4) if (px[i]! < 255) return true;
    return false;
  } finally {
    release(c);
  }
}

async function encode(bmp: ImageBitmap, a: Attempt): Promise<Blob | null> {
  const c = makeCanvas(a.width, a.height);
  try {
    const g = c.getContext('2d', { alpha: a.type !== 'image/jpeg' }) as Ctx | null;
    if (!g) return null;
    if (a.type === 'image/jpeg') {
      // No transparency in a JPEG: on white, as most apps show it.
      g.fillStyle = '#fff';
      g.fillRect(0, 0, a.width, a.height);
    }
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(bmp, 0, 0, a.width, a.height);
    return await toBlob(c, a.type, a.quality);
  } finally {
    release(c);
  }
}

/** The browser side for this file. */
export function canvasEnv(file: Blob): ShrinkEnv<ImageBitmap, Blob> {
  return {
    head: async (bytes) => new Uint8Array(await file.slice(0, bytes).arrayBuffer()),
    decode: () => createImageBitmap(file, { imageOrientation: 'from-image' }),
    hasAlpha,
    encode,
  };
}
