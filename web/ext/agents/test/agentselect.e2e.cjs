// Several conversations at once (agents 3.6, hermes 2.5: capability archive), on the hermes fake
// (ext/hermes/test/offline.mjs). Five conversations made for the script; Select (header button) turns the rows into
// checkboxes: nothing selected, Archive and Delete disabled; a Telegram conversation (read-only here) cannot be
// selected; three selected and archived: gone from the list at once, one PATCH {"archived": true} each upstream, a
// toast with the count, the selection left; Escape leaves it too; selecting clears the search it hides; Select from a
// row's menu (right click) starts with that row; two deleted after a confirmation naming the count (cancelled first:
// nothing sent); Select all takes the visible rows. Phone width: a long press opens the menu, its Select; the action
// bar at the bottom, 44 px targets, no horizontal scroll. Screenshots light, dark and phone.
// sh web/test/e2e/run-offline.sh ../../ext/agents/test/agentselect.e2e.cjs
const { BASE, check, step, open, enroll, shot, done } = require('../../../test/e2e/lib');

const injectURL = process.env.INJECT_URL;
const hooks = injectURL && injectURL.replace(/inject$/, '');

/** Synthetic touches on an element (Chromium with hasTouch): a long press. */
async function longPress(page, sel, holdMs = 650) {
  await page.evaluate(
    async ([sel, holdMs]) => {
      const el = document.querySelector(sel);
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const mk = () => new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
      const fire = (type) => el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [mk()], changedTouches: [mk()] }));
      fire('touchstart');
      await new Promise((res) => setTimeout(res, holdMs));
      fire('touchend');
    },
    [sel, holdMs],
  );
}

(async () => {
  if (!hooks) {
    console.log('     offline only (no INJECT_URL): skipped');
    return done([]);
  }
  const s = await open({ locale: 'fr-FR' });
  const { page } = s;
  const online = () => Object.defineProperty(Navigator.prototype, 'onLine', { get: () => true });
  await s.ctx.addInitScript(online);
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
        return { status: r.status, json };
      },
      [method, path, body],
    );
  const archives = async () => (await (await fetch(`${hooks}calls`)).json()).hermesArchives ?? [];
  const row = (id) => `[data-testid=agent-conv-row][data-session-id="${id}"]`;
  const listed = async () => ((await api('GET', '/agents/sessions')).json.sessions ?? []).map((x) => x.id);
  const count = () => page.textContent('[data-testid=agents-select-count]');
  const noHScroll = (p) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  const writes = [];
  page.on('request', (r) => {
    if (r.method() !== 'GET' && /\/api\/agents\/sessions\/bulk$/.test(r.url())) writes.push(r.postDataJSON());
  });

  try {
    await enroll(page);
    if ((await page.evaluate(async () => (await fetch('/api/agents/agents')).status)) !== 200) {
      console.log('     skipped: no runtime keeps conversations in this build (no Agents space)');
      return done();
    }
    const agents = (await api('GET', '/agents/agents')).json.agents;
    check(agents.find((a) => a.name === 'default')?.features.archive === true, 'the hermes runtime can archive (feature archive)');
    // Five conversations of the script's own, titled so they are told apart.
    const ids = [];
    for (let i = 1; i <= 5; i++) {
      const { json } = await api('POST', '/agents/sessions', { agent: 'default' });
      ids.push(json.session.id);
      await api('PATCH', `/agents/sessions/${json.session.id}`, { title: `Sélection ${i}` });
    }
    const all = (await api('GET', '/agents/sessions')).json.sessions;
    const tg = all.find((x) => x.readOnly && x.source === 'telegram');
    check(!!tg, 'a Telegram conversation is listed (read-only)');

    await page.goto(`${BASE}/agents`);
    await page.waitForSelector(row(ids[0]));
    step('select: from the header');
    await page.click('[data-testid=agents-select]');
    await page.waitForSelector('[data-testid=agents-bulk-bar]');
    check((await count()).includes('Aucune'), 'nothing selected at first');
    check(await page.isDisabled('[data-testid=agents-bulk-archive]'), 'Archive disabled while nothing is selected');
    check(await page.isDisabled('[data-testid=agents-bulk-delete]'), 'Delete disabled while nothing is selected');
    check(!(await page.isVisible('[data-testid=agents-search]')), 'the search row gives way to the count');
    // Read-only: not selectable.
    await page.click(row(tg.id), { force: true });
    check((await page.getAttribute(row(tg.id), 'aria-checked')) === 'false', 'a Telegram conversation cannot be selected');
    check((await page.getAttribute(row(tg.id), 'aria-disabled')) === 'true', '… and says so (aria-disabled)');
    check(new URL(page.url()).pathname === '/agents', 'a tap while selecting opens nothing');
    // Three selected (one with the keyboard), archived.
    await page.click(row(ids[0]));
    await page.click(row(ids[1]));
    await page.focus(row(ids[2]));
    await page.keyboard.press('Space');
    check((await count()).includes('3'), `3 selected (${await count()})`);
    check((await page.getAttribute(row(ids[2]), 'aria-checked')) === 'true', 'Space toggles the focused row');
    await page.emulateMedia({ colorScheme: 'light' });
    await shot(page, 'agentselect-desktop');
    await page.emulateMedia({ colorScheme: 'dark' });
    await shot(page, 'agentselect-desktop-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.click('[data-testid=agents-bulk-archive]');
    await page.waitForSelector(row(ids[0]), { state: 'detached', timeout: 8000 });
    check(!(await page.$(row(ids[1]))) && !(await page.$(row(ids[2]))), 'the three archived rows leave the list');
    const toast = await page.waitForSelector('[data-testid=toast]', { timeout: 5000 }).then((e) => e.textContent(), () => '');
    check(/3 archivées/.test(toast), `toast: ${toast}`);
    check(!(await page.isVisible('[data-testid=agents-bulk-bar]')), 'all done: the selection is left');
    const up = await archives();
    check(up.length === 3 && ids.slice(0, 3).every((id) => up.some((a) => a.id === id && a.archived === true)), `one archive upstream each (${up.length})`);
    const now = await listed();
    check(!ids.slice(0, 3).some((id) => now.includes(id)) && now.includes(ids[3]), 'the server lists them no more');

    step('Escape leaves the selection');
    await page.click('[data-testid=agents-select]');
    await page.waitForSelector('[data-testid=agents-bulk-bar]');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid=agents-bulk-bar]', { state: 'detached', timeout: 3000 });
    check(true, 'Escape: the selection is left');

    step('selecting drops the search it hides');
    await page.fill('[data-testid=agents-search]', 'Sélection 4');
    await page.waitForSelector(row(ids[4]), { state: 'detached', timeout: 3000 });
    await page.click('[data-testid=agents-select]');
    await page.waitForSelector('[data-testid=agents-bulk-bar]');
    await page.waitForSelector(row(ids[4]), { timeout: 3000 });
    check(true, 'the hidden query no longer narrows the list');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid=agents-bulk-bar]', { state: 'detached', timeout: 3000 });
    check((await page.inputValue('[data-testid=agents-search]')) === '', 'the search field is empty afterwards');

    step('select from a row\'s menu; delete two with a confirmation');
    await page.click(row(ids[3]), { button: 'right' });
    await page.click('[data-testid=agents-menu-select]');
    await page.waitForSelector('[data-testid=agents-bulk-bar]');
    check((await page.getAttribute(row(ids[3]), 'aria-checked')) === 'true', 'Select from the menu starts with that row');
    await page.click(row(ids[4]));
    await page.click('[data-testid=agents-bulk-delete]');
    await page.waitForSelector('[data-testid=agents-confirm-bulk-delete]');
    const asked = await page.textContent('[data-testid=agents-confirm-bulk-delete]');
    check(/2 conversations/.test(asked), `the confirmation names the count (${asked.trim().slice(0, 80)})`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid=agents-confirm-bulk-delete]', { state: 'detached' });
    check(writes.filter((w) => w.action === 'delete').length === 0, 'cancelled: nothing sent');
    check(await page.isVisible('[data-testid=agents-bulk-bar]'), 'cancelled: still selecting');
    await page.click('[data-testid=agents-bulk-delete]');
    await page.click('[data-testid=agents-confirm-bulk-delete-yes]');
    await page.waitForSelector(row(ids[3]), { state: 'detached', timeout: 8000 });
    check(!(await page.$(row(ids[4]))), 'both deleted rows leave the list');
    const after = await listed();
    check(!after.includes(ids[3]) && !after.includes(ids[4]), 'the server has them no more');
    check(writes.some((w) => w.action === 'delete' && w.ids.length === 2), 'one bulk call for the two');

    step('select all: the visible rows that can be');
    await page.click('[data-testid=agents-select]');
    await page.click('[data-testid=agents-select-all]');
    const selectable = await page.$$eval('[data-testid=agent-conv-row][role=checkbox]:not([aria-disabled=true])', (els) => els.length);
    const checked = await page.$$eval('[data-testid=agent-conv-row][aria-checked=true]', (els) => els.length);
    check(selectable > 0 && checked === selectable, `select all: ${checked} of ${selectable}`);
    check((await page.getAttribute(row(tg.id), 'aria-checked')) === 'false', 'select all leaves the read-only ones out');
    check((await page.textContent('[data-testid=agents-select-all]')).includes('désélectionner'), 'then: deselect all');
    await page.click('[data-testid=agents-bulk-cancel]');
    await page.waitForSelector('[data-testid=agents-bulk-bar]', { state: 'detached' });
    check(writes.length === 2, `nothing else sent (${writes.length} bulk calls)`);
  } catch (e) {
    console.log('FAIL exception:', e && e.stack);
    check(false, 'no exception');
  }

  step('phone: long press, Select, the action bar at the bottom');
  const ctx = await s.browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'fr-FR', storageState: await s.ctx.storageState() });
  await ctx.addInitScript(online);
  await ctx.addInitScript(() => localStorage.setItem('lang', 'fr'));
  const mp = await ctx.newPage();
  try {
    await mp.goto(`${BASE}/agents`);
    const own = '[data-testid=agent-conv-row][data-source=klatchly]';
    await mp.waitForSelector(own);
    const first = await mp.$eval(own, (e) => e.dataset.sessionId);
    const sel = `[data-testid=agent-conv-row][data-session-id="${first}"]`;
    await longPress(mp, sel);
    await mp.waitForSelector('[data-testid=agents-menu-select]', { timeout: 5000 });
    await mp.tap('[data-testid=agents-menu-select]');
    await mp.waitForSelector('[data-testid=agents-bulk-bar]');
    check((await mp.getAttribute(sel, 'aria-checked')) === 'true', 'phone: the long-pressed row is selected');
    const bar = await mp.$eval('[data-testid=agents-bulk-bar]', (e) => {
      const r = e.getBoundingClientRect();
      return { bottom: r.bottom, h: window.innerHeight, buttons: [...e.querySelectorAll('button')].map((b) => b.getBoundingClientRect().height) };
    });
    check(Math.abs(bar.bottom - bar.h) <= 2, `phone: the action bar at the bottom (${Math.round(bar.bottom)} / ${bar.h})`);
    check(bar.buttons.every((h) => h >= 44), `phone: 44 px targets (${bar.buttons.map(Math.round).join(', ')})`);
    const allH = await mp.$eval('[data-testid=agents-select-all]', (e) => e.getBoundingClientRect().height);
    check(allH >= 44, `phone: « Tout sélectionner » 44 px (${Math.round(allH)})`);
    check(await noHScroll(mp), 'phone: no horizontal scroll while selecting');
    await shot(mp, 'agentselect-phone');
    await mp.emulateMedia({ colorScheme: 'dark' });
    await shot(mp, 'agentselect-phone-dark');
    await mp.emulateMedia({ colorScheme: 'light' });
    await mp.tap('[data-testid=agents-bulk-cancel]');
    await mp.waitForSelector('[data-testid=agents-bulk-bar]', { state: 'detached' });
  } catch (e) {
    console.log('FAIL exception (phone):', e && e.stack);
    check(false, 'no exception on the phone');
  } finally {
    await ctx.close();
  }
  check(s.csp.length === 0, `no CSP violations (${s.csp.length})`);
  await s.browser.close();
  done(s.csp);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
