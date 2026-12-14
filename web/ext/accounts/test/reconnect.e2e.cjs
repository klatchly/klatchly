// e2e-instance: alone R_BRIDGES=1
// A network lost, then reconnected from Settings → Networks (accounts 1.4, beeper 1.4): the fake Desktop API lists a
// Signal account on a local bridge (R_BRIDGES=1), then stops listing it (POST /__beeper/lose-signal, as beeper-server
// did after its new sign-in on 2026-11-27). The card stays, "No longer listed", in trouble (the Settings count goes
// up), with Reconnect and Forget; Reconnect asks for the passkey (shown once, then the session's own), shows the QR
// code as a picture (the page never gets its payload), and the phone "scans" it (POST /__beeper/phone-scans): Signal
// reconnected, the missing card gone. Lost again, the phone scans and beeper-server restarts at once (POST
// /__beeper/phone-scans-restart, as 4.3.284 did on 2026-12-01): "Checking the connection…", then done, the card
// connected again without a reload. On a phone (French, dark): the missing card and the QR step, then Cancel. Never
// GET …/login-flows. OFFLINE ONLY (it changes the fake beeper-server's accounts); its own instance.
// sh web/test/e2e/run-offline.sh ../../ext/accounts/test/reconnect.e2e.cjs
const { BASE, check, step, open, enroll, shot, done } = require('../../../test/e2e/lib');

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';
const OFFLINE = /localhost|127\.0\.0\.1/.test(BASE);
const hooks = (process.env.INJECT_URL || '').replace(/inject$/, '');
const hook = async (name) => (await fetch(`${hooks}${name}`, { method: 'POST' })).text();
const overflowX = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const overview = (page) => page.evaluate(async () => (await fetch('/api/networks/overview')).json());
const SIGNAL = '[data-testid=acc-card]:has-text("Signal")';
const MISSING = '[data-testid=acc-card][data-status=missing]:has-text("Signal")';
// The accounts are kept 15 s by the space: past that, a refresh reads them again.
const CACHE_MS = 16_000;

/** What the page got from the login routes: never the QR payload. */
function watchLogins(page, seen) {
  page.on('response', async (r) => {
    if (!/\/api\/networks\/login/.test(r.url())) return;
    seen.push({ url: r.url(), cache: r.headers()['cache-control'], body: await r.text().catch(() => '') });
  });
}

(async () => {
  if (!OFFLINE || !hooks) {
    console.log('skipped: offline only (it changes the fake beeper-server)');
    return done();
  }
  const s = await open({ locale: 'en-US' });
  const { page } = s;
  const seen = [];
  watchLogins(page, seen);
  await enroll(page);
  await page.setViewportSize({ width: 1440, height: 960 });

  // ── Signal listed, then lost ──
  await page.goto(`${BASE}/settings/ext/accounts/networks`);
  await page.waitForSelector(SIGNAL, { timeout: 20000 });
  check((await page.locator(SIGNAL).getAttribute('data-health')) === 'ok', 'Signal (local bridge) connected at first');
  const before = (await overview(page)).trouble;
  await hook('beeper/lose-signal');
  step('beeper-server stops listing the Signal account');
  await page.waitForTimeout(CACHE_MS);
  await page.click('[data-testid=acc-refresh]');
  await page.waitForSelector(MISSING, { timeout: 15000 });
  const card = page.locator(SIGNAL);
  const text = (await card.textContent()) ?? '';
  check(/Signal \(local bridge\)/.test(text), `the card names the bridge (${text.slice(0, 60)}…)`);
  check(/No longer listed/.test(text), 'the card says it is no longer listed');
  check((await card.getAttribute('data-health')) === 'trouble', 'in trouble, listed first');
  check(await card.locator('[data-testid=acc-reconnect]').isVisible(), 'Reconnect offered');
  check(await card.locator('[data-testid=acc-forget]').isVisible(), 'Forget offered');
  const after = (await overview(page)).trouble;
  check(after === before + 1, `the badge counts it (${before} → ${after})`);
  const n = await page.locator('[data-testid=settings-item-accounts-networks] [data-testid=settings-item-count]').textContent().catch(() => null);
  check(n === String(after), `the menu entry counts it (${n})`);
  // The chat list: a dot on the Settings button.
  await page.goto(`${BASE}/`);
  await page.waitForSelector('[data-testid=open-settings] [data-testid=settings-attention]', { timeout: 15000 }).catch(() => {});
  check(await page.isVisible('[data-testid=open-settings] [data-testid=settings-attention]'), 'a dot on the Settings button');
  await page.goto(`${BASE}/settings/ext/accounts/networks`);
  await page.waitForSelector(MISSING, { timeout: 15000 });
  check((await overflowX(page)) <= 0, 'desktop: no horizontal overflow');
  await shot(page, 'reconnect-missing-desktop');

  // ── Reconnect: the passkey first ──
  await page.route('**/api/auth/stepup', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { leftMs: 0, methods: ['passkey'] } }) : r.continue()));
  await card.locator('[data-testid=acc-reconnect]').click();
  await page.waitForSelector('[data-testid=acc-login-stepup]', { timeout: 15000 });
  check(await page.isVisible('[data-testid=acc-login-stepup]'), 'Reconnect asks for the passkey first');
  check(seen.length === 0, 'nothing started before the passkey');
  await shot(page, 'reconnect-stepup-desktop');
  await page.unroute('**/api/auth/stepup');
  await page.click('[data-testid=acc-login-close]');
  // Just signed in: the session is confirmed; the login starts at once.
  await card.locator('[data-testid=acc-reconnect]').click();
  await page.waitForSelector('[data-testid=acc-login-qr]', { timeout: 20000 });
  const img = await page.locator('[data-testid=acc-login-qr]').evaluate((el) => ({ w: el.naturalWidth, h: el.naturalHeight, src: el.getAttribute('src').slice(0, 22) }));
  check(img.w >= 200 && img.w === img.h && img.src === 'data:image/png;base64,', `the QR code as a square PNG (${img.w}×${img.h})`);
  check(/Linked devices/.test((await page.textContent('[data-testid=acc-login-hint]')) ?? ''), "Signal's own hint (Linked devices)");
  await page.waitForTimeout(2500);
  check(seen.length >= 2 && seen.every((x) => x.cache === 'no-store'), `login answers never cached (${seen.length})`);
  check(seen.every((x) => !x.body.includes('sgnl://') && !x.body.includes('offline-key')), 'the page never gets the QR payload');
  check((await overflowX(page)) <= 0, 'desktop QR: no horizontal overflow');
  await shot(page, 'reconnect-qr-desktop');

  // ── The phone scans ──
  check((await hook('beeper/phone-scans')) === '1', 'the server held the wait (one)');
  await page.waitForSelector('[data-testid=acc-login-done]', { timeout: 15000 });
  check(/Signal \(local bridge\) reconnected/.test((await page.textContent('[data-testid=acc-login-done]')) ?? ''), '"Signal (local bridge) reconnected."');
  await shot(page, 'reconnect-done-desktop');
  await page.click('[data-testid=acc-login-close]');
  await page.waitForSelector('[data-testid=acc-card][data-health=ok]:has-text("Signal")', { timeout: 15000 });
  const ov = await overview(page);
  check(!ov.accounts.some((a) => a.missing), 'the missing card is gone');
  check(ov.accounts.some((a) => a.network === 'Signal' && a.status === 'connected'), 'Signal connected again');

  // ── beeper-server restarts right after the scan (4.3.284, 2026-12-01): checked, then done, without a reload ──
  await hook('beeper/lose-signal');
  await page.waitForTimeout(CACHE_MS);
  await page.click('[data-testid=acc-refresh]');
  await page.waitForSelector(MISSING, { timeout: 15000 });
  await page.locator(MISSING).locator('[data-testid=acc-reconnect]').click();
  await page.waitForSelector('[data-testid=acc-login-qr]', { timeout: 20000 });
  check((await hook('beeper/phone-scans-restart')) === '1', 'the phone scans, then beeper-server restarts');
  const verifying = await page.waitForSelector('[data-testid=acc-login-verifying]', { timeout: 8000 }).then(() => true, () => false);
  check(verifying, '"Checking the connection…" rather than a failure');
  if (verifying) {
    check(/Checking the connection/.test((await page.textContent('[data-testid=acc-login-verifying]')) ?? ''), 'its words');
    await shot(page, 'reconnect-verifying-desktop');
  }
  check(!(await page.isVisible('[data-testid=acc-login-failed]')), 'no failure shown');
  await page.waitForSelector('[data-testid=acc-login-done]', { timeout: 30000 });
  check(/Signal \(local bridge\) reconnected/.test((await page.textContent('[data-testid=acc-login-done]')) ?? ''), 'after the restart: "Signal (local bridge) reconnected."');
  // The card follows by itself (no reload, no refresh click).
  const back = await page.waitForSelector('[data-testid=acc-card][data-health=ok]:has-text("Signal")', { timeout: 15000 }).then(() => true, () => false);
  check(back, 'the Signal card connected again without a reload');
  // The card whose panel is open stays while it is (AccountsSpace): closed, it goes.
  await page.click('[data-testid=acc-login-close]');
  for (let i = 0; i < 60 && (await page.locator(MISSING).count()) > 0; i++) await page.waitForTimeout(250);
  check((await page.locator(MISSING).count()) === 0, 'the missing card gone without a reload');
  const ov2 = await overview(page);
  check(!ov2.accounts.some((a) => a.missing) && ov2.accounts.some((a) => a.network === 'Signal' && a.status === 'connected'), 'Signal connected, nothing missing');

  // ── Phone: lost again; the missing card and the QR step, then Cancel ──
  await hook('beeper/lose-signal');
  await page.waitForTimeout(CACHE_MS);
  const ctx = await s.browser.newContext({ viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 }, userAgent: UA, isMobile: true, hasTouch: true, locale: 'fr-FR', colorScheme: 'dark', storageState: await s.ctx.storageState() });
  const phone = await ctx.newPage();
  await phone.goto(`${BASE}/settings/ext/accounts/networks`);
  await phone.waitForSelector(MISSING, { timeout: 20000 });
  check(/Plus listé/.test((await phone.locator(SIGNAL).textContent()) ?? ''), 'phone: « Plus listé »');
  check((await overflowX(phone)) <= 0, 'phone: no horizontal overflow (missing card)');
  await phone.locator(SIGNAL).scrollIntoViewIfNeeded();
  await shot(phone, 'reconnect-missing-phone');
  await phone.locator(`${SIGNAL} [data-testid=acc-reconnect]`).click();
  await phone.waitForSelector('[data-testid=acc-login-qr]', { timeout: 20000 });
  check(/Appareils liés/.test((await phone.textContent('[data-testid=acc-login-hint]')) ?? ''), 'phone: the hint in French');
  check((await overflowX(phone)) <= 0, 'phone: no horizontal overflow (QR)');
  await phone.locator('[data-testid=acc-login]').scrollIntoViewIfNeeded();
  await shot(phone, 'reconnect-qr-phone');
  await phone.click('[data-testid=acc-login-close]');
  await phone.waitForTimeout(500);
  check((await hook('beeper/phone-scans')) === '1' && !(await overview(page)).accounts.some((a) => a.network === 'Signal' && a.status === 'connected'), 'Cancel: the wait ended, nothing signed in');

  // ── "Add a network…" (phone): the passkey first, the targets, Connect → a QR code; Cancel ──
  await phone.route('**/api/auth/stepup', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { leftMs: 0, methods: ['passkey'] } }) : r.continue()));
  await phone.click('[data-testid=acc-add-open]');
  await phone.waitForSelector('[data-testid=acc-add-stepup]', { timeout: 15000 });
  check(!(await phone.isVisible('[data-testid=acc-add-list]')), 'Add a network: the passkey before the list');
  await phone.unroute('**/api/auth/stepup');
  await phone.click('[data-testid=acc-add-close]');
  // From here the passkey window is short (1.5 s, asked again each time it ends), until it closes for good once the QR
  // code is shown: the code must stay, the login not be cancelled (the panel and its login both ask again).
  let windowOver = false;
  const cancels = [];
  phone.on('request', (r) => /\/api\/networks\/login\/[0-9a-f-]+\/cancel$/.test(r.url()) && cancels.push(r.url()));
  await phone.route('**/api/auth/stepup', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { leftMs: windowOver ? 0 : 1500, methods: ['passkey'] } }) : r.continue()));
  await phone.click('[data-testid=acc-add-open]');
  await phone.waitForSelector('[data-testid=acc-add-list]', { timeout: 15000 });
  const items = await phone.locator('[data-testid=acc-add-item]').evaluateAll((els) => els.map((e) => [e.dataset.target, !!e.querySelector('[data-testid=acc-add-connect]')]));
  check(items.some(([id, c]) => id === 'local-signal' && c), `Signal can be connected from here (${JSON.stringify(items)})`);
  check(items.some(([id, c]) => id === 'instagramgo' && !c) && /Dans l’application Beeper/.test((await phone.textContent('[data-testid=acc-add-item][data-target=instagramgo]')) ?? ''), 'Instagram (browser sign-in): « Dans l’application Beeper »');
  check((await overflowX(phone)) <= 0, 'phone: no horizontal overflow (add a network)');
  await phone.locator('[data-testid=acc-add]').scrollIntoViewIfNeeded();
  await shot(phone, 'reconnect-add-phone');
  await phone.click('[data-testid=acc-add-item][data-target=local-signal] [data-testid=acc-add-connect]');
  await phone.waitForSelector('[data-testid=acc-add] [data-testid=acc-login-qr]', { timeout: 20000 });
  step('Add a network → Signal: the QR code');
  windowOver = true;
  await phone.waitForTimeout(4000);
  check(await phone.isVisible('[data-testid=acc-add] [data-testid=acc-login-qr]'), 'the passkey window closed: the QR code still shown');
  check(!(await phone.isVisible('[data-testid=acc-add-stepup]')) && !(await phone.isVisible('[data-testid=acc-login-stepup]')), 'no passkey prompt over a code shown');
  check(cancels.length === 0, `the login not cancelled (${cancels.length})`);
  await phone.unroute('**/api/auth/stepup');
  await phone.click('[data-testid=acc-add] [data-testid=acc-login-close]');
  await phone.waitForTimeout(500);
  check((await hook('beeper/phone-scans')) === '1', 'Cancel ended the wait (nothing signed in)');
  await phone.click('[data-testid=acc-add-close]');
  // Desktop: the same list.
  await page.goto(`${BASE}/settings/ext/accounts/networks`);
  await page.click('[data-testid=acc-add-open]');
  await page.waitForSelector('[data-testid=acc-add-list]', { timeout: 15000 });
  await shot(page, 'reconnect-add-desktop');

  // Forget: the card goes.
  await phone.locator(`${SIGNAL} [data-testid=acc-forget]`).click();
  for (let i = 0; i < 60 && (await phone.locator(SIGNAL).count()) > 0; i++) await phone.waitForTimeout(250);
  check((await phone.locator(SIGNAL).count()) === 0, 'Forget: the card is gone');
  // Still gone a minute later, although beeper-server still has the lost account in mind (its login targets).
  await phone.waitForTimeout(CACHE_MS);
  await phone.reload();
  await phone.waitForSelector('[data-testid=acc-card]', { timeout: 15000 });
  check((await phone.locator(MISSING).count()) === 0, 'forgotten for good');
  check((await (await fetch(`${hooks}beeper/flows-asked`, { method: 'POST' })).text()) === '0', 'never GET …/login-flows');
  check(s.blocked.length === 0, `no write to a chat attempted (${s.blocked.join(', ') || 'none'})`);
  await s.browser.close();
  done(s.csp);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
