// A message an agent posts with buttons and files (agents 3.3, hermes 2.3), from the hermes fake
// (ext/hermes/test/offline.mjs, POST /__inject/hermes-inbound: into "Rappels", priority quiet, two buttons, a PNG and
// a PDF). Shown once with its Markdown, the picture decoded in place, the PDF as a chip (served as a download,
// nosniff); one tap sends that button's reply as the user's message (a turn of the same conversation), the
// buttons then show the choice and take no other tap, after a reload too, and the server refuses a second one.
// Phone width: no horizontal scroll. Screenshots light and dark.
// sh web/test/e2e/run-offline.sh ../../ext/agents/test/agentinbound.e2e.cjs
const { BASE, check, step, open, enroll, shot, done } = require('../../../test/e2e/lib');

const injectURL = process.env.INJECT_URL;
const hooks = injectURL && injectURL.replace(/inject$/, '');

(async () => {
  if (!hooks) {
    console.log('     offline only (no INJECT_URL): skipped');
    return done([]);
  }
  const s = await open({ locale: 'fr-FR' });
  const { page } = s;
  await s.ctx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'onLine', { get: () => true }));
  const api = (method, path, body) =>
    page.evaluate(
      async ([m, p, b]) => {
        const r = await fetch(`/api${p}`, { method: m, headers: b ? { 'content-type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
        let json = null;
        try {
          json = await r.json();
        } catch {
          /* empty */
        }
        return { status: r.status, json, type: r.headers.get('content-type'), disposition: r.headers.get('content-disposition'), nosniff: r.headers.get('x-content-type-options') };
      },
      [method, path, body],
    );
  // Polled in the page (page.waitForFunction evaluates a string: refused by the app's CSP).
  const until = async (fn, arg, label, timeout = 10000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await page.evaluate(fn, arg).catch(() => false)) return;
      await page.waitForTimeout(150);
    }
    throw new Error(`timeout: ${label}`);
  };
  const hook = (name, body = '') => fetch(`${hooks}${name}`, { method: 'POST', body });
  const answers = async () => (await (await fetch(`${hooks}calls`)).json()).hermesInbound ?? [];

  try {
    await enroll(page);
    if ((await page.evaluate(async () => (await fetch('/api/agents/agents')).status)) !== 200) {
      console.log('     skipped: no runtime keeps conversations in this build (no Agents space)');
      return done();
    }
    await hook('inject/hermes-inbound');
    const posted = (await answers()).at(-1);
    check(posted && posted.ok === true && typeof posted.session_id === 'string', `the listener took it: ${JSON.stringify(posted)}`);
    const sid = posted.session_id;
    const listed = (await api('GET', '/agents/sessions')).json.sessions.find((x) => x.id === sid);
    check(listed && listed.title === 'Rappels' && listed.unread >= 1, 'it landed in « Rappels », unread');

    await page.goto(`${BASE}/agents/${sid}`);
    await page.waitForSelector('[data-testid=agents-actions]', { timeout: 15000 });
    const msg = '[data-testid=agents-inbound]:has([data-testid=agents-actions])';
    check((await page.$$(msg)).length === 1, 'the message shows once');
    check((await page.$eval(`${msg} strong`, (e) => e.textContent)) === 'devis', 'its Markdown rendered');
    const labels = await page.$$eval(`${msg} [data-testid=agents-action]`, (els) => els.map((e) => [e.textContent, e.disabled]));
    check(JSON.stringify(labels) === JSON.stringify([['Oui', false], ['Plus tard', false]]), `two buttons, usable: ${JSON.stringify(labels)}`);
    await until(() => [...document.querySelectorAll('[data-testid=agents-file-img] img')].some((i) => i.complete && i.naturalWidth > 0), null, 'picture decoded');
    step('the picture shows in place');
    const chip = await page.$(`${msg} [data-testid=agents-file-chip]`);
    check(!!chip && (await chip.textContent()).includes('facture.pdf'), 'the PDF as a chip with its name');
    const pdfPath = new URL(await chip.getAttribute('href'), BASE).pathname.replace(/^\/api/, '');
    const pdf = await api('GET', pdfPath);
    check(
      pdf.status === 200 && pdf.type === 'application/pdf' && /^attachment; filename="facture.pdf"/.test(pdf.disposition || '') && pdf.nosniff === 'nosniff',
      `the PDF served as itself, as a download (${pdf.status} ${pdf.type} ${pdf.disposition})`,
    );
    check((await api('GET', '/agents/files/0123456789abcdef0123456789abcdef')).status === 404, 'an unknown file: 404');
    await shot(page, 'agentinbound');
    await page.emulateMedia({ colorScheme: 'dark' });
    await shot(page, 'agentinbound-dark');
    await page.emulateMedia({ colorScheme: 'light' });

    // One tap: its reply as the user's message, a turn of this conversation; the choice shown, the buttons spent.
    await page.click(`${msg} [data-testid=agents-action]:has-text("Plus tard")`);
    await page.waitForSelector(`${msg} [data-testid=agents-action].chosen`, { timeout: 8000 });
    await until(() => [...document.querySelectorAll('[data-testid=agents-user], [data-testid=agents-pending]')].some((e) => e.textContent.includes('Rappelle-moi ce soir')), null, 'the reply as the user\'s message');
    step('the reply shows as sent');
    const after = await page.$$eval(`${msg} [data-testid=agents-action]`, (els) => els.map((e) => [e.textContent.trim(), e.disabled, e.getAttribute('aria-pressed')]));
    check(JSON.stringify(after) === JSON.stringify([['Oui', true, 'false'], ['✓ Plus tard', true, 'true']]), `the choice marked, none usable: ${JSON.stringify(after)}`);
    await page.waitForSelector('[data-testid=agents-send]', { timeout: 60000 });
    await until(() => document.querySelectorAll('[data-testid=agents-assistant]').length > 0, null, 'the agent answered', 60000);
    const itemId = (await api('GET', `/agents/sessions/${sid}/messages`)).json.items.find((i) => i.kind === 'inbound' && i.actions)?.id.replace(/^in-/, '');
    const again = await api('POST', `/agents/inbound/${itemId}/action`, { index: 0 });
    check(again.status === 409 && again.json?.error === 'used' && again.json?.chosen === 1, `a second tap is refused (${again.status} ${JSON.stringify(again.json)})`);
    await page.reload();
    await page.waitForSelector(`${msg} [data-testid=agents-action].chosen`, { timeout: 15000 });
    check((await page.textContent(`${msg} [data-testid=agents-action].chosen`)).includes('Plus tard'), 'after a reload: still chosen');
    const users = await page.$$eval('[data-testid=agents-user]', (els) => els.filter((e) => /\[Klatchly delivery\]/.test(e.textContent)).length);
    check(users === 0, 'the plugin\'s mirrored copy stays hidden');
    await shot(page, 'agentinbound-chosen');

    // Phone width: no horizontal scroll, the buttons wrap.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    check(!overflow, 'phone: no horizontal scroll');
    await shot(page, 'agentinbound-phone');
    check(s.blocked.length === 0, `no write to a real chat (${s.blocked.join(', ') || 'none'})`);
  } catch (e) {
    console.log('FAIL exception', e);
    check(false, 'exception');
    await shot(page, 'agentinbound-error').catch(() => {});
  } finally {
    await s.browser.close();
  }
  done(s.csp);
})();
