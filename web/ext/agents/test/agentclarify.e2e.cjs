// An agent's questions (agents 3.5, hermes 2.4: Hermes' clarify tool), on the hermes fake (ext/hermes/test/offline.mjs:
// « question de test » asks one question, « questions multiples de test » two in a row; they wait in the run's state,
// as in Hermes 0.22, and the reply quotes the answers). First the reply being answered stays on screen while the next
// turn runs (agents 3.4's fix: it used to vanish until the turn ended). Then: the card shows the question as Markdown
// (no skip hint), one button per choice, the suggested one highlighted (no "(Recommended)" label); still there after a
// reload; a tap answers it (Hermes gets the label), the card spent with the choice marked, the turn finishes quoting
// it. A multi-select: boxes ticked then Send (Hermes gets a JSON array), then an open question answered in its text
// field. "Other…" on a single choice: a text of one's own. Skip: an empty answer. The server refuses an answer that is
// not one the question offers. Phone width: no horizontal scroll. Screenshots light and dark.
// sh web/test/e2e/run-offline.sh ../../ext/agents/test/agentclarify.e2e.cjs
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
        return { status: r.status, json };
      },
      [method, path, body],
    );
  // Polled in the page (page.waitForFunction evaluates a string: refused by the app's CSP).
  const until = async (fn, arg, label, timeout = 15000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await page.evaluate(fn, arg).catch(() => false)) return;
      await page.waitForTimeout(150);
    }
    throw new Error(`timeout: ${label}`);
  };
  const answers = async () => (await (await fetch(`${hooks}calls`)).json()).hermesClarify ?? [];
  const say = async (text) => {
    await page.fill('[data-testid=agents-input]', text);
    await page.click('[data-testid=agents-send]');
  };
  const waiting = '[data-testid=agents-question][data-state=waiting]';
  /** The turn is over and its reply (quoting `words`) is in the history. */
  const replied = async (words, label) => {
    await until((w) => [...document.querySelectorAll('[data-testid=agents-assistant]')].some((e) => e.textContent.includes(w)), words, label, 30000);
    await page.waitForSelector('[data-testid=agents-send]', { timeout: 30000 });
  };
  const noHScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

  try {
    await enroll(page);
    if ((await page.evaluate(async () => (await fetch('/api/agents/agents')).status)) !== 200) {
      console.log('     skipped: no runtime keeps conversations in this build (no Agents space)');
      return done();
    }
    const made = await api('POST', '/agents/sessions', {});
    check(made.status === 200 || made.status === 201, `a new conversation (${made.status})`);
    const sid = made.json.session.id;
    await page.goto(`${BASE}/agents/${sid}`);
    await page.waitForSelector('[data-testid=agents-input]', { timeout: 15000 });

    // A first reply, then the next turn: that reply stays on screen while the new turn runs.
    await say('Réponds juste : premier');
    await replied('premier', 'the first reply');
    await say('Une question de test, stp');
    const first = () => [...document.querySelectorAll('[data-testid=agents-assistant]')].filter((e) => e.textContent.trim().startsWith('premier')).length;
    check((await page.evaluate(first)) === 1, 'the answered reply stays on screen during the new turn');
    await page.waitForSelector(waiting, { timeout: 20000 });
    check((await page.evaluate(first)) === 1, 'and while the question waits');

    // The card: the question's Markdown without the skip hint; a button per choice, the first suggested.
    const card = await page.$(waiting);
    check((await card.$$eval('strong', (els) => els.map((e) => e.textContent))).includes('devis'), 'the question rendered as Markdown');
    const cardText = await card.textContent();
    check(!/skip/i.test(cardText) && !/Recommended/i.test(cardText), 'no skip hint, no "(Recommended)" label');
    const choices = await page.$$eval(`${waiting} [data-testid=agents-question-choice]`, (els) => els.map((e) => [e.childNodes[0].textContent, e.classList.contains('recommended'), e.disabled]));
    check(
      JSON.stringify(choices) === JSON.stringify([['Dossier Clients', true, false], ['Archives', false, false], ['Corbeille', false, false]]),
      `three choices, the first suggested: ${JSON.stringify(choices)}`,
    );
    check((await page.textContent(`${waiting} .recommended .agents-choice-tag`)) === 'suggéré', 'the suggested one says so');
    check(await page.isVisible(`${waiting} [data-testid=agents-question-skip]`), 'a Skip button');
    check(await page.isVisible(`${waiting} [data-testid=agents-question-other]`), 'an "Other…" button');
    await shot(page, 'agentclarify');
    await page.emulateMedia({ colorScheme: 'dark' });
    await shot(page, 'agentclarify-dark');
    await page.emulateMedia({ colorScheme: 'light' });

    // After a reload, the run still waits: the card is back.
    await page.reload();
    await page.waitForSelector(waiting, { timeout: 15000 });
    step('after a reload: the question is still there');

    // The server takes only an answer the question offers.
    const run = (await api('GET', `/agents/sessions/${sid}/messages`)).json.run;
    const qid = await page.evaluate(async (key) => {
      const r = await fetch(`/api/agents/runs/${key}/events`);
      const reader = r.body.getReader();
      let buf = '';
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) return null;
        buf += new TextDecoder().decode(value);
        const m = /event: snapshot\ndata: (.*)\n/.exec(buf);
        if (m) {
          await reader.cancel();
          return JSON.parse(m[1]).questions[0].id;
        }
      }
    }, run);
    check(typeof qid === 'string', 'the question in the run\'s snapshot');
    for (const body of [{ id: qid, choices: ['Ailleurs'] }, { id: qid, choices: ['Archives', 'Corbeille'] }, { id: qid, text: '  ' }, { id: qid, text: 'x'.repeat(2001) }, { id: qid, skip: 'yes' }]) {
      const r = await api('POST', `/agents/runs/${run}/clarify`, body);
      check(r.status === 400, `refused: ${JSON.stringify(body).slice(0, 60)} (${r.status})`);
    }
    check((await api('POST', `/agents/runs/${run}/clarify`, { id: 'nope', skip: true })).status === 409, 'an unknown question: 409');
    check((await answers()).length === 0, 'nothing reached Hermes');

    // One tap answers it.
    await page.click(`${waiting} [data-testid=agents-question-choice]:has-text("Archives")`);
    await page.waitForSelector('[data-testid=agents-question][data-state=answered]', { timeout: 10000 }).catch(() => null);
    await replied('Noté : Archives', 'the reply quotes the choice');
    check((await answers()).at(-1)?.answer === 'Archives', `Hermes got the label: ${JSON.stringify((await answers()).at(-1))}`);
    step('a tap answered it; the turn finished with the answer');

    // A multi-select (boxes, then Send), then an open question (its text field, at once).
    await say('Des questions multiples de test');
    await page.waitForSelector(waiting, { timeout: 20000 });
    const boxes = await page.$$(`${waiting} [data-testid=agents-question-choice] input[type=checkbox]`);
    check(boxes.length === 3, `three boxes (${boxes.length})`);
    check(await page.$eval(`${waiting} [data-testid=agents-question-send]`, (e) => e.disabled), 'Send disabled until a box is ticked');
    await page.click(`${waiting} [data-testid=agents-question-choice]:has-text("Texte brut")`);
    await page.click(`${waiting} [data-testid=agents-question-choice]:has-text("PDF")`);
    await shot(page, 'agentclarify-multi');
    await page.click(`${waiting} [data-testid=agents-question-send]`);
    await until(() => document.querySelectorAll('[data-testid=agents-question][data-state=answered]').length === 1, null, 'the multi-select answered');
    const marked = await page.$$eval('[data-testid=agents-question][data-state=answered] [data-testid=agents-question-choice]', (els) => els.map((e) => [e.textContent.replace(/\s+/g, ' ').trim(), e.disabled]));
    check(JSON.stringify(marked) === JSON.stringify([['✓ PDF', true], ['Word', true], ['✓ Texte brut', true]]), `the choices marked, none usable: ${JSON.stringify(marked)}`);
    check((await answers()).at(-1)?.answer === '["PDF","Texte brut"]', `Hermes got a JSON array: ${(await answers()).at(-1)?.answer}`);
    await until(() => !!document.querySelector('[data-testid=agents-question][data-state=waiting] [data-testid=agents-question-text]'), null, 'the open question, its text field shown');
    check((await page.$$(`${waiting} [data-testid=agents-question-choice]`)).length === 0, 'an open question: no choices');
    await page.fill(`${waiting} [data-testid=agents-question-text]`, 'Merci beaucoup');
    await page.click(`${waiting} [data-testid=agents-question-send]`);
    await replied('Noté : PDF + Texte brut ; Merci beaucoup', 'the reply quotes both answers');
    step('a multi-select and an open question answered in one turn');

    // "Other…": an answer of one's own to a single choice.
    await say('Encore une question de test');
    await page.waitForSelector(waiting, { timeout: 20000 });
    await page.click(`${waiting} [data-testid=agents-question-other]`);
    await page.fill(`${waiting} [data-testid=agents-question-text]`, 'Dans « Divers »');
    await page.press(`${waiting} [data-testid=agents-question-text]`, 'Enter');
    await replied('Noté : Dans « Divers »', 'the reply quotes the text');
    check((await answers()).at(-1)?.answer === 'Dans « Divers »', 'Hermes got the text');

    // Phone width while a question waits, then Skip.
    await say('Dernière question de test');
    await page.waitForSelector(waiting, { timeout: 20000 });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    check(await noHScroll(), 'phone: no horizontal scroll');
    check(await page.isVisible(`${waiting} [data-testid=agents-question-skip]`), 'phone: Skip within reach');
    await shot(page, 'agentclarify-phone');
    await page.click(`${waiting} [data-testid=agents-question-skip]`);
    await replied('Noté : passée', 'a skipped question');
    check((await answers()).at(-1)?.answer === '', 'Hermes got an empty answer (skip)');
    check(await noHScroll(), 'phone: no horizontal scroll after the turn');
    check(s.blocked.length === 0, `no write to a real chat (${s.blocked.join(', ') || 'none'})`);
  } catch (e) {
    console.log('FAIL exception', e);
    check(false, 'exception');
    await shot(page, 'agentclarify-error').catch(() => {});
  } finally {
    await s.browser.close();
  }
  done(s.csp);
})();
