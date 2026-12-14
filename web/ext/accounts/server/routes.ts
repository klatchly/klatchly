import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { clientIp, ConnectorError, fail, jsonObject, log, pick, RateLimiter, readPrivateJson, requireStepUp, writePrivateJson, type Env, type Payload } from '#core/sdk.js';
import { accountsPush } from '../locales/index.js';
import type { AccountReply, AccountsSource, AccountView, LoginStepView, LoginView, OverviewReply, QrReply, SourceLogin } from '../shapes.js';
import { slugAccount } from '../slug.js';
import { alertInputs, nextAlerts, parseAlerts, type AlertMap } from './alerts.js';
import { addLost, capabilitiesOf, forgetMissing, parseSince, statsOf, trackSince, viewsOf, type SinceMap } from './derive.js';
import { qrPng } from './qr.js';

// The space's API: /api/networks/overview (the accounts, their health; also the badge), /api/networks/stats (figures
// per account), /api/networks/account/<slug> (one account: capabilities, recent chats), and since 1.4:
//   POST /forget/<slug>               a missing account's card goes (Klatchly's own record only)
//   GET  /login/targets               what the sources can (re)connect
//   POST /login {source, accountID?, target?}   a login session (passkey step-up; 5 per 15 minutes)
//   GET  /login/<id>                  its state, a QR code as a PNG (never its payload); the page asks every ~2 s
//   POST /login/<id>/step {stepID, fields}      a form's values (step-up)
//   POST /login/<id>/cancel           cancelled (the page leaves, or the user cancels)
// Since when a status holds, and the accounts no longer listed (missing), are Klatchly's own observation, kept in the
// data volume (accounts.json, a private file: account ids, statuses, times, source ids, network names and bridges,
// and the alerts' times; no identity). Nothing of an account's identity is logged; a login's audit line names the
// source, the bridge, the account id and the address, never what was shown or typed. A source that does not answer
// counts as one more thing to check (the badge), and its accounts' pages say so (503 source_down).
//
// Accounts in trouble (missing included) alert every device after 3 minutes, again every 24 h, and once back
// (alerts.ts): checked every minute while the package is on (start), and at each overview.

const RECENT = 12;
const FILE = 'accounts.json';
const LOGIN_TTL_MS = 10 * 60_000;
const SLUG_PATH = '/networks';

let since: SinceMap | undefined;
let alerts: AlertMap = {};
/**
 * Missing accounts the user forgot, or that went for good (trackSince's `gone`): a source that still says it lost them
 * does not bring them back.
 */
let forgotten = new Set<string>();
const FORGOTTEN_MAX = 200;
let pushFn: ((payload: (sub: { lang?: string; sessionHash: string }) => Payload | null) => Promise<unknown>) | undefined;

function load(): SinceMap {
  try {
    const raw = readPrivateJson<Record<string, unknown>>(FILE);
    alerts = parseAlerts(raw?.alerts);
    forgotten = new Set(Array.isArray(raw?.forgotten) ? raw.forgotten.filter((x): x is string => typeof x === 'string' && x.length <= 200).slice(-FORGOTTEN_MAX) : []);
    return parseSince(raw);
  } catch {
    return {};
  }
}

function save(): void {
  try {
    writePrivateJson(FILE, { since: since ?? {}, alerts, forgotten: [...forgotten].slice(-FORGOTTEN_MAX) });
  } catch {
    log('accounts', 'save failed');
  }
}

let startLimiter = new RateLimiter(15 * 60_000, 5, 5);

export function resetSinceForTests(): void {
  since = undefined;
  alerts = {};
  forgotten = new Set();
  logins.clear();
  startLimiter = new RateLimiter(15 * 60_000, 5, 5);
}

/** The package's push (its ModuleContext.push), set at start; none once it stops. */
export function setAccountsPush(p: typeof pushFn): void {
  pushFn = p;
}

// ── A network's name in a push ──

const pushLabel = (a: Pick<AccountView, 'network' | 'bridge'>, lang?: string) => {
  const t = pick(accountsPush, lang);
  return a.bridge?.provider === 'local' ? t.local(a.network) : a.network;
};

function notify(text: (t: (typeof accountsPush)[string], lang?: string) => string, tag: string): void {
  void pushFn?.((sub) => {
    const t = pick(accountsPush, sub.lang);
    return { title: t.title, body: text(t, sub.lang), tag, url: SLUG_PATH };
  })?.catch(() => log('accounts', 'push failed'));
}

// ── Logins under way (the page's ids, bound to the session that started them) ──

interface Login {
  id: string;
  session: string;
  source: string;
  /** The source's own id for it. */
  sid: string;
  target: string;
  /** The account it reconnects (a missing one is forgotten once a new one is signed in). */
  accountID?: string;
  name?: string;
  provider?: string;
  hint?: Readonly<Record<string, string>>;
  codeLifetime?: number;
  expires: number;
  /** The QR code shown, as a PNG, and since when (a new payload: a new picture). Memory only. */
  qr?: { data: string; image: string; at: number };
  ended?: boolean;
}
const logins = new Map<string, Login>();

function sweep(source: AccountsSource): void {
  const now = Date.now();
  for (const l of logins.values()) {
    if (l.expires > now) continue;
    logins.delete(l.id);
    if (!l.ended) void source.cancelLogin(l.source, l.sid).catch(() => {});
  }
}

/** A login as the page shows it: the QR code drawn here (its payload stays on the server). */
async function viewOf(l: Login, s: SourceLogin): Promise<LoginView> {
  let step: LoginStepView | undefined;
  const st = s.step;
  if (st?.type === 'display_and_wait') {
    const d = st.display;
    let display: Extract<LoginStepView, { type: 'display_and_wait' }>['display'];
    if (d.type === 'qr' && 'data' in d) {
      if (l.qr?.data !== d.data) l.qr = { data: d.data, image: await qrPng(d.data), at: Date.now() };
      display = { type: 'qr', image: l.qr.image };
    } else if (d.type === 'code' && 'data' in d) display = { type: 'code', code: d.data };
    else display = { type: d.type === 'emoji' ? 'emoji' : 'nothing' };
    step = { type: 'display_and_wait', stepID: st.stepID, ...(st.instructions ? { instructions: st.instructions } : {}), display };
  } else if (st?.type === 'cookies') step = { type: 'cookies', ...(st.instructions ? { instructions: st.instructions } : {}) };
  else if (st) step = st;
  return {
    id: l.id,
    source: l.source,
    target: l.target,
    ...(l.name ? { name: l.name } : {}),
    ...(l.provider ? { provider: l.provider } : {}),
    ...(l.hint ? { hint: l.hint } : {}),
    ...(l.codeLifetime ? { codeLifetime: l.codeLifetime } : {}),
    status: s.status,
    ...(step ? { step } : {}),
    ...(s.accountID ? { accountID: s.accountID } : {}),
    ...(s.verifying && s.status.startsWith('waiting_for_') ? { verifying: true as const } : {}),
    ...(s.error ? { error: s.error } : {}),
    ...(step?.type === 'display_and_wait' && l.qr && step.display.type === 'qr' ? { shownAt: new Date(l.qr.at).toISOString() } : {}),
  };
}

const session = (c: Context<Env>): string => c.get('session') ?? '';
const small = bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });

export function accountsRoutes(source: AccountsSource): Hono<Env> & { refresh(): Promise<void> } {
  const routes = new Hono<Env>();

  /** The accounts now, with what Klatchly remembers (since when, missing ones), and the alerts that are due. */
  const views = async () => {
    const { accounts: list, sources } = await source.listAccounts();
    const now = Date.now();
    const down = new Set(sources.filter((s) => !s.ok).map((s) => s.id));
    const answered = new Set(sources.filter((s) => s.ok).map((s) => s.id));
    const tracked = trackSince((since ??= load()), list, down, now, answered);
    const next = tracked.next;
    let changed = tracked.changed;
    since = next;
    // Dropped for good (30 days, or replaced): kept aside, so that a source still saying it lost them does not
    // bring them back as new missing cards (and their alerts) at once.
    for (const id of tracked.gone) {
      forgotten.delete(id);
      forgotten.add(id);
    }
    // The accounts the sources say they lost (their login targets): missing cards too.
    const listedIDs = new Set(list.map((a) => a.accountID));
    for (const id of forgotten) if (listedIDs.has(id)) changed = forgotten.delete(id) || changed;
    // Read afresh when an account just went away: a source that says it lost it makes it missing now, not in a minute.
    const fresh = Object.values(next).some((e) => e.away === now);
    const lost = await source.loginTargets({ fresh }).catch(() => null);
    if (lost && addLost(next, lost.targets, answered, listedIDs, forgotten, now)) changed = true;
    const all = viewsOf(list, next, now, answered);
    // Alerts: per account in trouble; one whose source does not answer, not listed for a moment (away), or on its
    // way, keeps its state.
    const unknown = Object.entries(next).flatMap(([id, e]) => ((e.source && down.has(e.source)) || e.away !== undefined ? [id] : []));
    const { trouble, fine, held } = alertInputs(all, unknown);
    const due = nextAlerts(alerts, trouble, fine, held, now);
    alerts = due.next;
    if (changed || due.changed) save();
    for (const p of due.pushes) {
      const a = all.find((x) => x.accountID === p.id);
      if (!a) continue;
      log('accounts', 'push', { kind: p.kind, missing: !!a.missing });
      notify((t, lang) => {
        const net = pushLabel(a, lang);
        if (p.kind === 'recovered') return t.recovered(net);
        return (p.kind === 'reminder' ? t.reminder : '') + (a.missing ? t.missing(net) : t.trouble(net));
      }, `accounts-${p.id.slice(0, 40)}`);
    }
    return { list, sources, down, views: all };
  };

  routes.get('/overview', async (c) => {
    try {
      const { views: accounts, sources, down } = await views();
      return c.json({ accounts, trouble: accounts.filter((a) => a.health === 'trouble').length + down.size, sources } satisfies OverviewReply);
    } catch (e) {
      return fail(c, e, '/networks/overview');
    }
  });

  routes.get('/stats', async (c) => {
    try {
      return c.json(await source.accountStats());
    } catch (e) {
      return fail(c, e, '/networks/stats');
    }
  });

  routes.get('/account/:slug', async (c) => {
    const id = slugAccount(c.req.param('slug'));
    if (!id) return c.json({ error: 'bad_request' }, 400);
    try {
      const { list, sources, down, views: all } = await views();
      const account = all.find((a) => a.accountID === id);
      if (!account) {
        // Not listed: gone, unless its source (or, when unknown, any source) did not answer.
        const from = since?.[id]?.source;
        if (from ? down.has(from) : down.size > 0) return c.json({ error: 'source_down' }, 503);
        return c.json({ error: 'not_found' }, 404);
      }
      const from = sources.find((s) => s.id === account.source);
      // A missing account: what Klatchly remembers of it, nothing to read.
      if (account.missing) return c.json({ account, ...(from ? { source: from } : {}), stats: null, capabilities: [], recent: [] } satisfies AccountReply);
      // Figures and recent chats are extras: the page shows without them.
      const [stats, recent] = await Promise.all([
        source.accountStats().then((s) => statsOf(s, id, account.source), () => null),
        source.recentChats(id, RECENT).catch(() => []),
      ]);
      const capabilities = capabilitiesOf(list.find((a) => a.accountID === id)?.capabilities);
      return c.json({ account, ...(from ? { source: from } : {}), stats, capabilities, recent } satisfies AccountReply);
    } catch (e) {
      return fail(c, e, '/networks/account/:id');
    }
  });

  // A missing account's card goes: Klatchly's record only (nothing reaches a source).
  routes.post('/forget/:slug', async (c) => {
    const id = slugAccount(c.req.param('slug'));
    if (!id) return c.json({ error: 'bad_request' }, 400);
    since ??= load();
    if (!forgetMissing(since, id)) return c.json({ error: 'not_found' }, 404);
    delete alerts[id];
    forgotten.delete(id);
    forgotten.add(id);
    save();
    log('accounts', 'missing account forgotten');
    return c.json({ ok: true });
  });

  // A source's sign-in QR code (the user scans it with the network's app: Klatchly itself signs nothing in). Never cached.
  routes.get('/qr/:source{[a-z0-9-]{1,32}}', async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      const q = await source.loginQR(c.req.param('source'));
      return q ? c.json(q satisfies QrReply) : c.json({ error: 'not_found' }, 404);
    } catch (e) {
      return fail(c, e, '/networks/qr/:source');
    }
  });

  // ── Reconnecting ──

  routes.get('/login/targets', async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      return c.json(await source.loginTargets());
    } catch (e) {
      return fail(c, e, '/networks/login/targets');
    }
  });

  routes.post(
    '/login',
    requireStepUp,
    small,
    async (c, next) => (startLimiter.allow(clientIp(c)) ? next() : c.json({ error: 'rate_limited' }, 429)),
    async (c) => {
      c.header('Cache-Control', 'no-store');
      const b = await jsonObject(c);
      const src = typeof b?.source === 'string' && /^[a-z0-9-]{1,32}$/.test(b.source) ? b.source : null;
      const accountID = typeof b?.accountID === 'string' ? b.accountID : undefined;
      let target = typeof b?.target === 'string' ? b.target : undefined;
      if (!b || !src || (b.accountID !== undefined && !accountID) || (b.target !== undefined && !target) || (!accountID && !target)) return c.json({ error: 'bad_request' }, 400);
      sweep(source);
      try {
        // The account's bridge, as Klatchly knows it (listed, or remembered for a missing one).
        since ??= load();
        if (!target && accountID) target = since[accountID]?.bridge?.id;
        const t = (await source.loginTargets().catch(() => ({ targets: [] }))).targets.find((x) => x.source === src && x.id === target);
        if (t && !t.available) return c.json({ error: 'unavailable' }, 409);
        // One login per source and target: a new one replaces this session's or another's.
        for (const l of logins.values()) {
          if (l.source === src && (l.target === target || (accountID && l.accountID === accountID))) {
            logins.delete(l.id);
            if (!l.ended) await source.cancelLogin(l.source, l.sid).catch(() => {});
          }
        }
        const s = await source.startLogin(src, { ...(target ? { target } : {}), ...(accountID ? { accountID } : {}) });
        if (!s) return c.json({ error: 'not_found' }, 404);
        const l: Login = {
          id: randomUUID(),
          session: session(c),
          source: src,
          sid: s.id,
          target: s.target,
          ...(accountID ? { accountID } : {}),
          ...(t ? { name: t.name, ...(t.provider ? { provider: t.provider } : {}), ...(t.hint ? { hint: t.hint } : {}), ...(t.codeLifetime ? { codeLifetime: t.codeLifetime } : {}) } : {}),
          expires: Date.now() + LOGIN_TTL_MS,
        };
        logins.set(l.id, l);
        // The audit line: who asked from where, for what; never what is shown.
        log('accounts', 'login started', { source: src, target: s.target, account: accountID ?? '-', ip: clientIp(c), status: s.status });
        return c.json(await settle(l, s));
      } catch (e) {
        return fail(c, e, '/networks/login');
      }
    },
  );

  /** A login's state: its end recorded once (the audit line, the push, the missing account it replaced). */
  async function settle(l: Login, s: SourceLogin): Promise<LoginView> {
    if (!l.ended && (s.status === 'complete' || s.status === 'failed' || s.status === 'cancelled')) {
      l.ended = true;
      log('accounts', 'login ended', { source: l.source, target: l.target, status: s.status, account: s.accountID ?? '-', ...(s.error ? { code: s.error.code } : {}) });
      if (s.status === 'complete') {
        const name = l.name ?? l.target;
        const local = l.provider === 'local';
        notify((t) => t.reconnected(local ? t.local(name) : name), `accounts-login-${l.target}`);
        since ??= load();
        // The missing account it replaces: its card goes (a new account carries the network now).
        // Kept aside too: a source that still remembers it as lost does not bring it back.
        if (l.accountID && l.accountID !== s.accountID) {
          forgetMissing(since, l.accountID);
          delete alerts[l.accountID];
          forgotten.add(l.accountID);
          save();
        }
      }
    }
    return viewOf(l, s);
  }

  const mine = (c: Context<Env>): Login | null => {
    const l = logins.get(c.req.param('id') ?? '');
    return l && l.session === session(c) && l.expires > Date.now() ? l : null;
  };

  routes.get('/login/:id{[0-9a-f-]{36}}', async (c) => {
    c.header('Cache-Control', 'no-store');
    const l = mine(c);
    if (!l) return c.json({ error: 'no_login' }, 404);
    try {
      const s = await source.loginState(l.source, l.sid);
      return s ? c.json(await settle(l, s)) : c.json({ error: 'no_login' }, 404);
    } catch (e) {
      if (e instanceof ConnectorError && e.status === 404) {
        logins.delete(l.id);
        return c.json({ error: 'no_login' }, 404);
      }
      return fail(c, e, '/networks/login/:id');
    }
  });

  routes.post('/login/:id{[0-9a-f-]{36}}/step', requireStepUp, small, async (c) => {
    c.header('Cache-Control', 'no-store');
    const l = mine(c);
    if (!l) return c.json({ error: 'no_login' }, 404);
    const b = await jsonObject(c);
    const stepID = typeof b?.stepID === 'string' ? b.stepID : '';
    const fields = b?.fields && typeof b.fields === 'object' && !Array.isArray(b.fields) ? (b.fields as Record<string, unknown>) : null;
    if (!stepID || !fields || Object.values(fields).some((v) => typeof v !== 'string')) return c.json({ error: 'bad_request' }, 400);
    try {
      const s = await source.submitLogin(l.source, l.sid, stepID, fields as Record<string, string>);
      log('accounts', 'login step', { source: l.source, target: l.target, status: s?.status ?? 'none' });
      return s ? c.json(await settle(l, s)) : c.json({ error: 'no_login' }, 404);
    } catch (e) {
      return fail(c, e, '/networks/login/:id/step');
    }
  });

  routes.post('/login/:id{[0-9a-f-]{36}}/cancel', async (c) => {
    const l = mine(c);
    if (!l) return c.json({ ok: true });
    logins.delete(l.id);
    if (!l.ended) await source.cancelLogin(l.source, l.sid).catch(() => log('accounts', 'login cancel failed', { source: l.source }));
    return c.json({ ok: true });
  });

  return Object.assign(routes, { refresh: () => views().then(() => undefined) });
}
