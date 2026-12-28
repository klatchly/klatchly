// MCP for agents: Settings → Agents (MCP) shows the endpoint, a profile is made (the send warning appears when
// sending is ticked), an OAuth client registers and goes through the consent page (/mcp?…: client name, profile
// picked, Allow), the code is traded for tokens with PKCE, the agent lists only its view over MCP, the connection
// shows in Settings and is revoked, the profile deleted. Then one address per profile: a profile made with its own
// address (shown with a Copy button), a consent at that address shows the profile fixed and the connection answers
// there; an address made up for a new connector makes the profile at the consent page (its rules editor, Create and
// allow), and MCP answers at that address; a connection of one profile is refused at another's address. Last, the
// generic consent makes a new profile itself ("New profile…", one chat, Create and allow): MCP sees that chat only.
// Nothing is ever sent to a chat (no profile has send).
// sh web/test/e2e/run-offline.sh ../../ext/mcp/test/mcp.e2e.cjs
const { createHash, randomBytes } = require('crypto');
const { BASE, check, step, open, enroll, settingsPage, shot, done } = require('../../../test/e2e/lib');

const REDIRECT = 'http://127.0.0.1:9/callback';

(async () => {
  const s = await open({ locale: 'en-US' });
  const { page, ctx } = s;
  page.on('dialog', (d) => void d.accept());
  // Where the consent sends the browser back: a stand-in for the client's own page.
  await ctx.route('http://127.0.0.1:9/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>back</title>' }));
  try {
    await enroll(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await settingsPage(page, 'mcp-agents');
    const endpoint = await page.textContent('[data-testid=mcp-endpoint]');
    check(/\/api\/public\/mcp\/v1$/.test(endpoint ?? ''), `the endpoint to give agents (${endpoint})`);
    const cmd = (await page.textContent('[data-testid=mcp-command]')) ?? '';
    check(cmd.includes('/api/public/mcp/<profile-address>') && !cmd.includes('/v1'), `the Claude Code command uses a profile's address (${cmd})`);

    // A profile: everything, search allowed; the send warning shows only while sending is ticked.
    await page.click('[data-testid=mcp-profile-new]');
    await page.fill('[data-testid=mcp-editor-name]', 'E2E agent');
    await page.check('[data-testid=mcp-editor-all]');
    await page.check('[data-testid=mcp-editor-perm-search]');
    check(!(await page.isVisible('[data-testid=mcp-send-warning]')), 'no send warning without send');
    await page.check('[data-testid=mcp-editor-perm-send]');
    check(await page.isVisible('[data-testid=mcp-send-warning]'), 'the send warning with send');
    await page.uncheck('[data-testid=mcp-editor-perm-send]');
    await page.waitForSelector('[data-testid=mcp-editor-count]');
    const count = await page.textContent('[data-testid=mcp-editor-count]');
    check(/[1-9]\d* conversations? in view/.test(count ?? ''), `the editor previews the view (${count})`);
    await shot(page, 'mcp-editor');
    await page.click('[data-testid=mcp-editor-save]');
    await page.waitForSelector('[data-testid=mcp-profile]:has-text("E2E agent")');
    step('profile saved');
    const noHScroll = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    check(noHScroll, 'no horizontal scroll at phone width');
    await shot(page, 'mcp-settings');

    // An OAuth client registers (RFC 7591), then the owner consents on the page.
    const reg = await ctx.request.post(`${BASE}/api/public/mcp/oauth/register`, { data: { client_name: 'E2E Client', redirect_uris: [REDIRECT] } });
    check(reg.status() === 201, `client registered (${reg.status()})`);
    const clientID = (await reg.json()).client_id;
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id: clientID, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'e2e' });
    await page.goto(`${BASE}/mcp?${q}`);
    await page.waitForSelector('[data-testid=mcp-consent-client]', { timeout: 15000 });
    check((await page.textContent('[data-testid=mcp-consent-client]')) === 'E2E Client', 'the client name shown');
    check(/127\.0\.0\.1:9/.test((await page.textContent('[data-testid=mcp-consent-host]')) ?? ''), 'where it returns shown');
    check((await page.$$('[data-testid=mcp-consent-warn]')).length === 0, 'a loopback return: no warning');
    // An app scheme: named scheme://host, with the warning (any app can claim a scheme).
    const app = await ctx.request.post(`${BASE}/api/public/mcp/oauth/register`, { data: { client_name: 'E2E App', redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback'] } });
    check(app.status() === 201, `app client registered (${app.status()})`);
    await page.goto(`${BASE}/mcp?${new URLSearchParams({ response_type: 'code', client_id: (await app.json()).client_id, code_challenge: challenge, code_challenge_method: 'S256' })}`);
    await page.waitForSelector('[data-testid=mcp-consent-warn]', { timeout: 15000 });
    check(((await page.textContent('[data-testid=mcp-consent-host]')) ?? '').includes('cursor://anysphere.cursor-mcp'), 'an app scheme shown as scheme://host');
    const browserScheme = await ctx.request.post(`${BASE}/api/public/mcp/oauth/register`, { data: { client_name: 'Phish', redirect_uris: ['googlechrome://evil.example/x'] } });
    check(browserScheme.status() === 400, `a browser-launching scheme refused (${browserScheme.status()})`);
    await page.goto(`${BASE}/mcp?${q}`);
    await page.waitForSelector('[data-testid=mcp-consent-client]', { timeout: 15000 });
    const options = await page.$$eval('[data-testid=mcp-consent-profile] option', (o) => o.map((x) => x.textContent));
    check(options.includes('E2E agent'), `the profile offered (${options.join(', ')})`);
    await page.selectOption('[data-testid=mcp-consent-profile]', { label: 'E2E agent' });
    await page.fill('[data-testid=mcp-consent-name]', 'E2E bot');
    await shot(page, 'mcp-consent');
    await page.emulateMedia({ colorScheme: 'dark' });
    await shot(page, 'mcp-consent-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await Promise.all([page.waitForURL(/127\.0\.0\.1:9\/callback/, { timeout: 15000 }), page.click('[data-testid=mcp-consent-allow]')]);
    const back = new URL(page.url());
    check(back.searchParams.get('state') === 'e2e' && !!back.searchParams.get('code'), 'back to the client with a code and its state');

    // The client trades the code (PKCE) and calls MCP.
    const tok = await ctx.request.post(`${BASE}/api/public/mcp/oauth/token`, {
      form: { grant_type: 'authorization_code', code: back.searchParams.get('code'), client_id: clientID, redirect_uri: REDIRECT, code_verifier: verifier },
    });
    check(tok.status() === 200, `tokens (${tok.status()})`);
    const { access_token: access } = await tok.json();
    const rpc = async (method, params) => {
      const r = await ctx.request.post(`${BASE}/api/public/mcp/v1`, { headers: { authorization: `Bearer ${access}`, accept: 'application/json, text/event-stream' }, data: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) } });
      return { status: r.status(), body: r.status() === 200 ? await r.json() : null };
    };
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    check(init.status === 200 && init.body.result.serverInfo.name === 'klatchly-e2e-agent' && init.body.result.serverInfo.title === 'Klatchly · E2E agent', 'MCP initialize, named after the profile');
    const tools = (await rpc('tools/list')).body.result.tools.map((t) => t.name);
    check(tools.includes('search_messages') && !tools.includes('send_message') && !tools.includes('draft_reply'), `tools as the profile allows (${tools.join(', ')})`);
    const listed = JSON.parse((await rpc('tools/call', { name: 'list_chats', arguments: { limit: 5 } })).body.result.content[0].text);
    check(listed.chats.length > 0, `list_chats answers (${listed.total} in view)`);

    // Settings shows the connection; revoked, the token stops working; the profile can go.
    await page.goto(`${BASE}/settings/ext/mcp/agents`);
    await page.waitForSelector('[data-testid=mcp-grant]:has-text("E2E bot")', { timeout: 15000 });
    check((await page.textContent('[data-testid=mcp-grant]')).includes('E2E Client'), 'the connection with its client name');
    check((await page.textContent('[data-testid=mcp-activity]')).includes('list_chats'), 'the call in recent activity');
    await page.click('[data-testid=mcp-grant-revoke]');
    await page.waitForSelector('[data-testid=mcp-grant]', { state: 'detached', timeout: 10000 });
    check((await rpc('ping')).status === 401, 'revoked: the access token is refused');
    await page.click('[data-testid=mcp-profile]:has-text("E2E agent") [data-testid=mcp-profile-delete]');
    await page.waitForSelector('[data-testid=mcp-profile]:has-text("E2E agent")', { state: 'detached', timeout: 10000 });
    step('profile deleted');

    // ── One address per profile ──
    const consentAt = async (slug, fill) => {
      const r = await ctx.request.post(`${BASE}/api/public/mcp/oauth/register`, { data: { client_name: `E2E ${slug}`, redirect_uris: [REDIRECT] } });
      const id = (await r.json()).client_id;
      const v = randomBytes(32).toString('base64url');
      const resource = `${BASE}/api/public/mcp/${slug}`;
      const query = new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: REDIRECT, code_challenge: createHash('sha256').update(v).digest('base64url'), code_challenge_method: 'S256', resource });
      await page.goto(`${BASE}/mcp?${query}`);
      await page.waitForSelector('[data-testid=mcp-consent-client]', { timeout: 15000 });
      await fill();
      await Promise.all([page.waitForURL(/127\.0\.0\.1:9\/callback/, { timeout: 15000 }), page.click('[data-testid=mcp-consent-allow]')]);
      const t = await ctx.request.post(`${BASE}/api/public/mcp/oauth/token`, { form: { grant_type: 'authorization_code', code: new URL(page.url()).searchParams.get('code'), client_id: id, redirect_uri: REDIRECT, code_verifier: v, resource } });
      check(t.status() === 200, `tokens for ${slug} (${t.status()})`);
      return (await t.json()).access_token;
    };
    const rpcAt = async (slug, token, method, params) => {
      const r = await ctx.request.post(`${BASE}/api/public/mcp/${slug}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' }, data: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) } });
      return { status: r.status(), body: r.status() === 200 ? await r.json() : null, auth: r.headers()['www-authenticate'] };
    };

    // A profile with an address of its own, shown with its Copy button.
    await page.goto(`${BASE}/settings/ext/mcp/agents`);
    await page.waitForSelector('[data-testid=mcp-profile-new]', { timeout: 15000 });
    await page.click('[data-testid=mcp-profile-new]');
    await page.fill('[data-testid=mcp-editor-name]', 'E2E Avery');
    check((await page.inputValue('[data-testid=mcp-editor-slug]')) === 'e2e-avery', 'the address name made from the name');
    await page.fill('[data-testid=mcp-editor-slug]', 'e2e-alex');
    await page.check('[data-testid=mcp-editor-all]');
    await page.click('[data-testid=mcp-editor-save]');
    await page.waitForSelector('[data-testid=mcp-profile]:has-text("E2E Avery")');
    const address = await page.textContent('[data-testid=mcp-profile]:has-text("E2E Avery") [data-testid=mcp-profile-address]');
    check(address === `${BASE}/api/public/mcp/e2e-alex`, `the profile's own address shown (${address})`);
    check(await page.isVisible('[data-testid=mcp-profile]:has-text("E2E Avery") [data-testid=mcp-profile-address-copy]'), 'with its Copy button');
    await shot(page, 'mcp-profile-address');

    // A consent at that address: the profile fixed (no choice); the connection answers at that address.
    const alex = await consentAt('e2e-alex', async () => {
      await page.waitForSelector('[data-testid=mcp-consent-fixed]', { timeout: 15000 });
      check((await page.textContent('[data-testid=mcp-consent-fixed-name]')) === 'E2E Avery', 'the profile fixed at its address');
      check((await page.$$('[data-testid=mcp-consent-profile]')).length === 0, 'no profile to pick there');
      await page.waitForSelector('[data-testid=mcp-consent-view]:has-text("in view")', { timeout: 15000 });
      const view = (await page.textContent('[data-testid=mcp-consent-view]')) ?? '';
      check(/All conversations · [1-9]\d* conversations? in view/.test(view), `what it will see shown (${view})`);
      check(((await page.textContent('[data-testid=mcp-consent-perms]')) ?? '').includes('Read the conversations in view'), 'what it may do shown');
      check((await page.$$('[data-testid=mcp-consent-danger]')).length === 0, 'no send or draft: no warning');
      check(((await page.textContent('[data-testid=mcp-consent-bound]')) ?? '').includes('keeps this profile'), 'the connection keeps this profile (said)');
      await shot(page, 'mcp-consent-fixed');
    });
    const initAt = await rpcAt('e2e-alex', alex, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    check(initAt.status === 200 && initAt.body.result.serverInfo.title === 'Klatchly · E2E Avery' && initAt.body.result.serverInfo.name === 'klatchly-e2e-alex', `MCP at the profile's address names it (${initAt.status})`);

    // An address made up for a new connector: 401 with its own metadata (the client starts OAuth), nothing made yet.
    const unknown = await ctx.request.post(`${BASE}/api/public/mcp/e2e-new`, { headers: { accept: 'application/json, text/event-stream' }, data: { jsonrpc: '2.0', id: 1, method: 'initialize' } });
    check(unknown.status() === 401 && (unknown.headers()['www-authenticate'] ?? '').includes('/.well-known/oauth-protected-resource/api/public/mcp/e2e-new'), `an unknown address starts OAuth (${unknown.status()})`);
    // The consent page offers to create its profile (same editor, nothing in view, no permission), on Allow only.
    const fresh = await consentAt('e2e-new', async () => {
      await page.waitForSelector('[data-testid=mcp-consent-create]', { timeout: 15000 });
      check(((await page.textContent('[data-testid=mcp-editor-address]')) ?? '').endsWith('/api/public/mcp/e2e-new'), 'the address fixed in the editor');
      check(!(await page.isChecked('[data-testid=mcp-editor-perm-search]')) && !(await page.isChecked('[data-testid=mcp-editor-all]')), 'no permission and nothing in view to start with');
      await page.waitForSelector('[data-testid=mcp-editor-count]');
      check(/^0 conversations in view/.test((await page.textContent('[data-testid=mcp-editor-count]')) ?? ''), 'nothing in view by default');
      await page.fill('[data-testid=mcp-editor-name]', 'E2E New');
      await page.check('[data-testid=mcp-editor-all]');
      const wide = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
      check(wide, 'consent with the editor: no horizontal scroll at phone width');
      await shot(page, 'mcp-consent-create');
    });
    const listedNew = await rpcAt('e2e-new', fresh, 'tools/call', { name: 'list_chats', arguments: { limit: 5 } });
    check(listedNew.status === 200 && JSON.parse(listedNew.body.result.content[0].text).chats.length > 0, `MCP answers at the address made at consent (${listedNew.status})`);
    // A connection of one profile is refused at another profile's address, like a bad token.
    const cross = await rpcAt('e2e-new', alex, 'ping');
    check(cross.status === 401 && (cross.auth ?? '').includes('error="invalid_token"'), `profile A refused at B's address (${cross.status})`);

    // The address moves to another profile while the consent page is open: Allow is refused, nothing is bound, the
    // page shows the profile the address has now (with its draft warning) and says so.
    const late = await ctx.request.post(`${BASE}/api/public/mcp/oauth/register`, { data: { client_name: 'E2E late', redirect_uris: [REDIRECT] } });
    const lateQ = new URLSearchParams({ response_type: 'code', client_id: (await late.json()).client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', resource: `${BASE}/api/public/mcp/e2e-alex` });
    await page.goto(`${BASE}/mcp?${lateQ}`);
    await page.waitForSelector('[data-testid=mcp-consent-fixed-name]:has-text("E2E Avery")', { timeout: 15000 });
    const moved = await page.evaluate(async () => {
      const st = await (await fetch('/api/mcp/state')).json();
      const put = async (p, patch) => {
        const { id, ...rest } = p;
        const r = await fetch(`/api/mcp/profiles/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...rest, ...patch }) });
        return r.status;
      };
      return [await put(st.profiles.find((p) => p.name === 'E2E Avery'), { slug: 'e2e-alex-old' }), await put(st.profiles.find((p) => p.name === 'E2E New'), { slug: 'e2e-alex', permissions: ['draft'] })];
    });
    check(moved.join() === '200,200', `the address moved to another profile (${moved})`);
    await page.click('[data-testid=mcp-consent-allow]');
    await page.waitForSelector('[data-testid=mcp-consent-note]', { timeout: 15000 });
    check(((await page.textContent('[data-testid=mcp-consent-note]')) ?? '').includes('changed since this page opened'), 'the page says the profile changed');
    await page.waitForSelector('[data-testid=mcp-consent-fixed-name]:has-text("E2E New")', { timeout: 15000 });
    check(await page.isVisible('[data-testid=mcp-consent-danger]'), 'the new profile proposes replies: the warning shows');
    check(new URL(page.url()).pathname === '/mcp', 'still on the consent page (no code issued)');
    await shot(page, 'mcp-consent-changed');

    // Settings: both profiles, the connections bound to them (no profile to switch to); revoked, then deleted.
    await page.goto(`${BASE}/settings/ext/mcp/agents`);
    await page.waitForSelector('[data-testid=mcp-profile]:has-text("E2E New")', { timeout: 15000 });
    check((await page.$$('[data-testid=mcp-grant-bound]')).length === 2, 'both connections bound to their address');
    for (let i = 0; i < 2; i++) {
      await page.click('[data-testid=mcp-grant-revoke] >> nth=0');
      await page.waitForSelector(`[data-testid=mcp-grant] >> nth=${1 - i}`, { state: 'detached', timeout: 10000 });
    }
    for (const name of ['E2E Avery', 'E2E New']) {
      await page.click(`[data-testid=mcp-profile]:has-text("${name}") [data-testid=mcp-profile-delete]`);
      await page.waitForSelector(`[data-testid=mcp-profile]:has-text("${name}")`, { state: 'detached', timeout: 10000 });
    }
    step('profile addresses');

    // At the generic address, a new profile made at the consent page ("New profile…": the same editor, nothing in
    // view and no permission to start with, the address name made from the name), with one chat; Create and allow,
    // and MCP sees that chat only, at /v1 and at the new profile's address; the connection is not bound.
    const pickReg = await ctx.request.post(`${BASE}/api/public/mcp/oauth/register`, { data: { client_name: 'E2E Pick', redirect_uris: [REDIRECT] } });
    const pickID = (await pickReg.json()).client_id;
    const pickV = randomBytes(32).toString('base64url');
    const pickQ = new URLSearchParams({ response_type: 'code', client_id: pickID, redirect_uri: REDIRECT, code_challenge: createHash('sha256').update(pickV).digest('base64url'), code_challenge_method: 'S256' });
    await page.goto(`${BASE}/mcp?${pickQ}`);
    await page.waitForSelector('[data-testid=mcp-consent-client]', { timeout: 15000 });
    // No profile is left: "New profile…" is the only choice, its editor shown.
    await page.waitForSelector('[data-testid=mcp-consent-new]', { timeout: 15000 });
    const pickOptions = await page.$$eval('[data-testid=mcp-consent-profile] option', (o) => o.map((x) => x.textContent));
    check(pickOptions.join() === 'New profile…', `only "New profile…" without profiles (${pickOptions.join(', ')})`);
    check(!(await page.isChecked('[data-testid=mcp-editor-perm-search]')) && !(await page.isChecked('[data-testid=mcp-editor-all]')), 'new profile: no permission and nothing in view to start with');
    check(await page.isDisabled('[data-testid=mcp-consent-allow]'), 'Create and allow waits for a name');
    await page.fill('[data-testid=mcp-editor-name]', 'E2E Picked');
    check((await page.inputValue('[data-testid=mcp-editor-slug]')) === 'e2e-picked', 'its address name made from the name');
    await page.fill('[data-testid=mcp-editor-chats-search]', 'a');
    await page.waitForSelector('[data-testid=mcp-editor-chats-add]', { timeout: 15000 });
    const pickedLine = (await page.textContent('[data-testid=mcp-editor-chats-add] >> nth=0 >> .mcp-picked-title')) ?? '';
    await page.click('[data-testid=mcp-editor-chats-add] >> nth=0');
    await page.waitForSelector('[data-testid=mcp-consent-view]:has-text("in view")', { timeout: 15000 });
    check(((await page.textContent('[data-testid=mcp-consent-view]')) ?? '').includes('1 conversation in view'), 'the summary of the new profile: one chat in view');
    check(((await page.textContent('[data-testid=mcp-consent-allow]')) ?? '') === 'Create and allow', 'the button says Create and allow');
    check((await page.$$('[data-testid=mcp-consent-bound]')).length === 0, 'not said to be bound');
    await page.check('[data-testid=mcp-editor-perm-draft]');
    check(await page.isVisible('[data-testid=mcp-consent-danger]'), 'drafts ticked: the warning shows');
    await page.uncheck('[data-testid=mcp-editor-perm-draft]');
    check((await page.$$('[data-testid=mcp-consent-danger]')).length === 0, 'drafts unticked: no warning');
    await shot(page, 'mcp-consent-new');
    await Promise.all([page.waitForURL(/127\.0\.0\.1:9\/callback/, { timeout: 15000 }), page.click('[data-testid=mcp-consent-allow]')]);
    const pickTok = await ctx.request.post(`${BASE}/api/public/mcp/oauth/token`, { form: { grant_type: 'authorization_code', code: new URL(page.url()).searchParams.get('code'), client_id: pickID, redirect_uri: REDIRECT, code_verifier: pickV } });
    check(pickTok.status() === 200, `tokens for the new profile (${pickTok.status()})`);
    const pickAccess = (await pickTok.json()).access_token;
    const pickedTitle = pickedLine.split(' · ')[0];
    for (const at of ['v1', 'e2e-picked']) {
      const r = await rpcAt(at, pickAccess, 'tools/call', { name: 'list_chats', arguments: {} });
      const chats = r.status === 200 ? JSON.parse(r.body.result.content[0].text).chats : [];
      check(chats.length === 1 && chats[0].title === pickedTitle, `MCP at ${at} sees only the chat picked (${chats.map((c) => c.title).join(', ')})`);
    }
    await page.goto(`${BASE}/settings/ext/mcp/agents`);
    await page.waitForSelector('[data-testid=mcp-grant]:has-text("E2E Pick")', { timeout: 15000 });
    check((await page.$$('[data-testid=mcp-grant-bound]')).length === 0, 'the connection is not bound (generic address)');
    await page.click('[data-testid=mcp-grant-revoke]');
    await page.waitForSelector('[data-testid=mcp-grant]', { state: 'detached', timeout: 10000 });
    await page.click('[data-testid=mcp-profile]:has-text("E2E Picked") [data-testid=mcp-profile-delete]');
    await page.waitForSelector('[data-testid=mcp-profile]:has-text("E2E Picked")', { state: 'detached', timeout: 10000 });
    step('new profile at the generic consent');
  } catch (e) {
    console.log('FAIL exception:', e && e.stack);
    check(false, 'no exception');
  } finally {
    check(s.csp.length === 0, `no CSP violations (${s.csp.length})`);
    check(s.blocked.length === 0, `nothing blocked (${s.blocked.join(', ')})`);
    await s.browser.close();
    done(s.csp);
  }
})();
