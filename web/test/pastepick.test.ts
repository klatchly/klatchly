import { test } from 'node:test';
import assert from 'node:assert/strict';
import { choosePasted, formatName, MAYBE_UNDECODABLE, pasteStates, resolvePaste, type PasteEnv } from '../client/src/pastepick.js';
import { messages } from '../server/i18n.js';

// What a paste attaches (client/src/pastepick.ts): of the files the clipboard offers, the ones this browser reads
// and decodes; the clipboard asked again for its PNG when the only one is not; and the chips' messages for a
// picture that cannot be read here, which name its type.

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const file = (name: string, type: string) => new File([PNG], name, { type });
const LOCKED = Symbol('locked');
const locked = (name: string, type: string) => Object.assign(file(name, type), { [LOCKED]: true });

/** A fake browser: decodes `decoded` types (Chromium: no TIFF, no HEIC), reads every file but the locked ones. */
function env(o: { decoded?: string[]; clipboard?: File | 'denied' | null | 'throws' } = {}) {
  const calls = { clipboard: 0 };
  const e: PasteEnv = {
    decodes: async (t) => (o.decoded ?? []).includes(t),
    readable: async (f) => !(LOCKED in f),
    clipboardPng: async () => {
      calls.clipboard++;
      if (o.clipboard === 'throws') throw new Error('no clipboard');
      return o.clipboard ?? null;
    },
  };
  return { env: e, calls };
}

test('MAYBE_UNDECODABLE and formatName: TIFF and HEIC only, named for a message', () => {
  for (const t of ['image/tiff', 'image/heic', 'image/heif', 'image/heic-sequence']) assert.ok(MAYBE_UNDECODABLE.test(t), t);
  for (const t of ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'image/bmp', 'image/tiff-fx']) assert.ok(!MAYBE_UNDECODABLE.test(t), t);
  assert.equal(formatName('image/tiff'), 'TIFF');
  assert.equal(formatName('image/heic'), 'HEIC');
  assert.equal(formatName('image/HEIF'), 'HEIC');
  assert.equal(formatName('image/webp'), 'WEBP');
});

test('pasteStates: unreadable first, then undecodable by type; anything else fine', async () => {
  const { env: e } = env({ decoded: [] });
  const states = await pasteStates([file('a.png', 'image/png'), file('a.tiff', 'image/tiff'), locked('b.jpeg', 'image/jpeg'), locked('c.tiff', 'image/tiff'), file('n.pdf', 'application/pdf')], e);
  assert.deepEqual(states, ['ok', 'undecodable', 'unreadable', 'unreadable', 'ok']);
  // Safari: TIFF and HEIC decoded.
  const safari = env({ decoded: ['image/tiff', 'image/heic'] }).env;
  assert.deepEqual(await pasteStates([file('a.tiff', 'image/tiff'), file('b.heic', 'image/heic')], safari), ['ok', 'ok']);
});

test('choosePasted: the decodable representation of one picture is preferred; a lone bad one asks the clipboard', () => {
  const tiff = { type: 'image/tiff' };
  const png = { type: 'image/png' };
  const jpeg = { type: 'image/jpeg' };
  const pdf = { type: 'application/pdf' };
  // All fine: all kept, in order.
  assert.deepEqual(choosePasted([png, jpeg], ['ok', 'ok']), [0, 1]);
  // A PNG beside a TIFF this browser cannot decode (either order): the PNG.
  assert.deepEqual(choosePasted([tiff, png], ['undecodable', 'ok']), [1]);
  assert.deepEqual(choosePasted([png, tiff], ['ok', 'undecodable']), [0]);
  // The PNG drawn from a linked photo the browser may not open: the PNG.
  assert.deepEqual(choosePasted([jpeg, png], ['unreadable', 'ok']), [1]);
  // The only file offered is a TIFF (or unreadable): the clipboard's PNG is asked for.
  assert.deepEqual(choosePasted([tiff], ['undecodable']), 'clipboard');
  assert.deepEqual(choosePasted([jpeg], ['unreadable']), 'clipboard');
  // Several files (copied in Finder): nothing silently dropped.
  assert.deepEqual(choosePasted([tiff, tiff, png], ['undecodable', 'undecodable', 'ok']), [0, 1, 2]);
  assert.deepEqual(choosePasted([tiff, pdf], ['undecodable', 'ok']), [0, 1]);
  assert.deepEqual(choosePasted([tiff, tiff], ['undecodable', 'undecodable']), [0, 1]);
});

test('resolvePaste: PNG preferred, no clipboard asked; TIFF only: the clipboard PNG; refused or empty: noted', async () => {
  const png = file('image.png', 'image/png');
  const tiff = file('image.tiff', 'image/tiff');
  let r = env();
  let out = await resolvePaste([tiff, png], r.env);
  assert.deepEqual(out.files, [png]);
  assert.equal(r.calls.clipboard, 0);
  assert.equal(out.notes.size, 0);

  const fromClipboard = file('image.png', 'image/png');
  r = env({ clipboard: fromClipboard });
  out = await resolvePaste([tiff], r.env);
  assert.deepEqual(out.files, [fromClipboard]);
  assert.equal(r.calls.clipboard, 1);

  // An unreadable file (Photos library link): the clipboard PNG too.
  r = env({ clipboard: fromClipboard });
  out = await resolvePaste([locked('IMG_0420.jpeg', 'image/jpeg')], r.env);
  assert.deepEqual(out.files, [fromClipboard]);

  // Refused: the TIFF kept, noted 'denied' (its chip asks to allow the clipboard).
  r = env({ clipboard: 'denied' });
  out = await resolvePaste([tiff], r.env);
  assert.deepEqual(out.files, [tiff]);
  assert.equal(out.notes.get(tiff), 'denied');

  // No picture on the clipboard, or the API failing, or its PNG not readable either: kept, noted 'none'.
  for (const clipboard of [null, 'throws', locked('image.png', 'image/png')] as const) {
    r = env({ clipboard });
    out = await resolvePaste([tiff], r.env);
    assert.deepEqual(out.files, [tiff]);
    assert.equal(out.notes.get(tiff), 'none');
  }

  // Safari decodes TIFF: kept as it is, the clipboard never asked.
  r = env({ decoded: ['image/tiff'], clipboard: fromClipboard });
  out = await resolvePaste([tiff], r.env);
  assert.deepEqual(out.files, [tiff]);
  assert.equal(r.calls.clipboard, 0);

  // Nothing offered: nothing asked.
  r = env();
  assert.deepEqual((await resolvePaste([], r.env)).files, []);
  assert.equal(r.calls.clipboard, 0);
});

test('the chips name the type of a picture that cannot be read here, and say what to do (en, fr)', () => {
  const en = messages('en').composer;
  const fr = messages('fr').composer;
  assert.equal(en.shrinkDecode('image/png'), 'This picture cannot be read on this device (image/png)');
  assert.equal(en.shrinkDecode(''), 'This picture cannot be read on this device (unknown type)');
  assert.match(fr.shrinkDecode('image/jpeg'), /\(image\/jpeg\)$/);
  const tiff = en.undecodable('TIFF', 'image/tiff', false);
  assert.match(tiff, /^TIFF pictures can’t be read by this browser \(image\/tiff\)\. In Photos: File › Export \(JPEG\)$/);
  assert.doesNotMatch(tiff, /clipboard/);
  assert.match(en.undecodable('HEIC', 'image/heic', true), /\(image\/heic\).*paste again and allow clipboard access$/);
  assert.match(fr.undecodable('TIFF', 'image/tiff', true), /^Les images TIFF .*\(image\/tiff\).*Fichier › Exporter.*presse-papiers$/);
  assert.match(en.unreadable('image/jpeg', false), /could not open the file \(image\/jpeg\)\. In Photos: File › Export, then attach the export$/);
  assert.match(fr.unreadable('', true), /\(type inconnu\).*presse-papiers$/);
});
