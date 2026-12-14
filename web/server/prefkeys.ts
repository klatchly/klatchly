// The owner's preferences that follow them on every device (server/prefs.ts keeps them, Settings → General → Sending
// changes them): their keys, values and validation. Pure, shared by the server and the client. A key never chosen is
// absent: the client then uses its default (and may explain once, like the oversized photos dialog).

/** A picture too large for the chat's network (client/src/shrink.ts): offer to make it smaller, or do it at once. */
export const OVERSIZED_PHOTOS = ['ask', 'auto'] as const;
export type OversizedPhotos = (typeof OVERSIZED_PHOTOS)[number];

export interface Prefs {
  oversizedPhotos?: OversizedPhotos;
}

const VALIDATORS: { [K in keyof Required<Prefs>]: (v: unknown) => v is Required<Prefs>[K] } = {
  oversizedPhotos: (v): v is OversizedPhotos => typeof v === 'string' && (OVERSIZED_PHOTOS as readonly string[]).includes(v),
};

/**
 * The preferences of an object: only known keys with valid values. `strict` (a request): undefined as soon as one key
 * is unknown or one value invalid, or for anything but a plain object; otherwise (the stored file) those are dropped.
 */
export function validPrefs(v: unknown, strict: boolean): Prefs | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return strict ? undefined : {};
  const out: Prefs = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const check = Object.hasOwn(VALIDATORS, k) ? (VALIDATORS as Record<string, (x: unknown) => boolean>)[k] : undefined;
    if (check?.(val)) (out as Record<string, unknown>)[k] = val;
    else if (strict) return undefined;
  }
  return out;
}
