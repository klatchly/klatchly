// A photo pasted from macOS's Photos app (0.36.1). The clipboard may offer it as a TIFF (beside a PNG, or alone),
// which Chromium cannot decode, or as a file it cannot read: of the files a paste offers, the one this browser
// reads is attached; when the only one is not, the clipboard is asked again (async Clipboard API, here a fake
// navigator.clipboard.read) for its picture as a PNG, which is then reduced as usual; when the clipboard is refused,
// the chip says what the picture is (TIFF, its type) and what to do, with a picture icon and no broken thumbnail. A
// TIFF picked or a HEIC dropped says the same, without the clipboard (there is none). The TEST chat is served with
// photos only (PNG, JPEG, WebP, GIF) up to 600 kB, as shrink.e2e.js. Writes: one message in the test chat.
// sh web/test/e2e/run-offline.sh pastephotos.e2e.js
const { BASE, TEST_CHAT, check, open, enroll, logout, shot, done } = require('./lib');

const LIMIT = 600 * 1024;
const enc = encodeURIComponent;
const chatURL = `${BASE}/chat/${enc(TEST_CHAT)}`;
const CAPS = { attachments: { 'm.image': { mimeTypes: { 'image/jpeg': 1, 'image/png': 1, 'image/webp': 1, 'image/gif': 1 }, caption: 1, maxSize: LIMIT } } };

async function withLimit(target) {
  await target.route(/\/api\/chats(?:[/?]|$)/, async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    let body;
    try {
      body = await res.json();
    } catch {
      return r.fulfill({ response: res });
    }
    const fix = (c) => {
      if (c && c.id === TEST_CHAT) c.capabilities = { reply: 1, edit: 1, delete: 1, reaction: 1, ...(c.capabilities ?? {}), ...CAPS };
    };
    fix(body);
    (body.items ?? []).forEach(fix);
    return r.fulfill({ response: res, json: body });
  });
}

/** A 4 × 3 grey TIFF (baseline, uncompressed): a real TIFF header, which Chromium does not decode. */
function tiffBytes(w = 4, h = 3) {
  const entries = [
    [256, 3, w],
    [257, 3, h],
    [258, 3, 8],
    [259, 3, 1],
    [262, 3, 1],
    [273, 4, 0],
    [277, 3, 1],
    [278, 3, h],
    [279, 4, w * h],
  ];
  const pixels = 8 + 2 + entries.length * 12 + 4;
  const b = Buffer.alloc(pixels + w * h, 0x80);
  b.write('II*\0', 0, 'latin1');
  b.writeUInt32LE(8, 4);
  b.writeUInt16LE(entries.length, 8);
  entries.forEach(([tag, type, value], k) => {
    const e = 10 + k * 12;
    b.writeUInt16LE(tag, e);
    b.writeUInt16LE(type, e + 2);
    b.writeUInt32LE(1, e + 4);
    b.writeUInt32LE(0, e + 8);
    if (type === 3) b.writeUInt16LE(value, e + 8);
    else b.writeUInt32LE(tag === 273 ? pixels : value, e + 8);
  });
  return b;
}
/** The start of a HEIC (ftyp heic): typed as such, never decoded by Chromium. */
const heicBytes = () => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic\0\0\0\0mif1heic', 'latin1'), Buffer.alloc(64)]);

/** A PNG drawn in the page: a photo-like gradient with grain, over the limit at 4500 × 3000. */
const picture = (page, w, h) =>
  page.evaluateHandle(
    async ([w, h]) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const g = c.getContext('2d');
      const img = g.createImageData(w, h);
      const d = img.data;
      let x = 2463534242;
      for (let y = 0; y < h; y++) {
        for (let i = 0; i < w; i++) {
          x ^= x << 13;
          x ^= x >>> 17;
          x ^= x << 5;
          const n = ((x >>> 0) % 21) - 10;
          const p = (y * w + i) * 4;
          d[p] = Math.max(0, Math.min(255, (i * 255) / w + n));
          d[p + 1] = Math.max(0, Math.min(255, (y * 255) / h + n));
          d[p + 2] = 128 + n;
          d[p + 3] = 255;
        }
      }
      g.putImageData(img, 0, 0);
      return new Promise((ok) => c.toBlob(ok, 'image/png'));
    },
    [w, h],
  );

/** Pastes files into the composer: [{ bytes (array) | blob, name, type }], in that order in the clipboard. */
const paste = (page, files, blobs = []) =>
  page.evaluate(
    ([files, blobs]) => {
      const dt = new DataTransfer();
      files.forEach((f, i) => dt.items.add(new File([f.bytes ? new Uint8Array(f.bytes) : blobs[i]], f.name, { type: f.type })));
      document.querySelector('[data-testid=composer-input]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    [files, blobs],
  );
/** The fake async Clipboard API: `mode` 'png' (window.__clipPng), 'denied', or 'empty'; counts its reads. */
const fakeClipboard = (page, mode, png) =>
  page.evaluate(
    ([mode, png]) => {
      window.__clipReads = 0;
      window.__clipPng = png;
      Object.defineProperty(navigator.clipboard, 'read', {
        configurable: true,
        value: async () => {
          window.__clipReads++;
          if (mode === 'denied') throw new DOMException('Read permission denied.', 'NotAllowedError');
          if (mode === 'empty') return [new ClipboardItem({ 'text/plain': new Blob(['hello'], { type: 'text/plain' }) })];
          return [new ClipboardItem({ 'image/png': window.__clipPng })];
        },
      });
    },
    [mode, png],
  );
const clipReads = (page) => page.evaluate(() => window.__clipReads ?? 0);
const chips = (page) =>
  page.$$eval('[data-testid=tray-item]', (els) =>
    els.map((el) => ({
      status: el.dataset.status,
      shrink: el.dataset.shrink ?? '',
      title: el.getAttribute('title'),
      text: el.querySelector('[data-testid=tray-note]')?.textContent ?? '',
      thumb: !!el.querySelector('img.tray-thumb'),
      icon: el.querySelector('[data-testid=tray-icon]')?.textContent ?? '',
    })),
  );
async function until(page, ok, ms = 30000) {
  let c = [];
  for (const t0 = Date.now(); Date.now() - t0 < ms; await page.waitForTimeout(200)) {
    c = await chips(page);
    if (c.length && ok(c)) return c;
  }
  return c;
}
const clearTray = async (page) => {
  for (const b of await page.$$('[data-testid=tray-remove]')) await b.click();
};

(async () => {
  if (!/^http:\/\/localhost:\d+$/.test(BASE)) throw new Error('offline instance only');
  const s = await open();
  const { page } = s;
  const uploads = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/upload') uploads.push(r.postDataBuffer()?.length ?? 0);
  });
  await withLimit(page);
  await enroll(page);
  await page.goto(chatURL);
  await page.waitForSelector('[data-testid=composer-input]');
  const TIFF = [...tiffBytes()];

  // 1. The clipboard offers a TIFF and a PNG of the same picture: the PNG only, sent, the clipboard not asked.
  const small = await picture(page, 320, 200);
  await fakeClipboard(page, 'denied');
  await paste(page, [{ bytes: TIFF, name: 'image.tiff', type: 'image/tiff' }, { name: 'image.png', type: 'image/png' }], [null, small]);
  let c = await until(page, (c) => c.every((x) => x.status !== 'uploading'));
  check(c.length === 1 && c[0].status === 'done' && c[0].title === 'image.png' && c[0].thumb, `TIFF + PNG: the PNG alone attached and uploaded (${JSON.stringify(c)})`);
  check((await clipReads(page)) === 0, 'TIFF + PNG: the clipboard was not asked');
  // The other order too.
  await clearTray(page);
  await paste(page, [{ name: 'image.png', type: 'image/png' }, { bytes: TIFF, name: 'image.tiff', type: 'image/tiff' }], [small, null]);
  c = await until(page, (c) => c.every((x) => x.status !== 'uploading'));
  check(c.length === 1 && c[0].status === 'done' && c[0].title === 'image.png', `PNG + TIFF: the PNG alone (${JSON.stringify(c)})`);
  await clearTray(page);

  // 2. A TIFF alone: the clipboard asked for its PNG (here a 4500 × 3000 photo over the limit), reduced, sent.
  const big = await picture(page, 4500, 3000);
  await fakeClipboard(page, 'png', big);
  const before = uploads.length;
  await paste(page, [{ bytes: TIFF, name: 'image.tiff', type: 'image/tiff' }]);
  c = await until(page, (c) => c[0].shrink === 'offer');
  check((await clipReads(page)) === 1, 'TIFF alone: the clipboard asked once for its PNG');
  check(c.length === 1 && c[0].title !== 'image.tiff' && /Too large for this network \(max 600 kB\)/.test(c[0].text) && c[0].thumb, `TIFF alone: the clipboard's PNG attached, thumbnail shown, offered to reduce (${JSON.stringify(c)})`);
  await page.click('[data-testid=tray-shrink]');
  await page.waitForSelector('[data-testid=shrink-dialog]', { state: 'visible', timeout: 5000 });
  await page.click('[data-testid=shrink-once]');
  c = await until(page, (c) => c[0].status === 'done' || c[0].shrink === 'failed', 60000);
  check(c[0]?.shrink === 'done' && c[0].status === 'done' && /4500×3000 →/.test(c[0].text), `TIFF alone: the clipboard's PNG reduced and uploaded (${JSON.stringify(c)})`);
  check(uploads.length === before + 1 && uploads.at(-1) <= LIMIT + 4096, `TIFF alone: only the reduced photo uploaded (${uploads.slice(before).join(', ')} bytes)`);
  const caption = `photos paste ${Date.now().toString(36)}`;
  await page.fill('[data-testid=composer-input]', caption);
  await page.click('[data-testid=send]');
  let sent = null;
  for (let i = 0; i < 60 && !sent; i++, await page.waitForTimeout(250)) {
    sent = await page.evaluate(
      async ([id, text]) => (await (await fetch(`/api/chats/${encodeURIComponent(id)}/messages`)).json()).items.find((m) => m.text === text && (m.attachments ?? []).length),
      [TEST_CHAT, caption],
    );
  }
  check(!!sent, 'TIFF alone: sent with its caption');

  // 3. A TIFF alone, the clipboard refused: the chip names the type and says what to do; a picture icon, no thumbnail.
  await fakeClipboard(page, 'denied');
  await paste(page, [{ bytes: TIFF, name: 'image.tiff', type: 'image/tiff' }]);
  c = await until(page, (c) => c[0].status === 'error');
  check(
    c.length === 1 && /TIFF pictures can’t be read by this browser \(image\/tiff\)/.test(c[0].text) && /File › Export/.test(c[0].text) && /allow clipboard access/.test(c[0].text),
    `refused clipboard: the chip says TIFF, its type, export, allow the clipboard (${JSON.stringify(c)})`,
  );
  check(!c[0].thumb && c[0].icon === '🖼️' && !(await page.$('[data-testid=tray-shrink]')), `refused clipboard: a picture icon, no thumbnail, no "Reduce" (${JSON.stringify(c)})`);
  await shot(page, 'pastephotos-tiff-denied');
  await clearTray(page);
  // No picture on the clipboard: the same, without asking to allow it.
  await fakeClipboard(page, 'empty');
  await paste(page, [{ bytes: TIFF, name: 'image.tiff', type: 'image/tiff' }]);
  c = await until(page, (c) => c[0].status === 'error');
  check(c.length === 1 && /\(image\/tiff\)/.test(c[0].text) && !/clipboard/.test(c[0].text), `empty clipboard: TIFF named, no clipboard advice (${JSON.stringify(c)})`);
  await clearTray(page);

  // 4. Picked or dropped: no clipboard; the same message without it. A HEIC named .jpg is read as what it is.
  const readsBefore = await clipReads(page);
  await page.setInputFiles('[data-testid=file-input]', { name: 'wedding.tiff', mimeType: 'image/tiff', buffer: tiffBytes() });
  c = await until(page, (c) => c[0].status === 'error');
  check(c.length === 1 && /^wedding\.tiffTIFF pictures can’t be read by this browser \(image\/tiff\)/.test(c[0].text) && !/clipboard/.test(c[0].text) && c[0].icon === '🖼️', `picked TIFF: said so (${JSON.stringify(c)})`);
  await clearTray(page);
  await page.evaluate((bytes) => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(bytes)], 'IMG_0420.jpg', { type: 'image/jpeg' }));
    const el = document.querySelector('[data-testid=conversation]');
    for (const type of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, [...heicBytes()]);
  c = await until(page, (c) => c[0].status === 'error');
  check(c.length === 1 && /HEIC pictures can’t be read by this browser \(image\/heic\)/.test(c[0].text) && !c[0].thumb, `dropped HEIC named .jpg: said so, no broken thumbnail (${JSON.stringify(c)})`);
  check((await clipReads(page)) === readsBefore, 'picked or dropped: the clipboard never asked');
  await shot(page, 'pastephotos-heic-dropped');
  await clearTray(page);

  // 5. French.
  await page.evaluate(() => localStorage.setItem('lang', 'fr'));
  await page.reload();
  await page.waitForSelector('[data-testid=composer-input]');
  await fakeClipboard(page, 'denied');
  await paste(page, [{ bytes: TIFF, name: 'image.tiff', type: 'image/tiff' }]);
  c = await until(page, (c) => c[0].status === 'error');
  check(c.length === 1 && /Les images TIFF ne sont pas lisibles dans ce navigateur \(image\/tiff\)/.test(c[0].text) && /presse-papiers/.test(c[0].text), `French: said so (${JSON.stringify(c)})`);
  await clearTray(page);
  await page.evaluate(() => localStorage.removeItem('lang'));

  check(s.blocked.length === 0, `nothing blocked by the guard (${s.blocked.join(', ') || 'none'})`);
  check(s.csp.length === 0, `no CSP violations (${s.csp.length})`);
  await logout(page);
  await s.browser.close();
  done(s.csp);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
