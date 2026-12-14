import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SourceAccount as ReadAccount } from '#core/sdk.js';
import type { SourceAccount } from '../shapes.js';
import { networksSpace } from '../package.js';
import { accountSlug, slugAccount } from '../slug.js';
import { addChats, addLost, capabilitiesOf, cleanAccount, FORGET_MS, forgetMissing, healthOf, MISSING_AFTER_MS, parseSince, recentOf, STUCK_MS, trackSince, viewsOf, type SinceMap } from '../server/derive.js';
import { ALERT_AFTER_MS, alertInputs, nextAlerts, parseAlerts, REMIND_EVERY_MS } from '../server/alerts.js';
import { spacePlace } from '#core/extension.js';

// The dashboard's derivations on canned Desktop API shapes (docs/desktop-api-openapi-4.3.229.json, Account and
// Chat): cleaning, health, since when, figures, capabilities, account ids in URLs. Neutral fake identities.

const WA = {
  accountID: 'local-whatsapp_ba_Q0FBQUFBQkFBQUFC',
  loginID: 'ba_Q0FBQUFBQkFBQUFC',
  bridge: { id: 'local-whatsapp', type: 'whatsapp', provider: 'local' },
  network: 'WhatsApp',
  user: { id: 'ba_Q0FBQUFBQkFBQUFC', phoneNumber: '+15550100000', fullName: 'Alex Sample', imgURL: 'file:///tmp/a.jpg', isSelf: true },
  status: 'connected',
  capabilities: { reply: 1, edit: 2, delete: 0, reaction: 1, thread: -1, readReceipts: true, archive: false, maxTextLength: 65536 },
};
const SLACK = {
  accountID: 'slackgo.T0001-U0001',
  bridge: { id: 'slackgo', type: 'slackgo', provider: 'cloud' },
  network: 'Slack',
  user: { id: 'U0001', username: 'alex', email: 'alex@example.test' },
  status: 'reconnect_required',
  statusText: 'Session expired\u0007, sign in again',
};

/** An account as the core's chatSources hands it over (its projection of the connector's Account). */
const read = (a: typeof WA | typeof SLACK): ReadAccount => ({
  source: 'beeper',
  accountID: a.accountID,
  network: a.network,
  status: a.status as ReadAccount['status'],
  ...('statusText' in a ? { statusText: a.statusText } : {}),
  bridge: { type: a.bridge.type, provider: a.bridge.provider, id: a.bridge.id },
  user: Object.fromEntries(Object.entries(a.user).filter(([k]) => ['fullName', 'username', 'phoneNumber', 'email'].includes(k))),
  ...('capabilities' in a ? { capabilities: a.capabilities } : {}),
});

test('an account, cleaned for display: control characters out, its source kept, a status it does not give unknown', () => {
  const a = cleanAccount(read(WA))!;
  assert.deepEqual(a, {
    accountID: WA.accountID,
    source: 'beeper',
    network: 'WhatsApp',
    bridge: { type: 'whatsapp', provider: 'local', id: 'local-whatsapp' },
    user: { fullName: 'Alex Sample', phoneNumber: '+15550100000' },
    status: 'connected',
    capabilities: WA.capabilities,
  });
  const s = cleanAccount(read(SLACK))!;
  assert.equal(s.statusText, 'Session expired , sign in again');
  assert.deepEqual(s.user, { username: 'alex', email: 'alex@example.test' });
  // Older Desktop versions: no bridge, no status, no network; another source's account by its plain id.
  assert.deepEqual(cleanAccount({ source: 'beeper', accountID: 'matrix', user: {} }), { accountID: 'matrix', source: 'beeper', network: 'matrix', user: {}, status: 'unknown' });
  assert.deepEqual(cleanAccount({ source: 'other', accountID: 'other', network: 'Other', status: 'connecting', user: {} }), { accountID: 'other', source: 'other', network: 'Other', user: {}, status: 'connecting' });
  assert.equal(cleanAccount({ ...read(WA), bridge: { type: 'whatsapp', provider: 'elsewhere' } })!.bridge?.provider, undefined);
  for (const bad of ['', 'a b', 'a\u0000b', 'x'.repeat(201)]) assert.equal(cleanAccount({ source: 'beeper', accountID: bad, user: {} }), null, JSON.stringify(bad));
});

test('health: what needs the user is trouble; connecting turns into trouble once stuck, an unknown status never', () => {
  const now = 10 * STUCK_MS;
  assert.equal(healthOf('connected', 0, now), 'ok');
  assert.equal(healthOf('backfilling', 0, now), 'busy');
  assert.equal(healthOf('connecting', now - 60_000, now), 'busy');
  assert.equal(healthOf('connecting', now - STUCK_MS - 1, now), 'trouble');
  assert.equal(healthOf('unknown', now, now), 'busy');
  // A source that gives no status (older Desktop versions) is not "stuck connecting".
  assert.equal(healthOf('unknown', 0, now), 'busy');
  assert.equal(healthOf('disabled', 0, now), 'off');
  for (const s of ['connection_required', 'reconnect_required', 'attention_required', 'disconnected'] as const) assert.equal(healthOf(s, now, now), 'trouble', s);
});

const WA_KEPT = { net: 'WhatsApp', bridge: { type: 'whatsapp', provider: 'local', id: 'local-whatsapp' } } as const;
const SLACK_KEPT = { net: 'Slack', bridge: { type: 'slackgo', provider: 'cloud', id: 'slackgo' } } as const;

test('since when: an unchanged status keeps its time, a change restarts it, gone accounts never connected are dropped', () => {
  const a = cleanAccount(read(WA))!;
  const b = cleanAccount(read(SLACK))!;
  const none = new Set<string>();
  const first = trackSince({}, [a, b], none, 1000);
  assert.ok(first.changed);
  assert.deepEqual(first.next, {
    [a.accountID]: { status: 'connected', since: 1000, seen: 1000, source: 'beeper', ...WA_KEPT, ok: true },
    [b.accountID]: { status: 'reconnect_required', since: 1000, seen: 1000, source: 'beeper', ...SLACK_KEPT },
  });
  const same = trackSince(first.next, [a, b], none, 2000);
  assert.ok(!same.changed);
  assert.equal(same.next[a.accountID]!.since, 1000);
  assert.equal(same.next[a.accountID]!.seen, 2000);
  // Never connected, then gone: dropped.
  const dropped = trackSince(same.next, [a], none, 2500);
  assert.ok(dropped.changed);
  assert.deepEqual(Object.keys(dropped.next), [a.accountID]);
  const fixed = trackSince(same.next, [a, { ...b, status: 'connected' }], none, 3000);
  assert.ok(fixed.changed);
  assert.deepEqual(fixed.next[b.accountID], { status: 'connected', since: 3000, seen: 3000, source: 'beeper', ...SLACK_KEPT, ok: true });
  // Seen connected, then gone while its source answers: away, then missing once not listed for MISSING_AFTER_MS, kept
  // with what shows it.
  const away = trackSince(fixed.next, [a], none, 4000, new Set(['beeper']));
  assert.ok(away.changed);
  assert.deepEqual(away.next[b.accountID], { status: 'connected', since: 3000, seen: 3000, source: 'beeper', ...SLACK_KEPT, ok: true, away: 4000 });
  const still = trackSince(away.next, [a], none, 4000 + MISSING_AFTER_MS - 1, new Set(['beeper']));
  assert.ok(!still.changed);
  const gone = trackSince(still.next, [a], none, 4000 + MISSING_AFTER_MS, new Set(['beeper']));
  assert.ok(gone.changed);
  assert.deepEqual(gone.next[b.accountID], { status: 'connected', since: 3000, seen: 3000, source: 'beeper', ...SLACK_KEPT, ok: true, missing: true });
});

test('missing: shown in trouble since last seen, kept 30 days or until forgotten, back when listed again, replaced by a new login', () => {
  const t0 = Date.UTC(2026, 10, 1);
  const wa = cleanAccount(read(WA))!;
  const signal: SourceAccount = { accountID: 'local-signal_ba_old', source: 'beeper', network: 'Signal', bridge: { type: 'signal', provider: 'local', id: 'local-signal' }, user: { phoneNumber: '+15550100009' }, status: 'connected' };
  const answered = new Set(['beeper']);
  let m = trackSince({}, [wa, signal], new Set(), t0, answered).next;
  m = trackSince(m, [wa], new Set(), t0 + 60_000, answered).next;
  assert.equal(m[signal.accountID]!.missing, undefined, 'away a moment: not missing yet');
  assert.equal(viewsOf([wa], m, t0 + 60_000, answered).length, 1, 'nor shown');
  m = trackSince(m, [wa], new Set(), t0 + 60_000 + MISSING_AFTER_MS, answered).next;
  assert.equal(m[signal.accountID]!.missing, true);
  const v = viewsOf([wa], m, t0 + 4 * 86_400_000, answered);
  assert.deepEqual(v[0], {
    accountID: signal.accountID,
    source: 'beeper',
    network: 'Signal',
    bridge: { type: 'signal', provider: 'local', id: 'local-signal' },
    user: {},
    status: 'missing',
    health: 'trouble',
    since: new Date(t0).toISOString(),
    missing: true,
  });
  assert.ok(!JSON.stringify(m).includes('+1555'), 'no identity remembered');
  // A source that did not answer: not shown (its accounts are not either), kept.
  assert.equal(viewsOf([], m, t0, new Set()).length, 0);
  // Listed again: no longer missing.
  const back = trackSince(m, [wa, signal], new Set(), t0 + 120_000, answered);
  assert.ok(back.changed);
  assert.ok(!back.next[signal.accountID]!.missing);
  // A new account on the same bridge (signed in again): the missing one goes.
  const fresh = { ...signal, accountID: 'local-signal_ba_new' };
  const replacedBy = trackSince(m, [wa, fresh], new Set(), t0 + 120_000, answered);
  assert.deepEqual(Object.keys(replacedBy.next).sort(), ['local-signal_ba_new', wa.accountID].sort());
  assert.deepEqual(replacedBy.gone, [signal.accountID]);
  // 30 days after it was last listed: forgotten, and said gone (a source still saying it lost it must not bring it back).
  const expired = trackSince(m, [wa], new Set(), t0 + FORGET_MS + 1, answered);
  assert.ok(!(signal.accountID in expired.next));
  assert.deepEqual(expired.gone, [signal.accountID]);
  assert.deepEqual(trackSince(m, [wa], new Set(), t0 + 180_000, answered).gone, [], 'not before');
  // Forgotten by the user: gone, and only a missing one can be.
  const copy = { ...m };
  assert.equal(forgetMissing(copy, wa.accountID), false);
  assert.equal(forgetMissing(copy, signal.accountID), true);
  assert.ok(!(signal.accountID in copy));
  assert.equal(trackSince(copy, [wa], new Set(), t0 + 180_000, answered).next[signal.accountID], undefined, 'not back after being forgotten');
});

test('missing: a source that lists none of its several accounts (restarting, syncing) makes none missing', () => {
  const t0 = Date.UTC(2026, 10, 1);
  const a = cleanAccount(read(WA))!;
  const b = { ...cleanAccount(read(SLACK))!, status: 'connected' as const };
  const answered = new Set(['beeper']);
  const m = trackSince({}, [a, b], new Set(), t0, answered).next;
  const empty = trackSince(m, [], new Set(), t0 + 60_000, answered);
  assert.ok(!empty.changed);
  assert.ok(Object.values(empty.next).every((e) => !e.missing));
  // One of them gone, the other listed: that one is missing once not listed for MISSING_AFTER_MS.
  const part = trackSince(m, [a], new Set(), t0 + 60_000, answered).next;
  assert.equal(part[b.accountID]!.missing, undefined);
  assert.equal(trackSince(part, [a], new Set(), t0 + 60_000 + MISSING_AFTER_MS, answered).next[b.accountID]!.missing, true);
});

test('missing: a partial list while a source restarts or syncs makes nothing missing; back in time, nothing to undo', () => {
  const t0 = Date.UTC(2026, 10, 1);
  const answered = new Set(['beeper']);
  const wa = cleanAccount(read(WA))!;
  const slack = { ...cleanAccount(read(SLACK))!, status: 'connected' as const };
  const one: SourceAccount = { accountID: 'matrix', source: 'beeper', network: 'Matrix', user: {}, status: 'connected' };
  // A single account seen connected, listed none for a moment: not missing either.
  let solo = trackSince({}, [wa], new Set(), t0, answered).next;
  solo = trackSince(solo, [], new Set(), t0 + 60_000, answered).next;
  assert.ok(!solo[wa.accountID]!.missing);
  let m = trackSince({}, [wa, slack, one], new Set(), t0, answered).next;
  // Syncing: only the native account listed for five minutes.
  for (let i = 1; i <= 5; i++) m = trackSince(m, [one], new Set(), t0 + i * 60_000, answered).next;
  assert.ok(Object.values(m).every((e) => !e.missing), 'none missing');
  assert.deepEqual(viewsOf([one], m, t0 + 5 * 60_000, answered).filter((v) => v.health === 'trouble'), []);
  // Synced: all listed again, nothing away.
  const back = trackSince(m, [wa, slack, one], new Set(), t0 + 6 * 60_000, answered);
  assert.ok(back.changed);
  assert.ok(Object.values(back.next).every((e) => e.away === undefined && !e.missing));
  // Away, and its source says it lost it: missing at once.
  const lostNow = trackSince(back.next, [slack, one], new Set(), t0 + 7 * 60_000, answered).next;
  assert.ok(lostNow[wa.accountID]!.away);
  assert.ok(addLost(lostNow, [{ source: 'beeper', id: 'local-whatsapp', name: 'WhatsApp', provider: 'local', lostAccountIDs: [wa.accountID] }], answered, new Set(), new Set(), t0 + 7 * 60_000));
  assert.deepEqual([lostNow[wa.accountID]!.missing, lostNow[wa.accountID]!.away], [true, undefined]);
  // Read back: away kept.
  assert.equal(parseSince({ since: { x: { status: 'connected', since: 1, seen: 1, ok: true, away: 5 } } }).x!.away, 5);
});

test('lost accounts of a target: one missing card per target (its latest id), none while an account of it is held', () => {
  const t0 = Date.UTC(2026, 10, 1);
  const answered = new Set(['beeper']);
  const target = { source: 'beeper', id: 'local-signal', name: 'Signal', provider: 'local', lostAccountIDs: ['local-signal_ba_old', 'local-signal_ba_cur'] };
  const m: SinceMap = {};
  assert.ok(addLost(m, [target], answered, new Set(), new Set(), t0));
  assert.deepEqual(Object.keys(m), ['local-signal_ba_cur'], 'the latest only: the older one was replaced, not lost too');
  assert.ok(!addLost(m, [target], answered, new Set(), new Set(), t0 + 1000), 'once');
  // Its latest made missing by the listing already (or still pending): no second card from an older id.
  const held: SinceMap = { 'local-signal_ba_cur': { status: 'connected', since: t0, seen: t0, source: 'beeper', net: 'Signal', bridge: { type: 'signal', provider: 'local', id: 'local-signal' }, ok: true, missing: true } };
  assert.ok(!addLost(held, [{ ...target, lostAccountIDs: ['local-signal_ba_cur', 'local-signal_ba_older'] }], answered, new Set(), new Set(), t0));
  assert.deepEqual(Object.keys(held), ['local-signal_ba_cur']);
  // The latest forgotten: none (an older id does not take its place).
  const f: SinceMap = {};
  assert.ok(!addLost(f, [target], answered, new Set(), new Set(['local-signal_ba_cur']), t0));
  assert.deepEqual(f, {});
});

test('alerts: after 3 minutes in trouble, a reminder every 24 h, back once fine; a source down keeps the state', () => {
  const t0 = 1_000_000;
  let r = nextAlerts({}, ['x'], new Set(), new Set(), t0);
  assert.deepEqual([r.pushes, r.next], [[], { x: { since: t0 } }]);
  r = nextAlerts(r.next, ['x'], new Set(), new Set(), t0 + ALERT_AFTER_MS - 1);
  assert.deepEqual(r.pushes, []);
  r = nextAlerts(r.next, ['x'], new Set(), new Set(), t0 + ALERT_AFTER_MS);
  assert.deepEqual(r.pushes, [{ id: 'x', kind: 'alert' }]);
  r = nextAlerts(r.next, ['x'], new Set(), new Set(), t0 + ALERT_AFTER_MS + 1000);
  assert.deepEqual(r.pushes, [], 'once');
  // Its source down a while: kept as it was.
  const held = nextAlerts(r.next, [], new Set(), new Set(['x']), t0 + 3600_000);
  assert.deepEqual([held.pushes, held.next], [[], r.next]);
  r = nextAlerts(r.next, ['x'], new Set(), new Set(), t0 + ALERT_AFTER_MS + REMIND_EVERY_MS);
  assert.deepEqual(r.pushes, [{ id: 'x', kind: 'reminder' }]);
  r = nextAlerts(r.next, [], new Set(['x']), new Set(), t0 + REMIND_EVERY_MS * 2);
  assert.deepEqual([r.pushes, r.next], [[{ id: 'x', kind: 'recovered' }], {}]);
  // Gone (forgotten) without being fine: no "back".
  const quiet = nextAlerts({ y: { since: 1, alerted: true, lastSentAt: 1 } }, [], new Set(), new Set(), t0);
  assert.deepEqual([quiet.pushes, quiet.next, quiet.changed], [[], {}, true]);
  // A short trouble never alerts.
  assert.deepEqual(nextAlerts({ z: { since: t0 } }, [], new Set(['z']), new Set(), t0 + 1000).pushes, []);
  assert.deepEqual(parseAlerts({ a: { since: 5, alerted: true, lastSentAt: 6 }, b: { since: 'x' }, c: 3 }), { a: { since: 5, alerted: true, lastSentAt: 6 } });
});

test('alerts: an account in trouble that only starts connecting again is not "back"; a retry that fails is no new alert', () => {
  const t0 = 1_000_000;
  const at = (health: 'trouble' | 'busy' | 'ok') => alertInputs([{ accountID: 'x', health }], []);
  let i = at('trouble');
  let r = nextAlerts({}, i.trouble, i.fine, i.held, t0);
  r = nextAlerts(r.next, i.trouble, i.fine, i.held, t0 + ALERT_AFTER_MS);
  assert.deepEqual(r.pushes, [{ id: 'x', kind: 'alert' }]);
  // The bridge retries: connecting (busy). Held, no "back".
  i = at('busy');
  assert.deepEqual([[...i.fine], [...i.held]], [[], ['x']]);
  r = nextAlerts(r.next, i.trouble, i.fine, i.held, t0 + ALERT_AFTER_MS + 60_000);
  assert.deepEqual(r.pushes, []);
  assert.ok(r.next.x?.alerted, 'its alert kept');
  // The retry fails: in trouble again, already alerted (no new alert; the 24 h reminder cadence kept).
  i = at('trouble');
  r = nextAlerts(r.next, i.trouble, i.fine, i.held, t0 + ALERT_AFTER_MS + 5 * 60_000);
  assert.deepEqual(r.pushes, []);
  r = nextAlerts(r.next, i.trouble, i.fine, i.held, t0 + ALERT_AFTER_MS + REMIND_EVERY_MS);
  assert.deepEqual(r.pushes, [{ id: 'x', kind: 'reminder' }]);
  // Connected: back.
  i = at('ok');
  r = nextAlerts(r.next, i.trouble, i.fine, i.held, t0 + 2 * REMIND_EVERY_MS);
  assert.deepEqual(r.pushes, [{ id: 'x', kind: 'recovered' }]);
  // A source that does not answer is held too; an account turned off is not.
  assert.deepEqual([...alertInputs([{ accountID: 'y', health: 'off' }], ['z']).held], ['z']);
});

test('since when: a source down for a minute keeps its accounts\' times; forgotten after 30 days unseen', () => {
  const a = cleanAccount(read(WA))!;
  const z = { ...cleanAccount(read(WA))!, accountID: 'other', source: 'other' };
  const t0 = Date.UTC(2026, 0, 1);
  const first = trackSince({}, [a, z], new Set(), t0);
  // Beeper does not answer for a minute: its account is not listed, its entry stays (and nothing to save).
  const down = trackSince(first.next, [z], new Set(['beeper']), t0 + 60_000);
  assert.ok(!down.changed);
  assert.deepEqual(down.next[a.accountID], { status: 'connected', since: t0, seen: t0, source: 'beeper', ...WA_KEPT, ok: true });
  const back = trackSince(down.next, [a, z], new Set(), t0 + 120_000);
  assert.equal(back.next[a.accountID]!.since, t0, 'since kept');
  // Down for good: the entry goes once it was not listed for FORGET_MS.
  const later = trackSince(back.next, [z], new Set(['beeper']), t0 + 120_000 + FORGET_MS);
  assert.ok(later.changed);
  assert.ok(!(a.accountID in later.next));
});

test('accounts.json read back: only well-formed entries', () => {
  const ok = { status: 'connected', since: 5, seen: 9, source: 'beeper' };
  assert.deepEqual(
    parseSince({
      since: {
        good: ok,
        legacy: { status: 'disconnected', since: 7 },
        badStatus: { ...ok, status: 'exploded' },
        badSince: { ...ok, since: 'yesterday' },
        nan: { ...ok, since: null },
        badSeen: { ...ok, seen: '1' },
        'bad id': ok,
        notObj: 3,
      },
    }),
    { good: ok, legacy: { status: 'disconnected', since: 7, seen: 7 } },
  );
  for (const raw of [null, [], 'x', { since: [] }, { since: 'x' }]) assert.deepEqual(parseSince(raw), {});
});

test('views: trouble first, then by network; no capabilities in them', () => {
  const list: SourceAccount[] = [cleanAccount(read(WA))!, cleanAccount(read(SLACK))!, { ...cleanAccount(read(WA))!, accountID: 'discordgo', network: 'Discord', status: 'disabled' }];
  const since: SinceMap = { [SLACK.accountID]: { status: 'reconnect_required', since: Date.UTC(2026, 0, 2), seen: Date.UTC(2026, 0, 2) } };
  const v = viewsOf(list, since, Date.UTC(2026, 0, 3));
  assert.deepEqual(v.map((x) => [x.accountID, x.health]), [[SLACK.accountID, 'trouble'], [WA.accountID, 'ok'], ['discordgo', 'off']]);
  assert.equal(v[0]!.since, '2026-01-02T00:00:00.000Z');
  // Not seen before: since now.
  assert.equal(v[1]!.since, '2026-01-03T00:00:00.000Z');
  assert.ok(v.every((x) => !('capabilities' in x)));
});

test('figures per account from the chat list (archived wins over low priority)', () => {
  const stats = {};
  const chat = (id: string, over: Record<string, unknown> = {}) => ({ id, accountID: WA.accountID, type: 'single', unreadCount: 0, ...over });
  addChats(stats, [
    chat('!a:x', { unreadCount: 3, lastActivity: '2026-01-01T10:00:00Z' }),
    chat('!b:x', { type: 'group', isLowPriority: true, unreadCount: 2 }),
    chat('!c:x', { isArchived: true, isLowPriority: true, isMuted: true, lastActivity: '2026-01-02T08:00:00Z' }),
    chat('!d:x', { isMarkedUnread: true }),
    { id: 'other:u:1', accountID: 'other', type: 'single', unreadCount: 1, lastActivity: 'not a date' },
    { id: 'no account' },
    null,
    chat('!e:x', { unreadCount: -4 }),
  ]);
  assert.deepEqual(stats, {
    [WA.accountID]: { chats: 5, groups: 1, unreadChats: 3, unreadMessages: 5, lowPriority: 1, archived: 1, muted: 1, lastActivity: '2026-01-02T08:00:00.000Z' },
    other: { chats: 1, groups: 0, unreadChats: 1, unreadMessages: 1, lowPriority: 0, archived: 0, muted: 0, lastActivity: null },
  });
});

test('recent chats: newest first, at most n, titles and flags only', () => {
  const r = recentOf(
    [
      { id: '!old:x', title: 'Old', type: 'group', lastActivity: '2026-01-01T00:00:00Z', unreadCount: 0, preview: { text: 'secret' } },
      { id: '!new:x', title: 'New\u0000', type: 'single', lastActivity: '2026-01-03T00:00:00Z', unreadCount: 2, isMuted: true },
      { id: '!mid:x', title: 'Mid', lastActivity: '2026-01-02T00:00:00Z', isArchived: true },
      { title: 'no id' },
    ],
    2,
  );
  assert.deepEqual(r, [
    { id: '!new:x', title: 'New', type: 'single', lastActivity: '2026-01-03T00:00:00.000Z', unreadCount: 2, isArchived: false, isLowPriority: false, isMuted: true },
    { id: '!mid:x', title: 'Mid', type: 'single', lastActivity: '2026-01-02T00:00:00.000Z', unreadCount: 0, isArchived: true, isLowPriority: false, isMuted: false },
  ]);
});

test('capabilities in plain terms: levels from 1, booleans, attachments by kind, text length', () => {
  assert.deepEqual(capabilitiesOf(undefined), []);
  assert.deepEqual(capabilitiesOf({}), []);
  assert.deepEqual(
    capabilitiesOf({
      ...WA.capabilities,
      attachments: { 'm.image': { maxSize: 16_000_000 }, 'org.matrix.msc3245.voice': { maxSize: 100 }, 'm.file': { maxSize: 100_000_000 }, 'x.unknown': {} },
      disappearingTimer: { types: ['afterSend'] },
      poll: 'yes',
    }),
    [
      { key: 'reply', supported: true },
      { key: 'edit', supported: true },
      { key: 'delete', supported: false },
      { key: 'reaction', supported: true },
      { key: 'thread', supported: false },
      { key: 'readReceipts', supported: true },
      { key: 'archive', supported: false },
      { key: 'disappearingTimer', supported: true },
      { key: 'attachments', supported: true, kinds: ['image', 'voice', 'file'], limit: 100_000_000 },
      { key: 'maxTextLength', supported: true, limit: 65536 },
    ],
  );
  assert.deepEqual(capabilitiesOf({ attachments: {} }), [{ key: 'attachments', supported: false, kinds: [] }]);
});

test('account ids in URLs: reversible, one segment of the space, look-alikes refused', () => {
  const ids = ['matrix', 'discordgo', 'slackgo.T0001-U0001', 'local-whatsapp_ba_Q0FBQUFBQkFBQUFC', 'other', 'a:b@c=d+e', 'é'];
  for (const id of ids) {
    const slug = accountSlug(id);
    assert.equal(slugAccount(slug), id, id);
    assert.deepEqual(spacePlace(networksSpace, `/networks/${slug}`), { place: slug }, id);
  }
  assert.equal(accountSlug('slackgo.T0001-U0001'), 'slackgo_2eT0001-U0001');
  assert.equal(accountSlug('local-whatsapp_ba_X'), 'local-whatsapp_5fba_5fX');
  // Not made by accountSlug: an escape of a kept character, an upper-case escape, a broken escape, bad UTF-8.
  for (const bad of ['_61', '_2E', '_2', 'a_', '_ff', '', 'a.b', 'a/b']) assert.equal(slugAccount(bad), null, bad);
});
