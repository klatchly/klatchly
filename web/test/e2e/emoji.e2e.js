// Emoji in the composer (0.39.0): on desktop a ☺ button next to Aa opens the emoji picker over the field (search in
// every language, categories, recent ones); a pick goes in at the caret or in place of the selection, the picker stays
// open for the next one, Escape closes it. Phones have no button (their keyboard has emoji). TEST chat only and
// nothing is sent: the field is cleared at the end.
// sh web/test/e2e/run-offline.sh emoji.e2e.js
const { BASE, TEST_CHAT, check, open, enroll, logout, shot, done } = require('./lib');

const chatURL = `${BASE}/chat/${encodeURIComponent(TEST_CHAT)}`;
const field = '.composer [data-testid=composer-input]';

(async () => {
  const s = await open({ locale: 'fr-FR' });
  const { page } = s;
  const sent = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/api\/chats\/[^/]+\/messages$/.test(new URL(r.url()).pathname)) sent.push(r.url());
  });
  try {
    await enroll(page);
    await page.goto(chatURL);
    await page.waitForSelector(field);
    await page.fill(field, '');

    const toggle = page.locator('.composer [data-testid=emoji-toggle]');
    check(await toggle.isVisible(), 'desktop: the emoji button is there');
    await toggle.click();
    const picker = page.locator('[data-testid=composer-emoji]');
    await picker.waitFor();
    check(await page.locator('[data-testid=composer-emoji] [data-testid=picker-search]').evaluate((el) => el === document.activeElement), 'the search box has the focus');

    // A word and Enter: the first match goes in, nothing is sent, the picker stays open.
    await page.keyboard.type('coeur');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    check((await page.inputValue(field)) === '❤️', `"coeur" + Enter inserts ❤️ (${JSON.stringify(await page.inputValue(field))})`);
    check(await picker.isVisible(), 'the picker stays open after a pick');
    check(sent.length === 0, 'Enter in the search box sends nothing');

    // At the caret, in the middle of the text.
    await page.fill(field, 'ab');
    await page.locator(field).evaluate((el) => el.setSelectionRange(1, 1));
    await page.locator('[data-testid=composer-emoji] [data-testid=picker-search]').fill('');
    await page.locator('[data-testid=composer-emoji] .picker-tabs button').nth(1).click();
    const first = await page.locator('[data-testid=composer-emoji] [data-testid=picker-emoji]').first().textContent();
    await page.locator('[data-testid=composer-emoji] [data-testid=picker-emoji]').first().click();
    await page.waitForTimeout(200);
    check((await page.inputValue(field)) === `a${first}b`, `inserted at the caret (${JSON.stringify(await page.inputValue(field))})`);
    const caret = await page.locator(field).evaluate((el) => [el.selectionStart, document.activeElement === el]);
    check(caret[0] === 1 + first.length && caret[1], 'the field has the focus back, caret after the emoji');
    await shot(page, 'emoji-picker');

    // Escape closes it; reopened, the emoji just used are under "Récents".
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    check(!(await picker.isVisible()), 'Escape closes the picker');
    await toggle.click();
    await picker.waitFor();
    const recent = await page.locator('[data-testid=composer-emoji] [data-testid=picker-recent] [data-testid=picker-emoji]').allTextContents();
    check(recent[0] === first && recent.includes('❤️'), `recent emoji first (${recent.slice(0, 4).join(' ')})`);
    // A click outside closes it too.
    await page.locator('[data-testid=msg]').first().click({ position: { x: 2, y: 2 } });
    await page.waitForTimeout(150);
    check(!(await picker.isVisible()), 'a click outside closes the picker');
    await page.fill(field, '');
    check(sent.length === 0, 'nothing was sent');

    // Phones: no button.
    const phone = await s.browser.newContext({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true, storageState: await s.ctx.storageState() });
    await phone.route('**/api/**', (r) => (r.request().method() === 'GET' ? r.continue() : r.abort()));
    const p2 = await phone.newPage();
    await p2.goto(chatURL);
    await p2.waitForSelector(field);
    check((await p2.locator('.composer [data-testid=emoji-toggle]').count()) === 0, 'phone: no emoji button (the keyboard has emoji)');
    await phone.close();
  } catch (e) {
    console.log('FAIL exception:', e && e.stack);
    check(false, 'no exception');
  } finally {
    console.log(`     writes to real chats blocked by the guard: ${s.blocked.length ? s.blocked.join(', ') : 'none'}`);
    check(s.csp.length === 0, `no CSP violations (${s.csp.length})`);
    await logout(page);
    await s.browser.close();
    done(s.csp);
  }
})();
