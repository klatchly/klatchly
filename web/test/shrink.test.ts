import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  attempts,
  budget,
  checkSize,
  fitCanvas,
  fitEdge,
  HEAD_BYTES,
  HEAD_MAX_BYTES,
  imageSize,
  MAX_PIXELS,
  oversizedAction,
  runShrink,
  MAX_RUNNING,
  slots,
  type Attempt,
  type Decoded,
  type Encoded,
  type ShrinkEnv,
} from '../client/src/shrink.js';

// A picture too large for the network made smaller in the browser (client/src/shrink.ts): the header read that
// refuses huge pictures before decoding, the sizes and qualities tried, the search under the limit with a fake
// encoder, the failures said as such, and what the composer does under the owner's choice.

const png = (w: number, h: number) => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};
/** A JPEG with an APP1 (EXIF) segment of `exif` bytes, then a progressive SOF2 of w x h. */
const jpeg = (w: number, h: number, exif = 100) => {
  const b = new Uint8Array(2 + 4 + exif + 19);
  const dv = new DataView(b.buffer);
  b.set([0xff, 0xd8, 0xff, 0xe1]);
  dv.setUint16(4, exif + 2);
  const sof = 6 + exif;
  b.set([0xff, 0xc2], sof);
  dv.setUint16(sof + 2, 17);
  b[sof + 4] = 8;
  dv.setUint16(sof + 5, h);
  dv.setUint16(sof + 7, w);
  return b;
};

/** A JPEG whose SOF2 (w x h) comes after `n` APP15 segments of 64 kB each (over 1 MB from 17 of them). */
const padded = (w: number, h: number, n: number) => {
  const seg = 65_535;
  const b = new Uint8Array(2 + n * (2 + seg) + 19);
  const dv = new DataView(b.buffer);
  b.set([0xff, 0xd8]);
  for (let k = 0; k < n; k++) {
    const i = 2 + k * (2 + seg);
    b.set([0xff, 0xef], i);
    dv.setUint16(i + 2, seg);
  }
  const sof = 2 + n * (2 + seg);
  b.set([0xff, 0xc0], sof);
  dv.setUint16(sof + 2, 17);
  dv.setUint16(sof + 5, h);
  dv.setUint16(sof + 7, w);
  return b;
};
/** An ISOBMFF box. */
const bx = (type: string, ...parts: Uint8Array[]) => {
  const len = 8 + parts.reduce((n, p) => n + p.length, 0);
  const b = new Uint8Array(len);
  new DataView(b.buffer).setUint32(0, len);
  b.set(new TextEncoder().encode(type), 4);
  let i = 8;
  for (const p of parts) (b.set(p, i), (i += p.length));
  return b;
};
const u32s = (...v: number[]) => {
  const b = new Uint8Array(v.length * 4);
  v.forEach((x, i) => new DataView(b.buffer).setUint32(i * 4, x));
  return b;
};
/** An AVIF: ftyp, then meta → iprp → ipco holding an `ispe` per size given (a grid and its tiles), then `mdat`. */
const avif = (...sizes: [number, number][]) => {
  const ispe = sizes.map(([w, h]) => bx('ispe', u32s(0, w, h)));
  const meta = bx('meta', u32s(0), bx('hdlr', new Uint8Array(25)), bx('iprp', bx('ipco', ...ispe), bx('ipma', u32s(0, 0))));
  const out = [bx('ftyp', new TextEncoder().encode('avifmif1miaf')), meta, bx('mdat', new Uint8Array(64))];
  return Uint8Array.from(out.flatMap((p) => [...p]));
};
/** A TIFF (II or MM) with ImageWidth as a SHORT and ImageLength as a LONG. */
const tiff = (w: number, h: number, le = true) => {
  const b = new Uint8Array(8 + 2 + 2 * 12 + 4);
  const dv = new DataView(b.buffer);
  b.set(new TextEncoder().encode(le ? 'II' : 'MM'));
  dv.setUint16(2, 42, le);
  dv.setUint32(4, 8, le);
  dv.setUint16(8, 2, le);
  dv.setUint16(10, 256, le);
  dv.setUint16(12, 3, le);
  dv.setUint32(14, 1, le);
  dv.setUint16(18, w, le);
  dv.setUint16(22, 257, le);
  dv.setUint16(24, 4, le);
  dv.setUint32(26, 1, le);
  dv.setUint32(30, h, le);
  return b;
};
/** An ICO with one entry (directory 0 x 0: 256) holding a PNG that claims w x h. */
const ico = (w: number, h: number) => {
  const b = new Uint8Array(6 + 16 + 33);
  const dv = new DataView(b.buffer);
  dv.setUint16(2, 1, true);
  dv.setUint16(4, 1, true);
  dv.setUint32(6 + 12, 22, true);
  b.set(png(w, h), 22);
  return b;
};

test('imageSize: AVIF/HEIC (largest ispe), TIFF, ICO (the PNG inside); malformed or truncated: undefined', () => {
  assert.deepEqual(imageSize(avif([4032, 3024])), { width: 4032, height: 3024 });
  assert.deepEqual(imageSize(avif([512, 512], [65_000, 65_000])), { width: 65_000, height: 65_000 }, 'a grid claiming far more than its tiles');
  assert.equal(imageSize(avif([4032, 3024]).subarray(0, 60)), undefined, 'meta past the bytes read');
  assert.equal(imageSize(Uint8Array.from([...bx('ftyp', new Uint8Array(8)), ...bx('mdat', new Uint8Array(32))])), undefined, 'no meta');
  assert.deepEqual(imageSize(tiff(6000, 4000)), { width: 6000, height: 4000 });
  assert.deepEqual(imageSize(tiff(6000, 4000, false)), { width: 6000, height: 4000 }, 'big-endian');
  assert.equal(imageSize(tiff(6000, 4000).subarray(0, 20)), undefined);
  assert.deepEqual(imageSize(ico(65_535, 65_535)), { width: 65_535, height: 65_535 }, 'a PNG bomb inside an icon');
  assert.deepEqual(imageSize(ico(16, 16)), { width: 256, height: 256 }, 'its directory when larger');
  assert.equal(imageSize(ico(16, 16).subarray(0, 30)), undefined);
  assert.equal(imageSize(padded(65_000, 65_000, 17).subarray(0, HEAD_BYTES)), undefined, 'a SOF past the first bytes');
  assert.deepEqual(imageSize(padded(65_000, 65_000, 17)), { width: 65_000, height: 65_000 });
});

test('imageSize: the size a header claims, bounded reads, nothing decoded', () => {
  assert.deepEqual(imageSize(png(4032, 3024)), { width: 4032, height: 3024 });
  assert.deepEqual(imageSize(jpeg(3024, 4032)), { width: 3024, height: 4032 });
  assert.deepEqual(imageSize(jpeg(8000, 6000, 60_000)), { width: 8000, height: 6000 }, 'past a large EXIF segment');
  const gif = new TextEncoder().encode('GIF89a');
  assert.deepEqual(imageSize(Uint8Array.from([...gif, 0x40, 0x01, 0xf0, 0x00])), { width: 320, height: 240 });
  const bmp = new Uint8Array(30);
  bmp.set([0x42, 0x4d]);
  new DataView(bmp.buffer).setInt32(18, 640, true);
  new DataView(bmp.buffer).setInt32(22, -480, true);
  assert.deepEqual(imageSize(bmp), { width: 640, height: 480 }, 'top-down BMP');
  const vp8x = new Uint8Array(30);
  vp8x.set(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8X'));
  vp8x.set([0x3f, 0x1f, 0x00], 24); // 8000 - 1
  vp8x.set([0x6f, 0x17, 0x00], 27); // 6000 - 1
  assert.deepEqual(imageSize(vp8x), { width: 8000, height: 6000 });
  // Truncated, garbled or unknown: undefined (decoded, then checked on its real size).
  assert.equal(imageSize(png(10, 10).subarray(0, 20)), undefined);
  assert.equal(imageSize(jpeg(10, 10).subarray(0, 30)), undefined, 'SOF beyond the bytes read');
  assert.equal(imageSize(Uint8Array.from([0xff, 0xd8, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 0, 0])), undefined);
  assert.equal(imageSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x00, 0, 0, 0, 0, 0, 0])), undefined, 'segment length < 2');
  assert.equal(imageSize(new TextEncoder().encode('\0\0\0\x1cftypavif\0\0\0\0')), undefined);
  assert.equal(imageSize(new Uint8Array(0)), undefined);
  assert.equal(imageSize(png(0, 10)), undefined);
});

test('checkSize: the pixel cap (decompression bombs) and the longest side', () => {
  assert.equal(checkSize({ width: 4032, height: 3024 }), 'ok');
  assert.equal(checkSize({ width: 10_000, height: 10_000 }), 'ok', 'exactly 100 MP');
  assert.equal(checkSize({ width: 10_001, height: 10_000 }), 'too-big');
  assert.equal(checkSize({ width: 65_535, height: 65_535 }), 'too-big', 'a PNG bomb: 4 GP claimed by a tiny file');
  assert.equal(checkSize({ width: 40_000, height: 100 }), 'too-big', 'a side past what a canvas holds');
  assert.equal(checkSize({ width: 0, height: 10 }), 'invalid');
  assert.equal(checkSize({ width: Number.NaN, height: 10 }), 'invalid');
  assert.ok(MAX_PIXELS === 100_000_000);
});

test('fitEdge / fitCanvas: ratio kept, never enlarged, within a canvas iOS draws', () => {
  assert.deepEqual(fitEdge({ width: 3024, height: 4032 }, 2048), { width: 1536, height: 2048 });
  assert.deepEqual(fitEdge({ width: 800, height: 600 }, 2048), { width: 800, height: 600 });
  assert.deepEqual(fitCanvas({ width: 800, height: 600 }), { width: 800, height: 600 });
  const c = fitCanvas({ width: 8064, height: 6048 });
  assert.ok(c.width * c.height <= 4096 * 4096 && Math.abs(c.width / c.height - 8064 / 6048) < 0.01, JSON.stringify(c));
});

test('attempts: long edges 4096 → 1600, JPEG 0.9 then 0.8, the 0.7 floor only last; PNG first when transparency counts', () => {
  const big = attempts({ width: 8064, height: 6048 });
  const edges = big.map((a) => `${Math.max(a.width, a.height)}@${a.quality}`);
  assert.deepEqual(edges, ['4096@0.9', '4096@0.8', '3072@0.9', '3072@0.8', '2560@0.9', '2560@0.8', '2048@0.9', '2048@0.8', '1600@0.9', '1600@0.8', '1600@0.7']);
  assert.ok(big.every((a) => a.type === 'image/jpeg' && a.width * a.height <= 4096 * 4096));
  // Its own size first when smaller than 4096; never larger.
  const phone = attempts({ width: 3024, height: 4032 }).map((a) => `${a.width}x${a.height}@${a.quality}`);
  assert.equal(phone[0], '3024x4032@0.9');
  assert.equal(phone[2], '2304x3072@0.9');
  // Already under 1600: only its own size.
  assert.deepEqual(attempts({ width: 1200, height: 900 }).map((a) => a.quality), [0.9, 0.8, 0.7]);
  // Transparency: PNG at its size and at 2048 before any JPEG.
  const alpha = attempts({ width: 3000, height: 3000 }, true);
  assert.deepEqual(alpha.slice(0, 3).map((a) => `${a.type}:${a.width}`), ['image/png:3000', 'image/png:2048', 'image/jpeg:3000']);
  assert.equal(budget(10 * 1024 * 1024), Math.floor(10 * 1024 * 1024 * 0.95));
});

// A fake browser: decodes to `size`, encodes to bytes = pixels × quality × `density` (a JPEG-like curve).
interface FakeBitmap extends Decoded {
  closed: boolean;
}
function fake(size: { width: number; height: number }, o: { density?: number; header?: Uint8Array; decodeFails?: boolean; alpha?: boolean; pngDensity?: number; encodeAs?: string; encodeThrows?: boolean } = {}) {
  const tried: Attempt[] = [];
  let decoded = 0;
  let bmp: FakeBitmap | undefined;
  const env: ShrinkEnv<FakeBitmap, Encoded> = {
    head: async (n) => (o.header ?? png(size.width, size.height)).subarray(0, n),
    decode: async () => {
      decoded++;
      if (o.decodeFails) throw new DOMException('The source image could not be decoded.', 'InvalidStateError');
      bmp = { ...size, closed: false, close: () => void (bmp!.closed = true) };
      return bmp;
    },
    hasAlpha: async () => !!o.alpha,
    encode: async (_d, a) => {
      tried.push(a);
      if (o.encodeThrows) throw new RangeError('Out of memory');
      const px = a.width * a.height;
      const bytes = a.type === 'image/png' ? px * (o.pngDensity ?? 3) : px * a.quality * (o.density ?? 1);
      return { size: Math.round(bytes), type: o.encodeAs ?? a.type };
    },
  };
  return { env, tried, decodes: () => decoded, bitmap: () => bmp };
}

test('runShrink: the first attempt under 95 % of the limit wins; the original size and the result are reported', async () => {
  const f = fake({ width: 4032, height: 3024 }, { density: 1 });
  // 4032×3024×0.9 ≈ 11.0 MB, ×0.8 ≈ 9.75 MB (over 9.5), 3072×2304×0.9 ≈ 6.4 MB: fits.
  const r = await runShrink({ maxBytes: 10_000_000 }, f.env);
  assert.ok(r.ok);
  assert.deepEqual([r.width, r.height, r.quality, r.type, r.srcWidth, r.srcHeight], [3072, 2304, 0.9, 'image/jpeg', 4032, 3024]);
  assert.equal(f.tried.length, 3);
  assert.ok(r.blob.size <= budget(10_000_000));
  assert.equal(f.bitmap()!.closed, true, 'bitmap released');
});

test('runShrink: a PNG that keeps transparency when one fits, else a JPEG on white', async () => {
  const keep = await runShrink({ maxBytes: 10_000_000, pngMaxBytes: 10_000_000 }, fake({ width: 1500, height: 1500 }, { alpha: true, pngDensity: 2 }).env);
  assert.ok(keep.ok && keep.type === 'image/png');
  const flat = fake({ width: 3000, height: 3000 }, { alpha: true, pngDensity: 4 });
  const r = await runShrink({ maxBytes: 10_000_000, pngMaxBytes: 10_000_000 }, flat.env);
  assert.ok(r.ok && r.type === 'image/jpeg');
  assert.deepEqual(flat.tried.slice(0, 2).map((a) => a.type), ['image/png', 'image/png']);
  const opaque = fake({ width: 3000, height: 3000 }, { alpha: false });
  await runShrink({ maxBytes: 10_000_000, pngMaxBytes: 10_000_000 }, opaque.env);
  assert.equal(opaque.tried[0]!.type, 'image/jpeg', 'no transparency: no PNG tried');
});

test('runShrink: past the quality floor and the smallest edge, refused (no silent heavy degradation)', async () => {
  const f = fake({ width: 4032, height: 3024 }, { density: 50 });
  const r = await runShrink({ maxBytes: 1_000_000 }, f.env);
  assert.deepEqual(r, { ok: false, reason: 'no-fit' });
  const last = f.tried.at(-1)!;
  assert.deepEqual([Math.max(last.width, last.height), last.quality], [1600, 0.7]);
  assert.ok(f.tried.every((a) => a.quality >= 0.7));
});

test('runShrink: the pixel cap refuses a bomb from its header, before any decoding', async () => {
  const f = fake({ width: 65_535, height: 65_535 }, { header: png(65_535, 65_535) });
  assert.deepEqual(await runShrink({ maxBytes: 1_000_000 }, f.env), { ok: false, reason: 'too-big' });
  assert.equal(f.decodes(), 0, 'never decoded');
  assert.equal(f.tried.length, 0);
  // A header that understates it: decoded, then refused on its real size before any canvas.
  const g = fake({ width: 12_000, height: 12_000 }, { header: png(4000, 3000) });
  assert.deepEqual(await runShrink({ maxBytes: 1_000_000 }, g.env), { ok: false, reason: 'too-big' });
  assert.equal(g.tried.length, 0, 'no canvas drawn');
  assert.equal(g.bitmap()!.closed, true);
});

test('runShrink: fails closed: no size read from the header is never decoded; a SOF past 1 MB is still found', async () => {
  for (const header of [new Uint8Array(0), new TextEncoder().encode('\0\0\0\x1cftypavif\0\0\0\0'), jpeg(10, 10).subarray(0, 30), new Uint8Array(64)]) {
    const f = fake({ width: 100, height: 100 }, { header });
    assert.deepEqual(await runShrink({ type: 'image/png' }, f.env), { ok: false, reason: 'decode' });
    assert.equal(f.decodes(), 0, 'never decoded');
  }
  // An AVIF, a TIFF or an icon claiming a bomb's size: refused undecoded (an automatic conversion included).
  for (const header of [avif([65_000, 65_000]), tiff(60_000, 60_000), ico(65_535, 65_535)]) {
    const f = fake({ width: 100, height: 100 }, { header });
    assert.deepEqual(await runShrink({ type: 'image/jpeg' }, f.env), { ok: false, reason: 'too-big' });
    assert.equal(f.decodes(), 0);
  }
  // A JPEG bomb with 1.1 MB of padding before its SOF: read again further, refused undecoded.
  const reads: number[] = [];
  const bomb = fake({ width: 100, height: 100 }, { header: padded(65_000, 65_000, 17) });
  const env = { ...bomb.env, head: (n: number) => (reads.push(n), bomb.env.head(n)) };
  assert.deepEqual(await runShrink({ maxBytes: 1_000_000 }, env), { ok: false, reason: 'too-big' });
  assert.deepEqual(reads, [HEAD_BYTES, HEAD_MAX_BYTES]);
  assert.equal(bomb.decodes(), 0);
  // The same padding before a photo's own size: shrunk as usual.
  const fine = fake({ width: 4000, height: 3000 }, { header: padded(4000, 3000, 17) });
  assert.ok((await runShrink({ maxBytes: 10_000_000 }, fine.env)).ok);
});

test('runShrink: a picture the browser cannot decode, or cannot draw (out of memory), fails cleanly', async () => {
  assert.deepEqual(await runShrink({ maxBytes: 1_000_000 }, fake({ width: 10, height: 10 }, { decodeFails: true }).env), { ok: false, reason: 'decode' });
  const oom = fake({ width: 4000, height: 3000 }, { encodeThrows: true });
  assert.deepEqual(await runShrink({ maxBytes: 1_000_000 }, oom.env), { ok: false, reason: 'failed' });
  assert.equal(oom.bitmap()!.closed, true);
  const nothing: ShrinkEnv<FakeBitmap, Encoded> = { ...fake({ width: 100, height: 100 }).env, encode: async () => null };
  assert.deepEqual(await runShrink({ maxBytes: 1_000_000 }, nothing), { ok: false, reason: 'failed' });
});

test('runShrink: a file the browser cannot read at all is "unreadable", never decoded (not a picture problem)', async () => {
  const f = fake({ width: 100, height: 100 });
  let decoded = false;
  const env: ShrinkEnv<FakeBitmap, Encoded> = {
    ...f.env,
    head: async () => {
      throw new DOMException('The requested file could not be read.', 'NotReadableError');
    },
    decode: async () => ((decoded = true), f.env.decode()),
  };
  assert.deepEqual(await runShrink({ maxBytes: 1_000_000 }, env), { ok: false, reason: 'unreadable' });
  assert.equal(decoded, false);
});

test('runShrink: only the type asked counts (a browser that falls back to PNG is not taken for a JPEG)', async () => {
  const r = await runShrink({ maxBytes: 10_000_000 }, fake({ width: 1000, height: 1000 }, { encodeAs: 'image/png' }).env);
  assert.deepEqual(r, { ok: false, reason: 'no-fit' });
});

test('runShrink: a plain conversion (no limit) is one encoding, within a canvas', async () => {
  const f = fake({ width: 8064, height: 6048 });
  const r = await runShrink({ type: 'image/png' }, f.env);
  assert.ok(r.ok && r.type === 'image/png');
  assert.equal(f.tried.length, 1);
  assert.ok(r.width * r.height <= 4096 * 4096);
});

test('runShrink: progress over the attempts', async () => {
  const seen: number[] = [];
  await runShrink({ maxBytes: 1_000 }, fake({ width: 2000, height: 1000 }, { density: 1 }).env, (done, of) => seen.push(done / of));
  assert.equal(seen[0], 0);
  assert.ok(seen.every((v, i) => i === 0 || v > seen[i - 1]!));
});

test('slots: shrinks run one at a time, in order; one cancelled while waiting leaves the line', async () => {
  assert.equal(MAX_RUNNING, 1, 'one large photo decoded at a time');
  const q = slots(1);
  const started: string[] = [];
  const take = (name: string) => {
    const s = q.take();
    void s.ready.then(() => started.push(name));
    return s;
  };
  // Ten photos attached at once (MAX_TRAY): one runs, nine wait.
  const all = Array.from({ length: 10 }, (_, i) => take(`p${i}`));
  await Promise.resolve();
  assert.deepEqual(started, ['p0']);
  assert.deepEqual([q.running, q.waiting], [1, 9]);
  all[2]!.release(); // removed from the tray while waiting
  all[0]!.release();
  all[0]!.release(); // twice: no second turn freed
  await Promise.resolve();
  assert.deepEqual(started, ['p0', 'p1']);
  assert.deepEqual([q.running, q.waiting], [1, 7]);
  for (const s of all) s.release();
  await new Promise((ok) => setTimeout(ok, 0));
  assert.deepEqual(started, ['p0', 'p1', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9']);
  assert.deepEqual([q.running, q.waiting], [0, 0]);
  const two = slots(2);
  const a = two.take();
  two.take();
  two.take();
  assert.deepEqual([two.running, two.waiting], [2, 1]);
  a.release();
  assert.deepEqual([two.running, two.waiting], [2, 0]);
});

test('oversizedAction: ask first while never chosen; offer on the chip; or reduce at once', () => {
  assert.deepEqual(oversizedAction(undefined), { auto: false, confirm: true });
  assert.deepEqual(oversizedAction('ask'), { auto: false, confirm: false });
  assert.deepEqual(oversizedAction('auto'), { auto: true, confirm: false });
});
