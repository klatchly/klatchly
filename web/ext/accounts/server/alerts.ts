// When an account is in trouble (a reconnect needed, stuck, or no longer listed: missing), every device is told once
// it has lasted ALERT_AFTER_MS, reminded every REMIND_EVERY_MS while it lasts, and told once it is back (connected
// again). As the beeper package's beeper-server health alerts (ext/beeper/server/health.ts), per account. Pure: the
// routes (routes.ts) feed it what the sources list now and keep its map in accounts.json (account ids and times only).

import type { AccountView } from '../shapes.js';

export const ALERT_AFTER_MS = 3 * 60_000;
export const REMIND_EVERY_MS = 24 * 3600_000;

/** Per account in trouble: since when, whether it was alerted, the last alert or reminder (ms). */
export interface AccountAlert {
  since: number;
  alerted?: true;
  lastSentAt?: number;
}
export type AlertMap = Record<string, AccountAlert>;

export type AlertKind = 'alert' | 'reminder' | 'recovered';

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A map read back from the data volume: well-formed entries only. */
export function parseAlerts(raw: unknown): AlertMap {
  const out: AlertMap = {};
  if (!isObj(raw)) return out;
  for (const [id, e] of Object.entries(raw)) {
    if (id.length > 200 || !isObj(e) || !Number.isFinite(e.since)) continue;
    out[id] = { since: e.since as number, ...(e.alerted === true ? { alerted: true as const } : {}), ...(Number.isFinite(e.lastSentAt) ? { lastSentAt: e.lastSentAt as number } : {}) };
  }
  return out;
}

/**
 * What nextAlerts takes from the accounts shown: in trouble; fine (connected again: the only "back"); and held, whose
 * entry stays as it is: those on their way (busy: connecting, backfilling, a status not given), as a bridge that
 * retries reports connecting before it fails again (no "back" then a new alert on each try), and the `held` given
 * (a source that does not answer).
 */
export function alertInputs(views: readonly Pick<AccountView, 'accountID' | 'health'>[], held: Iterable<string>): { trouble: string[]; fine: Set<string>; held: Set<string> } {
  const out = { trouble: [] as string[], fine: new Set<string>(), held: new Set(held) };
  for (const a of views) {
    if (a.health === 'trouble') out.trouble.push(a.accountID);
    else if (a.health === 'ok') out.fine.add(a.accountID);
    else if (a.health === 'busy') out.held.add(a.accountID);
  }
  return out;
}

/**
 * The next map and the pushes due. `trouble`: the accounts in trouble now; `fine`: those listed and connected now; any
 * other account (forgotten, gone, turned off) loses its entry quietly, unless it is held (`unknown`: its source does
 * not answer, or it is on its way: alertInputs), which keeps it as it was.
 */
export function nextAlerts(
  prev: AlertMap,
  trouble: readonly string[],
  fine: ReadonlySet<string>,
  unknown: ReadonlySet<string>,
  now: number,
): { next: AlertMap; pushes: { id: string; kind: AlertKind }[]; changed: boolean } {
  const next: AlertMap = {};
  const pushes: { id: string; kind: AlertKind }[] = [];
  let changed = false;
  for (const id of trouble) {
    const p = prev[id];
    const e: AccountAlert = p ? { ...p } : { since: now };
    if (!p) changed = true;
    if (!e.alerted && now - e.since >= ALERT_AFTER_MS) {
      Object.assign(e, { alerted: true, lastSentAt: now });
      pushes.push({ id, kind: 'alert' });
      changed = true;
    } else if (e.alerted && now - (e.lastSentAt ?? e.since) >= REMIND_EVERY_MS) {
      e.lastSentAt = now;
      pushes.push({ id, kind: 'reminder' });
      changed = true;
    }
    next[id] = e;
  }
  for (const [id, p] of Object.entries(prev)) {
    if (id in next) continue;
    if (unknown.has(id)) {
      next[id] = p;
      continue;
    }
    changed = true;
    if (p.alerted && fine.has(id)) pushes.push({ id, kind: 'recovered' });
  }
  return { next, pushes, changed };
}
