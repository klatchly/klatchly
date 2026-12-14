// e2e-instance: alone
// beeper-server signed out, and back, from a phone (Settings → Beeper, beeper 1.3): the fake Desktop API loses its
// session (POST /__beeper/signout); the banner over the chat list says so and leads to Settings → Beeper; the stepper
// signs it in again (e-mail, then the code: a numeric one-time-code field), asks the other device to verify, shows the
// seven emojis in rows of 4 and 3 with their names, "They match", then Syncing and Ready; the banner goes. OFFLINE
// ONLY: it signs the fake beeper-server out (never run it against a real one). Its own instance (the sign-in changes
// the instance's token for the scripts after it).
// sh web/test/e2e/run-offline.sh ../../ext/beeper/test/setup.e2e.cjs
const { BASE, check, step, open, enroll, shot, done } = require('../../../test/e2e/lib');

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';
const OFFLINE = /localhost|127\.0\.0\.1/.test(BASE);
const hooks = (process.env.INJECT_URL || '').replace(/inject$/, '');
const hook = (name) => fetch(`${hooks}${name}`, { method: 'POST' });
const overflowX = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

(async () => {
  if (!OFFLINE || !hooks) {
    console.log('skipped: offline only (it signs the fake beeper-server out)');
    return done();
  }
  const s = await open({ locale: 'en-US' });
  await enroll(s.page);
  const ctx = await s.browser.newContext({
    viewport: { width: 390, height: 844 },
    screen: { width: 390, height: 844 },
    userAgent: UA,
    isMobile: true,
    hasTouch: true,
    locale: 'en-US',
    storageState: await s.ctx.storageState(),
  });
  const page = await ctx.newPage();
  const csp = [];
  page.on('console', (m) => /Content Security Policy/.test(m.text()) && csp.push(m.text()));
  await page.goto(`${BASE}/`);
  await page.waitForSelector('[data-testid=chat-row]', { timeout: 30000 });
  check(!(await page.isVisible('[data-testid=beeper-banner]')), 'no banner while beeper-server is ready');

  // ── beeper-server loses its session ──
  await hook('beeper/signout');
  step('signed out');
  const banner = '[data-testid=beeper-banner][data-state=signed-out]';
  let seen = await page.waitForSelector(banner, { timeout: 12000 }).then(() => true, () => false);
  if (!seen) {
    // The status frame may have gone out while the browser's socket was reconnecting: the next load asks.
    await page.reload();
    seen = await page.waitForSelector(banner, { timeout: 15000 }).then(() => true, () => false);
  }
  check(seen, 'the banner says beeper-server is signed out');
  check(await page.isVisible('[data-testid=open-settings] [data-testid=settings-attention]'), 'a dot on the Settings button');
  check((await overflowX(page)) <= 0, 'phone: no horizontal overflow (banner)');
  await shot(page, 'beeper-setup-banner');
  await page.click('[data-testid=beeper-banner-fix]');
  await page.waitForSelector('[data-testid=beeper-setup][data-state=signed-out]', { timeout: 15000 });
  check(new URL(page.url()).pathname === '/settings/ext/beeper/beeper', 'Fix opens Settings → Beeper');
  check(((await page.textContent('[data-testid=beeper-steps] [aria-current=step]')) ?? '').includes('Sign in'), 'the stepper is on Sign in');
  check(((await page.textContent('[data-testid=beeper-expected]')) ?? '').includes('@sam:beeper.local'), 'the expected account is shown');
  check(!(await page.isVisible('[data-testid=beeper-stepup]')), 'a fresh sign-in: no step-up asked');

  // ── Sign in: e-mail, then the code ──
  await page.click('[data-testid=beeper-signin-start]');
  await page.waitForSelector('[data-testid=beeper-signin-email]', { timeout: 10000 });
  await page.fill('[data-testid=beeper-signin-email]', 'sam@example.com');
  await page.click('[data-testid=beeper-signin-send]');
  const code = page.locator('[data-testid=beeper-signin-code]');
  await code.waitFor({ timeout: 10000 });
  check((await code.getAttribute('inputmode')) === 'numeric' && (await code.getAttribute('autocomplete')) === 'one-time-code', 'the code field: numeric, one-time-code');
  check(((await page.textContent('[data-testid=beeper-signin]')) ?? '').includes('s***@example.com'), 'the address shown masked');
  await shot(page, 'beeper-setup-code');
  await code.fill('123456');
  await page.click('[data-testid=beeper-signin-confirm]');
  await page.waitForSelector('[data-testid=beeper-setup][data-state=needs-verification]', { timeout: 15000 });
  check(((await page.textContent('[data-testid=beeper-steps] [aria-current=step]')) ?? '').includes('Verify'), 'signed in: the stepper is on Verify');
  check(((await page.textContent('[data-testid=beeper-fact-token]')) ?? '').includes('Saved by Klatchly'), 'the token in use: the data volume');

  // ── Verify with another device ──
  await page.click('[data-testid=beeper-verify-another]');
  await page.waitForSelector('[data-testid=beeper-verify-waiting]', { timeout: 10000 });
  check(true, 'waiting for the other device');
  await hook('beeper/phone-accepts');
  await page.waitForSelector('[data-testid=beeper-sas-emoji]', { timeout: 10000 });
  const emojis = page.locator('[data-testid=beeper-sas-emoji]');
  check((await emojis.count()) === 7, `seven emojis (${await emojis.count()})`);
  check(((await emojis.first().textContent()) ?? '').includes('Dog'), 'each with its name');
  const ys = await emojis.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
  check(ys.slice(0, 4).every((y) => y === ys[0]) && ys.slice(4).every((y) => y === ys[4]) && ys[4] > ys[0], `rows of 4 and 3 (${ys.join(',')})`);
  check((await overflowX(page)) <= 0, 'phone: no horizontal overflow (emojis)');
  await shot(page, 'beeper-setup-emojis');
  await page.click('[data-testid=beeper-sas-toggle]');
  check(((await page.textContent('[data-testid=beeper-sas-decimals]')) ?? '').includes('1234'), 'numbers instead');
  await page.click('[data-testid=beeper-sas-match]');

  // ── Syncing, then Ready ──
  const ready = await page.waitForSelector('[data-testid=beeper-setup][data-state=ready]', { timeout: 20000 }).then(() => true, () => false);
  check(ready, 'syncing, then ready');
  check(((await page.textContent('[data-testid=beeper-steps] [aria-current=step]')) ?? '').includes('Ready'), 'the stepper is on Ready');
  await shot(page, 'beeper-setup-ready');
  await page.goto(`${BASE}/`);
  await page.waitForSelector('[data-testid=chat-row]', { timeout: 30000 });
  await page.waitForTimeout(800);
  check(!(await page.isVisible('[data-testid=beeper-banner]')), 'the banner is gone');
  check(s.blocked.length === 0, `no write to a chat attempted (${s.blocked.join(', ') || 'none'})`);
  await s.browser.close();
  done([...s.csp, ...csp]);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
