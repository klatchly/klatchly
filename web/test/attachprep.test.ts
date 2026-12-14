import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachmentPlanFor, imageConversion, oversizedImage, type AttachmentCaps } from '../server/attachplan.js';
import { nameFor, prepareFile, sniffImage, typeFor, UnreadableFile, untyped, type Redraw } from '../client/src/attachprep.js';

// What the composer does with a file before planning and uploading it (client/src/attachprep.ts), and the plan's
// conversion rule (server/attachplan.ts imageConversion), on made-up capabilities.

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const GIF = new TextEncoder().encode('GIF89a\x01\x00\x01\x00\x00\x00');
const WEBP = new TextEncoder().encode('RIFF\x10\x00\x00\x00WEBPVP8 ');
const BMP = new TextEncoder().encode('BM\x46\x00\x00\x00\x00\x00\x00\x00\x36\x00');

// A network that shows PNG, JPEG and WebP as photos and takes nothing else (as some networks do).
const photosOnly: AttachmentCaps = { attachments: { 'm.image': { mimeTypes: { 'image/png': 1, 'image/jpeg': 1, 'image/webp': 1 }, caption: 1, maxSize: 1000 } } };
// A network that takes any picture and any file.
const open: AttachmentCaps = { attachments: { 'm.image': { mimeTypes: { 'image/*': 1 } }, 'm.file': { mimeTypes: { '*/*': 1 } } } };
// Only JPEG photos, other files as files.
const jpegOrFile: AttachmentCaps = { attachments: { 'm.image': { mimeTypes: { 'image/jpeg': 1 } }, 'm.file': { mimeTypes: { '*/*': 1 } } } };
const noFiles: AttachmentCaps = { attachments: {} };

test('sniffImage: picture types from their first bytes; anything else unknown', () => {
  assert.equal(sniffImage(PNG), 'image/png');
  assert.equal(sniffImage(JPEG), 'image/jpeg');
  assert.equal(sniffImage(GIF), 'image/gif');
  assert.equal(sniffImage(WEBP), 'image/webp');
  assert.equal(sniffImage(BMP), 'image/bmp');
  assert.equal(sniffImage(new TextEncoder().encode('\x00\x00\x00\x1cftypavif\x00\x00')), 'image/avif');
  assert.equal(sniffImage(new TextEncoder().encode('%PDF-1.4\n')), undefined);
  assert.equal(sniffImage(new Uint8Array(0)), undefined);
  assert.equal(sniffImage(new TextEncoder().encode('II*\x00\x08\x00\x00\x00')), 'image/tiff');
  assert.equal(sniffImage(new TextEncoder().encode('MM\x00*\x00\x00\x00\x08')), 'image/tiff');
  assert.equal(sniffImage(new TextEncoder().encode('\x00\x00\x00\x18ftypheic\x00\x00')), 'image/heic');
  assert.equal(sniffImage(new TextEncoder().encode('\x00\x00\x00\x18ftypmif1\x00\x00')), 'image/heif');
  assert.equal(sniffImage(new TextEncoder().encode('\x00\x00\x00\x18ftypisom\x00\x00')), undefined);
  assert.equal(sniffImage(PNG.subarray(0, 4)), undefined);
});

test('nameFor: a pasted picture gets one; a converted one its new extension; others keep theirs', () => {
  assert.equal(nameFor('', 'image/png', false), 'image.png');
  assert.equal(nameFor('  ', 'image/jpeg', false), 'image.jpg');
  assert.equal(nameFor('', '', false), 'file');
  assert.equal(nameFor('Screenshot 2026-11-02.png', 'image/png', false), 'Screenshot 2026-11-02.png');
  assert.equal(nameFor('scan.bmp', 'image/png', true), 'scan.png');
  assert.equal(nameFor('noext', 'image/png', true), 'noext.png');
  assert.equal(nameFor('a.b.avif', 'image/jpeg', true), 'a.b.jpg');
  assert.equal(untyped(''), true);
  assert.equal(untyped('application/octet-stream'), true);
  assert.equal(untyped('image/png'), false);
});

test('a PNG screenshot is a photo where PNG photos are taken: no conversion, captioned', () => {
  assert.deepEqual(attachmentPlanFor(photosOnly, 'image/png', 500), { ok: true, caption: true, asFile: false });
  assert.equal(imageConversion(photosOnly, 'image/png', 500), undefined);
  assert.equal(imageConversion(open, 'image/png', 500), undefined);
  assert.equal(imageConversion(undefined, 'image/bmp', 500), undefined, 'no capabilities known: anything goes');
});

test('imageConversion: refused or file-only pictures become PNG (else JPEG) where that is a photo', () => {
  assert.deepEqual(imageConversion(photosOnly, 'image/bmp', 500), { type: 'image/png' });
  assert.deepEqual(imageConversion(photosOnly, 'image/avif', 500), { type: 'image/png' });
  assert.deepEqual(imageConversion(jpegOrFile, 'image/png', 500), { type: 'image/jpeg' }, 'a PNG would only go as a file');
  assert.equal(imageConversion(jpegOrFile, 'image/jpeg', 500), undefined);
  // Too large: not converted here (shrinking loses quality: offered by the composer, oversizedImage).
  assert.equal(imageConversion(photosOnly, 'image/png', 5000), undefined);
  assert.equal(imageConversion(photosOnly, 'image/jpeg', 5000), undefined);
  // Not for: GIF (an animation would become a still), other files, SVG, HEIC (browsers cannot decode it), or a
  // network that takes no files.
  assert.equal(imageConversion(photosOnly, 'image/gif', 500), undefined);
  assert.equal(attachmentPlanFor(photosOnly, 'image/gif', 500).ok, false, 'refused as such: "type not supported"');
  assert.equal(imageConversion(photosOnly, 'application/pdf', 500), undefined);
  assert.equal(imageConversion(photosOnly, 'image/svg+xml', 500), undefined);
  assert.equal(imageConversion(photosOnly, 'image/heic', 500), undefined);
  assert.equal(imageConversion(noFiles, 'image/bmp', 500), undefined);
});

// A canvas that answers `bytes` per type (redraw.ts in the browser), and records what it was asked.
const asked: { type: string }[] = [];
const canvasOf =
  (bytes: Partial<Record<string, Uint8Array>>): Redraw =>
  async (_file, type) => {
    asked.push({ type });
    return new Blob([bytes[type] ?? (type === 'image/png' ? PNG : JPEG)], { type });
  };
const redrawTo = canvasOf({});
const cannot: Redraw = async () => null;

test('prepareFile: an untyped pasted PNG gets its type and a name; a typed one is the same file', async () => {
  const pasted = new File([PNG], '', { type: '' });
  const ready = await prepareFile(pasted, photosOnly, cannot);
  assert.deepEqual([ready.name, ready.type, ready.size], ['image.png', 'image/png', PNG.length]);
  const generic = await prepareFile(new File([PNG], 'blob', { type: 'application/octet-stream' }), photosOnly, cannot);
  assert.equal(generic.type, 'image/png');
  const snip = new File([PNG], 'image.png', { type: 'image/png' });
  assert.equal(await prepareFile(snip, photosOnly, cannot), snip);
  const pdf = new File(['%PDF-1.4'], 'a.pdf', { type: 'application/pdf' });
  assert.equal(await prepareFile(pdf, photosOnly, cannot), pdf);
});

test('prepareFile: a refused picture re-encoded when the browser can; left as it is when not', async () => {
  const bmp = new File([BMP], 'scan.bmp', { type: 'image/bmp' });
  const png = await prepareFile(bmp, photosOnly, redrawTo);
  assert.deepEqual([png.name, png.type], ['scan.png', 'image/png']);
  assert.equal(attachmentPlanFor(photosOnly, png.type, png.size).ok, true);
  const jpg = await prepareFile(new File([PNG], 'shot.png', { type: 'image/png' }), jpegOrFile, redrawTo);
  assert.deepEqual([jpg.name, jpg.type], ['shot.jpg', 'image/jpeg']);
  assert.equal(await prepareFile(bmp, photosOnly, cannot), bmp, 'not decodable: the plan refuses it as before');
  assert.equal(await prepareFile(bmp, photosOnly, async () => Promise.reject(new Error('x'))), bmp);
  // An untyped BMP: sniffed, then converted.
  const untypedBmp = await prepareFile(new File([BMP], '', { type: '' }), photosOnly, redrawTo);
  assert.deepEqual([untypedBmp.name, untypedBmp.type], ['image.png', 'image/png']);
  // A GIF stays a GIF (refused by the plan, not flattened).
  const gif = new File([GIF], 'anim.gif', { type: 'image/gif' });
  assert.equal(await prepareFile(gif, photosOnly, redrawTo), gif);
});

test('prepareFile: a picture only too large for the network is left as it is (the composer offers to shrink it)', async () => {
  const big = new File([PNG, new Uint8Array(4000)], 'Screenshot.png', { type: 'image/png' });
  asked.length = 0;
  assert.equal(await prepareFile(big, photosOnly, redrawTo), big);
  assert.deepEqual(asked, [], 'nothing redrawn');
  assert.equal(attachmentPlanFor(photosOnly, big.type, big.size).maxSize, 1000);
  // A BMP whose PNG is too large: converted (lossless), then offered like any oversized picture.
  const bmp = new File([BMP], 'scan.bmp', { type: 'image/bmp' });
  const png = await prepareFile(bmp, photosOnly, canvasOf({ 'image/png': new Uint8Array(2000) }));
  assert.deepEqual([png.name, png.type, png.size], ['scan.png', 'image/png', 2000]);
  assert.deepEqual(oversizedImage(photosOnly, png.type, png.size), { shrink: { maxBytes: 1000, pngMaxBytes: 1000 } });
});

test('nameFor: a converted name has no control characters or path separators', () => {
  assert.equal(nameFor('a/b\\c\u0000d.png', 'image/jpeg', true), 'a_b_c_d.jpg');
  assert.equal(nameFor(`${'x'.repeat(300)}.png`, 'image/jpeg', true).length, 204);
});

test('oversizedImage: what can be done with a picture too large for the network', () => {
  // Fits, or not a picture: nothing.
  assert.equal(oversizedImage(photosOnly, 'image/jpeg', 500), undefined);
  assert.equal(oversizedImage(photosOnly, 'application/pdf', 5000), undefined);
  assert.equal(oversizedImage(undefined, 'image/jpeg', 5e9), undefined, 'no capabilities known: no limit');
  // A JPEG or a photo without transparency: a JPEG within the JPEG limit.
  assert.deepEqual(oversizedImage(photosOnly, 'image/jpeg', 5000), { shrink: { maxBytes: 1000 } });
  // PNG / WebP may have transparency: a PNG within the limit is tried first where PNG pictures are taken.
  assert.deepEqual(oversizedImage(photosOnly, 'image/png', 5000), { shrink: { maxBytes: 1000, pngMaxBytes: 1000 } });
  assert.deepEqual(oversizedImage(photosOnly, 'image/webp', 5000), { shrink: { maxBytes: 1000, pngMaxBytes: 1000 } });
  const jpegOnly: AttachmentCaps = { attachments: { 'm.image': { mimeTypes: { 'image/jpeg': 1, 'image/png': 1 }, maxSize: 1000 } } };
  const noPng: AttachmentCaps = { attachments: { 'm.image': { mimeTypes: { 'image/jpeg': 1, 'image/webp': 1 }, maxSize: 3000 } } };
  assert.deepEqual(oversizedImage(jpegOnly, 'image/png', 5000), { shrink: { maxBytes: 1000, pngMaxBytes: 1000 } });
  assert.deepEqual(oversizedImage(noPng, 'image/webp', 5000), { shrink: { maxBytes: 3000 } }, 'no PNG pictures: JPEG on white');
  // An animated GIF: never (it would become a still), said as such.
  assert.deepEqual(oversizedImage(photosOnly, 'image/gif', 5000), undefined, 'a GIF the network refuses anyway: "type not supported"');
  const gifs: AttachmentCaps = { attachments: { 'm.image': { mimeTypes: { 'image/*': 1 }, maxSize: 1000 } } };
  assert.deepEqual(oversizedImage(gifs, 'image/gif', 5000), { gif: true });
  // Videos, files, SVG, HEIC: never.
  const any: AttachmentCaps = { attachments: { 'm.image': { mimeTypes: { 'image/*': 1 }, maxSize: 1000 }, 'm.video': { mimeTypes: { 'video/*': 1 }, maxSize: 1000 }, 'm.file': { mimeTypes: { '*/*': 1 }, maxSize: 1000 } } };
  assert.equal(oversizedImage(any, 'video/mp4', 5000), undefined);
  assert.equal(oversizedImage(any, 'application/zip', 5000), undefined);
  assert.equal(oversizedImage(any, 'image/svg+xml', 5000), undefined);
  assert.equal(oversizedImage(any, 'image/heic', 5000), undefined);
  // A network that takes no JPEG pictures: nothing to make.
  const pngOnly: AttachmentCaps = { attachments: { 'm.image': { mimeTypes: { 'image/png': 1 }, maxSize: 1000 } } };
  assert.equal(oversizedImage(pngOnly, 'image/png', 5000), undefined);
});

test('typeFor: the bytes win over a missing or contradicted picture type, never over another kind of file', () => {
  const TIFF = new TextEncoder().encode('II*\x00\x08\x00\x00\x00');
  const HEIC = new TextEncoder().encode('\x00\x00\x00\x18ftypheic\x00\x00');
  assert.equal(typeFor('', PNG), 'image/png');
  assert.equal(typeFor('application/octet-stream', TIFF), 'image/tiff');
  assert.equal(typeFor('image/jpeg', HEIC), 'image/heic'); // a HEIC named .jpg
  assert.equal(typeFor('image/png', TIFF), 'image/tiff');
  assert.equal(typeFor('IMAGE/JPEG', JPEG), 'image/jpeg');
  assert.equal(typeFor('image/x-icon', new Uint8Array([0, 0, 1, 0])), 'image/x-icon'); // not sniffed: kept
  assert.equal(typeFor('application/pdf', PNG), 'application/pdf'); // not a picture type: kept
});

test('prepareFile: a file the browser cannot read throws UnreadableFile with its type (nothing uploaded)', async () => {
  const cannot: Redraw = async () => null;
  const locked = new File([JPEG], 'IMG_0420.jpeg', { type: 'image/jpeg' });
  // As Chromium gives a clipboard file it may not open (a photo of the Photos library): every read fails.
  Object.defineProperty(locked, 'slice', {
    value: () => ({ arrayBuffer: () => Promise.reject(new DOMException('The requested file could not be read.', 'NotReadableError')) }),
  });
  await assert.rejects(prepareFile(locked, photosOnly, cannot), (e) => e instanceof UnreadableFile && e.type === 'image/jpeg');
});

test('prepareFile: a TIFF the browser cannot redraw stays a TIFF (the composer says why)', async () => {
  const TIFF = new TextEncoder().encode('II*\x00\x08\x00\x00\x00');
  const cannot: Redraw = async () => null;
  const pasted = new File([TIFF], '', { type: 'image/tiff' });
  const out = await prepareFile(pasted, photosOnly, cannot);
  assert.equal(out.type, 'image/tiff');
  assert.equal(out.name, 'image.tiff');
  assert.deepEqual(attachmentPlanFor(photosOnly, out.type, out.size), { ok: false, caption: false });
});
