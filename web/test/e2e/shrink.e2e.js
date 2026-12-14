// A photo too large for the chat's network (0.36.0): its chip says so, readable, the × beside the text (desktop and
// phone); "Reduce size" explains once (reduce / always / cancel, "Don't ask again"), then shrinks it in a worker of
// the page to a JPEG under the limit, the chip showing its new size and pixels; it is sent. One that cannot fit
// above the quality floor is refused, saying so; one reduced whose upload fails says why. Settings → General →
// "Reduce automatically": the next one shrinks as soon as it is attached, without asking. The TEST chat is served
// with a network limit of 600 kB on pictures (the fakes list none); the setting is the server's (prefs.json), reset between scripts by the offline harness.
// Writes: two messages in the test chat, the setting. sh web/test/e2e/run-offline.sh shrink.e2e.js
const { BASE, SHOTS, TEST_CHAT, check, step, open, enroll, logout, shot, done } = require('./lib');

const LIMIT = 600 * 1024;
const enc = encodeURIComponent;
const chatURL = `${BASE}/chat/${enc(TEST_CHAT)}`;
const CAPS = { attachments: { 'm.image': { mimeTypes: { 'image/jpeg': 1, 'image/png': 1, 'image/webp': 1, 'image/gif': 1 }, caption: 1, maxSize: LIMIT } } };

/** Serves the TEST chat with a network limit on pictures (its own GET and the lists that carry it). */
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
      // A chat that lists capabilities is held to them: the usual ones too.
      if (c && c.id === TEST_CHAT) c.capabilities = { reply: 1, edit: 1, delete: 1, reaction: 1, ...(c.capabilities ?? {}), ...CAPS };
    };
    fix(body);
    (body.items ?? []).forEach(fix);
    return r.fulfill({ response: res, json: body });
  });
}

/**
 * A PNG drawn in the page: a photo-like gradient with fine grain (`grain`: its amplitude); 255: colour noise on
 * every channel, which no JPEG compresses.
 */
const picture = (page, w, h, grain) =>
  page.evaluateHandle(
    async ([w, h, grain]) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const g = c.getContext('2d');
      const img = g.createImageData(w, h);
      const d = img.data;
      let x = 2463534242;
      const rnd = () => {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        return ((x >>> 0) % (2 * grain + 1)) - grain;
      };
      for (let y = 0; y < h; y++) {
        for (let i = 0; i < w; i++) {
          const n = rnd();
          const p = (y * w + i) * 4;
          d[p] = Math.max(0, Math.min(255, (i * 255) / w + n));
          d[p + 1] = Math.max(0, Math.min(255, (y * 255) / h + (grain === 255 ? rnd() : n)));
          d[p + 2] = Math.max(0, Math.min(255, 128 + (grain === 255 ? rnd() : n)));
          d[p + 3] = 255;
        }
      }
      g.putImageData(img, 0, 0);
      return new Promise((ok) => c.toBlob(ok, 'image/png'));
    },
    [w, h, grain],
  );
const paste = (page, blob, name) =>
  page.evaluate(
    ([blob, name]) => {
      const dt = new DataTransfer();
      dt.items.add(new File([blob], name, { type: 'image/png' }));
      document.querySelector('[data-testid=composer-input]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    [blob, name],
  );
const chip = (page) =>
  page.evaluate(() => {
    const el = document.querySelector('[data-testid=tray-item]');
    if (!el) return null;
    return { status: el.dataset.status, shrink: el.dataset.shrink ?? '', title: el.getAttribute('title'), text: el.querySelector('[data-testid=tray-note]')?.textContent ?? '' };
  });
/** Polls the first chip until `ok(chip)`, or `ms` pass. */
async function until(page, ok, ms = 30000) {
  let c = null;
  for (const t0 = Date.now(); Date.now() - t0 < ms; await page.waitForTimeout(200)) {
    c = await chip(page);
    if (c && ok(c)) return c;
  }
  return c;
}
/** The chip's layout: the text inside it, the × not over the text, nothing past the viewport. */
const layout = (page) =>
  page.evaluate(() => {
    const el = document.querySelector('[data-testid=tray-item]');
    const r = (x) => x && x.getBoundingClientRect();
    const box = r(el);
    const text = r(el.querySelector('.tray-note-text'));
    const x = r(el.querySelector('[data-testid=tray-remove]'));
    const action = r(el.querySelector('[data-testid=tray-shrink]'));
    const inside = (a) => !a || (a.left >= box.left - 0.5 && a.right <= box.right + 0.5 && a.top >= box.top - 0.5 && a.bottom <= box.bottom + 0.5);
    const apart = (a) => !a || a.right <= x.left + 0.5 || a.left >= x.right - 0.5 || a.bottom <= x.top + 0.5 || a.top >= x.bottom - 0.5;
    const t = el.querySelector('.tray-note-text');
    return {
      ok: inside(text) && inside(action) && apart(text) && apart(action) && box.right <= window.innerWidth + 0.5 && t.scrollWidth <= t.clientWidth + 1,
      box: [Math.round(box.width), Math.round(box.height)],
      text: text && [Math.round(text.left), Math.round(text.right), Math.round(text.top), Math.round(text.bottom)],
      x: [Math.round(x.left), Math.round(x.right), Math.round(x.top), Math.round(x.bottom)],
      vw: window.innerWidth,
    };
  });
const prefs = (page) => page.evaluate(async () => (await fetch('/api/prefs')).json());
const putPrefs = (page, p) =>
  page.evaluate(async (p) => (await fetch('/api/prefs', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) })).status, p);
const clearTray = async (page) => {
  for (const b of await page.$$('[data-testid=tray-remove]')) await b.click();
};
const sentWith = async (page, text) => {
  for (let i = 0; i < 60; i++) {
    const m = await page.evaluate(
      async ([id, text]) => (await (await fetch(`/api/chats/${encodeURIComponent(id)}/messages`)).json()).items.find((m) => m.text === text && (m.attachments ?? []).length),
      [TEST_CHAT, text],
    );
    if (m) return m;
    await page.waitForTimeout(250);
  }
  return null;
};

(async () => {
  if (!/^http:\/\/localhost:\d+$/.test(BASE)) throw new Error('offline instance only (writes the setting)');
  const s = await open();
  const { page } = s;
  const workers = [];
  page.on('worker', (w) => workers.push(w.url()));
  const uploads = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/upload') uploads.push(r.postDataBuffer()?.length ?? 0);
  });
  await withLimit(page);
  await enroll(page);
  check(JSON.stringify(await prefs(page)) === '{}', 'no choice made yet');
  await page.goto(chatURL);
  await page.waitForSelector('[data-testid=composer-input]');

  // 1. An oversized photo: the chip says so, offers "Reduce size", readable, the × beside the text.
  const photo = await picture(page, 4500, 3000, 10);
  const photoSize = await page.evaluate((b) => b.size, photo);
  step(`photo of ${(photoSize / 1048576).toFixed(1)} MB`);
  await paste(page, photo, 'holiday.png');
  let c = await until(page, (c) => c.shrink === 'offer');
  check(photoSize > LIMIT && c?.status === 'error' && /Too large for this network \(max 600 kB\)/.test(c.text), `chip: too large, with the limit (${JSON.stringify(c)})`);
  check(await page.isVisible('[data-testid=tray-shrink]'), 'chip: "Reduce size" offered');
  let l = await layout(page);
  check(l.ok, `desktop chip: text inside, × not over it (${JSON.stringify(l)})`);
  await shot(page, 'shrink-desktop-offer');

  // 2. Reduce → the one-time explanation → Reduce (this time): a JPEG under the limit, the chip says how much.
  await page.click('[data-testid=tray-shrink]');
  await page.waitForSelector('[data-testid=shrink-dialog]', { state: 'visible', timeout: 5000 });
  const dialogText = await page.textContent('[data-testid=shrink-dialog]');
  check(/recompressed/.test(dialogText) && /on this device/.test(dialogText) && /EXIF/.test(dialogText), 'dialog: explains the recompression, done on this device, EXIF removed');
  check(['shrink-once', 'shrink-always', 'shrink-cancel', 'shrink-dontask'].every(Boolean) && (await page.$$('[data-testid=shrink-dialog] button')).length === 3, 'dialog: Cancel, Always, Reduce');
  await shot(page, 'shrink-desktop-dialog');
  await page.click('[data-testid=shrink-once]');
  c = await until(page, (c) => c.shrink === 'done' && c.status === 'done', 60000);
  check(c?.shrink === 'done' && c.status === 'done', `reduced and uploaded (${JSON.stringify(c)})`);
  const m = /Reduced to ([\d.,]+) (MB|kB)4500×3000 → (\d+)×(\d+)/.exec(c?.text ?? '');
  check(!!m && (m[2] === 'kB' || parseFloat(m[1]) <= 0.6) && Number(m[3]) < 4500 && Math.abs(Number(m[3]) / Number(m[4]) - 1.5) < 0.01, `chip: new size and pixels, smaller, ratio kept (${c?.text})`);
  check(/cannot be sent as it is/.test(c?.title ?? ''), 'chip: the original cannot be sent (tooltip)');
  check(workers.some((u) => /\/assets\/shrink\.worker-[\w-]+\.js$/.test(u)), `done in a same-origin worker (${workers.join(', ') || 'none'})`);
  check(uploads.length === 1 && uploads[0] <= LIMIT + 4096, `only the reduced photo was uploaded (${uploads.join(', ')} bytes)`);
  check(JSON.stringify(await prefs(page)) === '{}', '"Reduce" alone keeps no choice');
  l = await layout(page);
  check(l.ok, `desktop reduced chip: layout (${JSON.stringify(l)})`);
  await shot(page, 'shrink-desktop-done');
  const caption = `shrunk ${Date.now().toString(36)}`;
  await page.fill('[data-testid=composer-input]', caption);
  await page.click('[data-testid=send]');
  const sent = await sentWith(page, caption);
  check(!!sent, 'sent with its caption');

  // 3. One that cannot fit above the quality floor (pure noise): refused, saying so. "Don't ask again" + Reduce
  //    keeps "ask" (no explanation next time).
  await paste(page, await picture(page, 3000, 2000, 255), 'noise.png');
  await until(page, (c) => c.shrink === 'offer');
  await page.click('[data-testid=tray-shrink]');
  await page.waitForSelector('[data-testid=shrink-dialog]', { state: 'visible', timeout: 5000 });
  await page.check('[data-testid=shrink-dontask]');
  await page.click('[data-testid=shrink-once]');
  c = await until(page, (c) => c.shrink === 'failed', 90000);
  check(c?.status === 'error' && /Cannot fit under 600 kB without losing too much quality/.test(c.text), `no fit: said so (${JSON.stringify(c)})`);
  check(!(await page.$('[data-testid=tray-shrink]')), 'no fit: no second offer');
  check(JSON.stringify(await prefs(page)) === '{"oversizedPhotos":"ask"}', '"Don\'t ask again": ask kept');
  await shot(page, 'shrink-desktop-nofit');
  await clearTray(page);
  // Asked again: no explanation now, reduced at once.
  await paste(page, photo, 'again.png');
  await until(page, (c) => c.shrink === 'offer');
  await page.click('[data-testid=tray-shrink]');
  await page.waitForTimeout(300);
  check(!(await page.isVisible('[data-testid=shrink-dialog]').catch(() => false)), 'ask: no explanation the second time');
  c = await until(page, (c) => c.status === 'done', 60000);
  check(c?.shrink === 'done', 'ask: reduced at once');
  await clearTray(page);
  // Reduced, then its upload refused (the proxy's 403): the chip says why, not "Reduced to".
  const upload = /\/api\/upload(\?|$)/;
  await page.route(upload, (r) => r.fulfill({ status: 403, body: 'Forbidden' }));
  await paste(page, photo, 'blocked.png');
  await until(page, (c) => c.shrink === 'offer');
  await page.click('[data-testid=tray-shrink]');
  c = await until(page, (c) => c.shrink === 'done' && c.status === 'error', 60000);
  check(c?.status === 'error' && /Blocked by the proxy/.test(c.text) && !/Reduced/.test(c.text) && /Blocked by the proxy/.test(c.title ?? ''), `reduced, upload failed: the error shown (${JSON.stringify(c)})`);
  await page.unroute(upload);
  await clearTray(page);

  // 4. Settings → General → Reduce automatically: kept on the server; the next one shrinks as soon as attached.
  await page.goto(`${BASE}/settings/general`);
  await page.waitForSelector('[data-testid=settings-photos] [data-testid=photos-auto]:not([disabled])', { timeout: 15000 });
  check((await page.getAttribute('[data-testid=photos-ask]', 'aria-checked')) === 'true', 'Settings: "Offer to reduce" checked');
  await page.click('[data-testid=photos-auto]');
  await page.waitForTimeout(500);
  check((await page.getAttribute('[data-testid=photos-auto]', 'aria-checked')) === 'true' && JSON.stringify(await prefs(page)) === '{"oversizedPhotos":"auto"}', 'Settings: "Reduce automatically" kept on the server');
  await page.locator('[data-testid=settings-photos]').screenshot({ path: `${SHOTS}/shrink-settings.png` });
  await page.goto(chatURL);
  await page.waitForSelector('[data-testid=composer-input]');
  const before = uploads.length;
  await paste(page, await picture(page, 4500, 3000, 10), 'auto.png');
  c = await until(page, (c) => c.status === 'done', 60000);
  check(c?.shrink === 'done' && /Reduced automatically to/.test(c.text), `automatic: reduced without asking (${JSON.stringify(c)})`);
  check(!(await page.isVisible('[data-testid=shrink-dialog]').catch(() => false)), 'automatic: no dialog');
  check(uploads.length === before + 1 && uploads.at(-1) <= LIMIT + 4096, 'automatic: only the reduced photo uploaded');
  await shot(page, 'shrink-desktop-auto');
  const caption2 = `auto ${Date.now().toString(36)}`;
  await page.fill('[data-testid=composer-input]', caption2);
  await page.click('[data-testid=send]');
  check(!!(await sentWith(page, caption2)), 'automatic: sent');

  // 5. Phone (French): the chip readable at 390 px, the × beside the text; the dialog fits.
  check((await putPrefs(page, { oversizedPhotos: 'ask' })) === 200, 'back to "ask"');
  check((await putPrefs(page, { oversizedPhotos: 'never' })) === 400 && (await putPrefs(page, { oversizedPhotos: 'ask', x: 1 })) === 400, 'the setting: only its values');
  const ctx = await s.browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'fr-FR', storageState: await s.ctx.storageState() });
  await ctx.addInitScript(() => localStorage.setItem('lang', 'fr'));
  // Nothing written from the phone but the upload (the test chat's).
  await ctx.route('**/api/**', (r) => (r.request().method() === 'GET' || new URL(r.request().url()).pathname === '/api/upload' ? r.continue() : r.abort()));
  const phone = await ctx.newPage();
  await withLimit(phone);
  // The explanation once more: as if no choice was made yet.
  await phone.route('**/api/prefs', (r) => r.fulfill({ json: {} }));
  await phone.goto(chatURL);
  await phone.waitForSelector('[data-testid=composer-input]', { timeout: 20000 });
  await paste(phone, await picture(phone, 4500, 3000, 10), 'IMG_2041.png');
  c = await until(phone, (c) => c.shrink === 'offer');
  check(/Trop volumineux pour ce réseau \(max 600\s?ko\)/.test(c?.text ?? '') && (await phone.textContent('[data-testid=tray-shrink]')) === 'Réduire la taille', `phone: chip in French (${c?.text})`);
  l = await layout(phone);
  check(l.ok, `phone chip: text inside, × not over it (${JSON.stringify(l)})`);
  await shot(phone, 'shrink-phone-offer');
  await phone.tap('[data-testid=tray-shrink]');
  await phone.waitForSelector('[data-testid=shrink-dialog]', { state: 'visible', timeout: 5000 });
  const d = await phone.evaluate(() => {
    const r = document.querySelector('[data-testid=shrink-dialog]').getBoundingClientRect();
    return { left: r.left, right: r.right, vw: window.innerWidth, text: document.querySelector('[data-testid=shrink-dialog]').textContent };
  });
  check(d.left >= 0 && d.right <= d.vw && /Toujours réduire automatiquement/.test(d.text), `phone: dialog fits, in French (${Math.round(d.left)}-${Math.round(d.right)} of ${d.vw})`);
  await shot(phone, 'shrink-phone-dialog');
  await phone.tap('[data-testid=shrink-once]');
  c = await until(phone, (c) => c.status === 'done', 60000);
  check(c?.shrink === 'done' && /Réduite à/.test(c.text), `phone: reduced (${c?.text})`);
  l = await layout(phone);
  check(l.ok, `phone reduced chip: layout (${JSON.stringify(l)})`);
  await shot(phone, 'shrink-phone-done');
  await ctx.close();

  check(s.blocked.length === 0, `nothing blocked by the guard (${s.blocked.join(', ') || 'none'})`);
  check(s.csp.length === 0, `no CSP violations (${s.csp.length})`);
  await logout(page);
  await s.browser.close();
  done(s.csp);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
