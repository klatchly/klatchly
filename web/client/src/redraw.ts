import type { Redraw } from './attachprep';
import { shrinkImage } from './shrinkrun';

/**
 * A picture re-encoded as another type (attachprep.ts prepareFile), at its size (smaller only past what a canvas
 * holds), off the page (shrinkrun.ts), with the same checks as a shrink: a picture claiming too many pixels is
 * never decoded, nor one whose size cannot be read from its header. A JPEG is drawn on white. null then, or when the
 * browser cannot decode it (HEIC in most browsers) or encode it.
 */
export const redraw: Redraw = async (file, type) => {
  const r = await shrinkImage(file, { type }).promise;
  return r.ok ? r.blob : null;
};
