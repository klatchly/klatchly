// Pairing a mobile app (server/pairing.ts, Settings → Général → Connexion → App mobile): "Pair a phone" shows a
// QR code of a one-time klatchly://pair link with its countdown; the app's exchange (done here from the script, as
// the app would: POST /api/pair with an Origin header of this site) opens a session that every route takes; the page
// then says the app is paired and lists it among the devices; signed out from there, its session is gone.
// Writes: one paired device, signed out at the end. sh web/test/e2e/run-offline.sh pairing.e2e.js
const { BASE, check, open, enroll, logout, shot, done } = require('./lib');

(async () => {
  const s = await open({ locale: 'fr-FR' });
  const { page } = s;
  await enroll(page);
  await page.goto(`${BASE}/settings/general`);
  await page.click('.pane-chat [data-testid=signin-change]', { timeout: 15000 });
  await page.waitForSelector('.pane-chat [data-testid=signin-mobile]', { timeout: 8000 });
  check(await page.isVisible('[data-testid=signin-pair-start]'), 'App mobile: "Jumeler un téléphone"');

  // The link behind the QR code, as the app reads it (the page never shows it as text): from the page's answer.
  const [made] = await Promise.all([page.waitForResponse((r) => r.url().endsWith('/api/auth/pair') && r.request().method() === 'POST'), page.click('[data-testid=signin-pair-start]')]);
  const link = (await made.json()).link;
  await page.waitForSelector('[data-testid=signin-pair-qr]', { timeout: 8000 });
  const shown = await page.evaluate(() => {
    const img = document.querySelector('[data-testid=signin-pair-qr]');
    return { loaded: img.complete && img.naturalWidth > 100, text: document.querySelector('[data-testid=signin-pair]').innerText };
  });
  check(shown.loaded && /encore [0-9]:[0-9]{2}/.test(shown.text), `the QR code and its countdown (${shown.text.replace(/\s+/g, ' ')})`);
  await shot(page, 'pairing-qr');

  check(!shown.text.includes('klatchly://'), 'the link is not shown as text');
  const u = new URL(link.replace('klatchly://', 'https://x/'));
  check(link.startsWith('klatchly://pair?') && u.searchParams.get('server') === BASE && /^[A-Za-z0-9_-]{43}$/.test(u.searchParams.get('code') ?? ''), 'a klatchly://pair link to this server, with a one-time code');

  // The app's exchange (from outside the page: no cookie), then a call with its own session.
  const traded = await fetch(`${BASE}/api/pair`, { method: 'POST', headers: { origin: BASE, 'content-type': 'application/json' }, body: JSON.stringify({ code: u.searchParams.get('code'), name: 'iPhone test', platform: 'ios' }) });
  const got = await traded.json();
  check(traded.status === 200 && /^[A-Za-z0-9_-]{43}$/.test(got.session ?? ''), `the code traded for a session (${traded.status})`);
  const cookie = `${got.cookie}=${got.session}`;
  const chats = await fetch(`${BASE}/api/chats?limit=5`, { headers: { cookie }, redirect: 'manual' });
  check(chats.status === 200, `the app's session reads the chats (${chats.status})`);
  const again = await fetch(`${BASE}/api/pair`, { method: 'POST', headers: { origin: BASE, 'content-type': 'application/json' }, body: JSON.stringify({ code: u.searchParams.get('code') }) });
  check(again.status === 400, 'the code works once');

  await page.waitForSelector('[data-testid=signin-paired]', { timeout: 10000 }).catch(() => {});
  const pairedText = (await page.textContent('[data-testid=signin-paired]').catch(() => '')) ?? '';
  check(pairedText.includes('iPhone test · app · iOS'), `the page names the device just paired, the QR gone ("${pairedText}")`);
  const device = page.locator('[data-testid=signin-device]', { hasText: 'iPhone test · app · iOS' });
  check((await device.count()) === 1, 'listed among the connected devices');
  await shot(page, 'pairing-done');

  // Signed out from here: its session is gone.
  await device.locator('[data-testid=signin-device-signout]').click();
  await page.click('[data-testid=signin-ask-ok]');
  await page.waitForTimeout(800);
  const after = await fetch(`${BASE}/api/chats?limit=5`, { headers: { cookie }, redirect: 'manual' });
  check(after.status === 302, `signed out from Settings: the app's session no longer opens anything (${after.status})`);

  check(s.csp.length === 0, `no CSP violations (${s.csp.length})`);
  await logout(page);
  await s.browser.close();
  done(s.csp);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
