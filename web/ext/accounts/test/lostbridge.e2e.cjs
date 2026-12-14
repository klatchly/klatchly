// e2e-instance: alone R_BRIDGES=1 R_LOST=1
// A local bridge's account lost before Klatchly ever saw it listed (the situation right after the deploy that brings
// Reconnect): the fake Desktop API never lists the Signal account (R_LOST=1); only a chat on it, and the bridge with no
// account, tell the app it existed. The beeper connector reports it as a lost account of the local-signal target
// (LoginTarget.lostAccountIDs), which the accounts package shows as a missing card, with nothing written by hand;
// Settings → Beeper's ready screen lists the bridge too. Reconnect → passkey (the session's own) → QR → the phone
// scans → Signal back. Never GET …/login-flows. OFFLINE ONLY; its own instance.
// sh web/test/e2e/run-offline.sh ../../ext/accounts/test/lostbridge.e2e.cjs
const { BASE, check, step, open, enroll, shot, done } = require('../../../test/e2e/lib');

const OFFLINE = /localhost|127\.0\.0\.1/.test(BASE);
const hooks = (process.env.INJECT_URL || '').replace(/inject$/, '');
const hook = async (name) => (await fetch(`${hooks}${name}`, { method: 'POST' })).text();
const MISSING = '[data-testid=acc-card][data-status=missing]:has-text("Signal")';

(async () => {
  if (!OFFLINE || !hooks) {
    console.log('skipped: offline only (it changes the fake beeper-server)');
    return done();
  }
  const s = await open({ locale: 'en-US' });
  const { page } = s;
  await enroll(page);
  await page.setViewportSize({ width: 1440, height: 960 });

  // Settings → Beeper, ready: the local bridge that lost its account.
  await page.goto(`${BASE}/settings/ext/beeper/beeper`);
  await page.waitForSelector('[data-testid=beeper-lost-bridges]', { timeout: 20000 }).catch(() => {});
  check(/Signal \(local bridge\)/.test((await page.textContent('[data-testid=beeper-lost-bridges]').catch(() => '')) ?? ''), 'Settings → Beeper: "Signal (local bridge)" to reconnect');
  await shot(page, 'lostbridge-beeper-ready');
  await page.click('[data-testid=beeper-lost-reconnect]');
  await page.waitForSelector('[data-testid=acc-dashboard]', { timeout: 15000 });
  check(new URL(page.url()).pathname === '/settings/ext/accounts/networks', 'its link leads to Settings → Networks');

  // The missing card, from the connector's lost accounts alone.
  for (let i = 0; i < 16 && !(await page.isVisible(MISSING)); i++) {
    await page.waitForTimeout(5000);
    await page.click('[data-testid=acc-refresh]');
  }
  check(await page.isVisible(MISSING), 'a missing card for the Signal account never seen listed');
  const card = page.locator(MISSING);
  check(/Signal \(local bridge\)/.test((await card.textContent()) ?? ''), 'it names the local bridge');
  check((await page.locator('[data-testid=acc-card]:has-text("Signal")').count()) === 1, 'one card (deduped)');
  check(await card.locator('[data-testid=acc-reconnect]').isVisible() && (await card.locator('[data-testid=acc-forget]').isVisible()), 'Reconnect and Forget');
  await shot(page, 'lostbridge-missing-desktop');

  await card.locator('[data-testid=acc-reconnect]').click();
  await page.waitForSelector('[data-testid=acc-login-qr]', { timeout: 20000 });
  check((await hook('beeper/phone-scans')) === '1', 'the phone scans the code');
  await page.waitForSelector('[data-testid=acc-login-done]', { timeout: 15000 });
  step('Signal reconnected');
  await page.click('[data-testid=acc-login-close]');
  await page.waitForSelector('[data-testid=acc-card][data-health=ok]:has-text("Signal")', { timeout: 15000 });
  const ov = await page.evaluate(async () => (await fetch('/api/networks/overview')).json());
  check(!ov.accounts.some((a) => a.missing), 'no missing card left');
  check((await hook('beeper/flows-asked')) === '0', 'never GET …/login-flows');
  check(s.blocked.length === 0, `no write to a chat attempted (${s.blocked.join(', ') || 'none'})`);
  await s.browser.close();
  done(s.csp);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
