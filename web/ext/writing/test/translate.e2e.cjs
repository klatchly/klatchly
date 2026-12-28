// Right-click message menu + translation (0.5.1). Only messages of the test chat are translated (sent to the
// model); real chats are only right-clicked to look at the menu. Nothing is sent to any chat.
// sh web/test/e2e/run-offline.sh ../../ext/writing/test/translate.e2e.cjs
const { BASE, TEST_CHAT, check, open, enroll, logout, shot, done } = require('../../../test/e2e/lib');

(async () => {
  const s = await open({ locale: 'fr-FR' });
  const { page } = s;
  await enroll(page);

  const api = await page.evaluate(async () => {
    const post = async (body) => (await fetch('/api/translate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
    return {
      status: await (await fetch('/api/translate')).json(),
      langs: await (await fetch('/api/assist/langs')).json(),
      badTarget: await post({ chatID: 'x', messageID: 'y', target: 'xx' }),
      extraKey: await post({ chatID: 'x', messageID: 'y', target: 'fr', text: 'free text' }),
      missing: await post({ chatID: 'other:u:1', messageID: '1', target: 'fr' }),
    };
  });
  console.log(`     api: ${JSON.stringify(api)}`);
  check(api.status.enabled === true, 'translation enabled');
  check(api.badTarget === 400 && api.extraKey === 400, 'unknown language or free text refused (400)');
  check([404, 422].includes(api.missing), 'unknown chat or message: nothing translated (404 / 422)');

  await page.goto(`${BASE}/chat/${encodeURIComponent(TEST_CHAT)}`);
  await page.waitForSelector('[data-testid=msg-text]');
  await page.waitForTimeout(1500);
  const bubble = page.locator('[data-testid=msg]:has([data-testid=msg-text]) [data-testid=bubble]').last();

  // Shift+right-click keeps the browser menu (ours does not open).
  await page.keyboard.down('Shift');
  await bubble.click({ button: 'right', position: { x: 12, y: 12 } });
  await page.keyboard.up('Shift');
  await page.waitForTimeout(300);
  check(!(await page.$('[data-testid=message-menu]')), 'Shift+right-click: no app menu');

  await page.evaluate(() => document.addEventListener('contextmenu', (e) => (window.__ctx = { x: e.clientX, y: e.clientY }), { capture: true, once: true }));
  await bubble.click({ button: 'right', position: { x: 12, y: 12 } });
  await page.waitForSelector('[data-testid=message-menu]');
  await page.waitForTimeout(100);
  const pointer = await page.evaluate(() => window.__ctx);
  const menu = await page.$eval('[data-testid=message-menu]', (el) => ({
    items: [...el.querySelectorAll('[data-testid^=menu-]')].map((b) => b.getAttribute('data-testid')),
    rect: el.getBoundingClientRect().toJSON(),
  }));
  console.log(`     menu: ${menu.items.join(', ')}`);
  // One entry per language for received messages (Settings → Langues de traduction, 0.15.9).
  const read = api.langs.readLangs;
  check(['menu-copy', ...read.map((l) => `menu-translate-${l}`)].every((i) => menu.items.includes(i)), `right-click opens the message menu with copy and translate (${read.join(', ')})`);
  const { x: px, y: py } = pointer;
  const r = menu.rect;
  const atCorner = (Math.abs(r.left - px) < 4 || Math.abs(r.right - px) < 4) && (Math.abs(r.top - py) < 6 || Math.abs(r.bottom - py) < 6);
  // A menu taller than the room above and below the pointer is kept in the viewport instead.
  const vh = await page.evaluate(() => innerHeight);
  const fits = r.height <= py - 8 || r.height <= vh - py - 8;
  check(atCorner || (!fits && r.top >= 0 && r.bottom <= vh), `menu corner at the pointer (${JSON.stringify({ px, py, left: r.left, top: r.top, bottom: r.bottom })})`);
  await shot(page, 'translate-menu');

  const t0 = Date.now();
  await page.click(`[data-testid=menu-translate-${read.at(-1)}]`);
  await page.waitForSelector('[data-testid=msg-translation]');
  await page.waitForSelector('[data-testid=msg-translation-text]', { timeout: 30000 }).catch(() => {});
  const out = await page.$eval('[data-testid=msg-translation]', (el) => el.textContent);
  const ms = Date.now() - t0;
  console.log(`     translated in ${ms} ms: ${out.slice(0, 120)}`);
  check(!!(await page.$('[data-testid=msg-translation-text]')), 'translation shown on the back of the bubble');
  // The language it was asked for (the label names the original's when sure, else this one).
  const asked = await page.$eval('[data-testid=msg-translation]', (el) => el.dataset.target);
  check(asked === read.at(-1) && /^Traduit /.test(out), `its language (${asked}): "${out.slice(0, 60)}"`);
  await shot(page, 'translate-result');
  // Kept on the server: still there after a reload.
  await page.reload();
  await page.waitForSelector('[data-testid=msg-text]');
  const kept = await page.waitForSelector('[data-testid=msg-translation-text]', { timeout: 8000 }).then(() => true, () => false);
  check(kept, 'translation still shown after a reload');
  const hidden = page.waitForResponse((r) => r.url().includes('/api/translations/hide'));
  await page.waitForTimeout(600);
  await page.click('[data-testid=translation-close]');
  const turned = await page.waitForSelector('[data-testid=msg-translation]', { state: 'detached', timeout: 3000 }).then(() => true, () => false);
  check(turned, 'the button turns the bubble back to the original');
  await hidden;
  // After the reload, once the chat's kept translations have come (not a fixed wait).
  const listed = page.waitForResponse((r) => r.url().includes('/api/translations?'));
  await page.reload();
  await page.waitForSelector('[data-testid=msg-text]');
  await listed;
  await page.waitForTimeout(300);
  check(!(await page.$('[data-testid=msg-translation]')), 'a hidden translation stays hidden after a reload');

  // Double-click: the bubble turns over to its translation (the first language for received messages, the second
  // when the message is already in the first), in a half tint of the sender's fill with an outline in their line
  // colour; again, back to the original (extension API 2.19).
  const card = page.locator('[data-testid=msg]:has([data-testid=msg-text]) .flip-card').last();
  await card.locator('[data-testid=bubble] time').dblclick();
  const back = card.locator('[data-testid=bubble-back]');
  await back.waitFor({ timeout: 30000 });
  await page.waitForTimeout(600); // the turn
  const flipped = await card.evaluate((el) => {
    const b = el.querySelector('[data-testid=bubble-back]');
    const f = el.querySelector('.flip-front');
    return {
      target: b.querySelector('[data-testid=msg-translation]')?.dataset.target,
      bg: getComputedStyle(b).backgroundColor,
      frontBg: getComputedStyle(el.querySelector('[data-testid=bubble]')).backgroundColor,
      shadow: getComputedStyle(b).boxShadow,
      line: getComputedStyle(el.closest('.msg')).getPropertyValue('--bubble-line').trim(),
      frontHidden: f.hidden && f.getAttribute('aria-hidden') === 'true',
      width: b.getBoundingClientRect().width,
      row: el.closest('.msg').getBoundingClientRect().width,
    };
  });
  console.log(`     double-click: ${JSON.stringify(flipped)}`);
  check(read.slice(0, 2).includes(flipped.target), `double-click turns it over to a reading language (${flipped.target})`);
  const rgb = (hex) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
  check(
    flipped.bg !== 'rgba(0, 0, 0, 0)' && flipped.bg !== flipped.frontBg && flipped.shadow.includes(rgb(flipped.line)) && flipped.shadow.includes('inset') && flipped.frontHidden,
    "the back is a half tint with an outline in the sender's line colour; the front is hidden, also from screen readers",
  );
  check(flipped.width < flipped.row, `the back is not stretched to the row (${Math.round(flipped.width)} < ${Math.round(flipped.row)})`);
  await shot(page, 'translate-flip');
  await back.dblclick();
  const original = await back.waitFor({ state: 'detached', timeout: 3000 }).then(() => true, () => false);
  check(original, 'double-click again: back to the original');

  // A real chat: menu only, nothing translated.
  const real = await page.evaluate(async (test) => (await (await fetch('/api/chats?limit=20')).json()).items.find((c) => c.id !== test && c.preview?.text)?.id, TEST_CHAT);
  await page.goto(`${BASE}/chat/${encodeURIComponent(real)}`);
  await page.waitForSelector('[data-testid=msg-text]');
  await page.waitForTimeout(1000);
  await page.locator('[data-testid=msg]:has([data-testid=msg-text]) [data-testid=bubble]').last().click({ button: 'right', position: { x: 12, y: 12 } });
  await page.waitForSelector('[data-testid=message-menu]');
  const realItems = await page.$$eval('[data-testid=message-menu] [data-testid^=menu-]', (els) => els.map((e) => e.getAttribute('data-testid')));
  check(realItems.includes(`menu-translate-${read[0]}`), `real chat: translate offered (${realItems.join(', ')})`);
  await page.keyboard.press('Escape');

  console.log(`     writes to real chats blocked by the guard: ${s.blocked.length ? s.blocked.join(', ') : 'none'}`);
  check(s.csp.length === 0, `no CSP violations (${s.csp.length})`);
  await logout(page);
  await s.browser.close();
  done(s.csp);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
