// First: the former BEEP_* variables, before any module reads the environment.
import './legacyenv.js';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { get as httpsGet } from 'node:https';
import { join } from 'node:path';
import { config } from './config.js';
import { Store } from './store.js';
import { readPrivateFileAt } from './private.js';
import { addEnrollCode, liveSession, newEnrollCode, prunePush, sessionExpiry, voidKnownDevice } from './sessions.js';
import { canRemovePasskey, legacyAuth, passkeyLabel, storedOidc } from './auth.js';
import { BEEPER_DATA_TOKEN, BEEPER_IDENTITY, BEEPER_PENDING_TOKEN, beeperSignIn, parseTokenRecord, SignInError, terminalIO, writeIdentity } from './beepersignin.js';

// Administrative CLI, run inside the container: docker exec klatchly /nodejs/bin/node /app/dist/cli.js <cmd>
const dataDir = process.env.KLATCHLY_DATA_DIR || '/data';
const port = Number(process.env.PORT || '8080');
const ENROLL_TTL_MS = 10 * 60 * 1000;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const [cmd, sub, arg] = argv.filter((a) => !a.startsWith('--'));
const store = new Store(dataDir);
const iso = (t: number) => new Date(t).toISOString();

function usage(): never {
  process.stderr.write(
    'usage: cli.js enroll | codes revoke-all | sessions list|revoke <prefix>|revoke-all |\n' +
      '       passkeys list|export|rename <id> <label>|remove <id> [--force] | push list|clear | health |\n' +
      '       auth status | auth oidc unlink | beeper signin <token file> | beeper signin --data |\n' +
      '       beeper forget-token | beeper accept-pending | beeper reset-identity\n',
  );
  process.exit(2);
}

async function main(): Promise<void> {
  switch (cmd) {
    case 'enroll': {
      const code = newEnrollCode();
      store.mutate((s) => addEnrollCode(s, code, ENROLL_TTL_MS));
      const grouped = code.match(/.{5}/g)!.join('-');
      process.stdout.write(`${grouped}\n(valid 10 minutes, single use; open /enroll: add a passkey, or link the OIDC provider's account)\n`);
      return;
    }
    case 'codes': {
      if (sub !== 'revoke-all') return usage();
      const n = store.mutate((s) => {
        const n = s.enrollCodes.length;
        s.enrollCodes = [];
        return n;
      });
      process.stdout.write(`revoked ${n} enrollment code(s)\n`);
      return;
    }
    case 'sessions': {
      if (sub === 'list') {
        const now = Date.now();
        const list = store.read().sessions.filter((s) => liveSession(s, now));
        if (!list.length) process.stdout.write('no active sessions\n');
        for (const s of list) {
          process.stdout.write(
            `${s.hash.slice(0, 12)}  created ${iso(s.createdAt)}  last seen ${iso(s.lastSeen)}  expires ${iso(sessionExpiry(s))}  ${s.device ?? '-'}\n`,
          );
        }
        return;
      }
      if (sub === 'revoke' && arg && /^[0-9a-f]{6,64}$/.test(arg)) {
        const r = store.mutate((s) => {
          const match = s.sessions.filter((x) => x.hash.startsWith(arg));
          if (match.length !== 1) return match.length;
          s.sessions = s.sessions.filter((x) => x !== match[0]);
          voidKnownDevice(s, match[0]!.kd); // its known-device cookie too (server/device.ts)
          prunePush(s);
          return 1;
        });
        process.stdout.write(r === 1 ? 'revoked; its sockets close within 30 s\n' : r ? 'ambiguous prefix\n' : 'not found\n');
        process.exitCode = r === 1 ? 0 : 1;
        return;
      }
      if (sub === 'revoke-all') {
        const n = store.mutate((s) => {
          const n = s.sessions.length;
          s.sessions = [];
          s.push = [];
          delete s.deviceKey; // known-device cookies void too (server/device.ts)
          delete s.voidDevices;
          return n;
        });
        process.stdout.write(`revoked ${n} session(s); open sockets close within 30 s\n`);
        return;
      }
      return usage();
    }
    case 'passkeys': {
      if (sub === 'list') {
        const list = store.read().credentials;
        if (!list.length) process.stdout.write('no passkeys\n');
        for (const c of list) {
          process.stdout.write(`${c.id}  label=${c.label}  created ${c.createdAt}  last used ${c.lastUsedAt ?? '-'}  from ${c.addedFrom ?? '-'}\n`);
        }
        return;
      }
      if (sub === 'export') {
        // The public half of each passkey, with the sites they sign for: for a service that checks the owner's passkey
        // itself (the Deck door's `login_passkeys`, docs/deck.md). Public keys only: nothing here signs anything.
        const out = {
          rp_ids: [...new Set(config().sites.map((x) => x.rpID))],
          origins: config().sites.map((x) => x.origin),
          credentials: store.read().credentials.map((c) => ({ id: c.id, public_key: c.publicKey, label: c.label })),
        };
        process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
        return;
      }
      if (sub === 'rename' && arg) {
        const label = passkeyLabel(argv.filter((a) => !a.startsWith('--')).slice(3).join(' '));
        if (!label) return usage();
        const found = store.mutate((s) => {
          const k = s.credentials.find((c) => c.id === arg);
          if (k) k.label = label;
          return !!k;
        });
        process.stdout.write(found ? `renamed: ${label}\n` : 'not found\n');
        process.exitCode = found ? 0 : 1;
        return;
      }
      if (sub === 'remove' && arg) {
        // The last passkey only with --force: then no one can sign in until `enroll` adds one.
        const guard = store.mutate((s) => {
          const g = canRemovePasskey(s, arg);
          if (g === 'not_found' || (g === 'last_passkey' && !flags.has('--force'))) return g;
          s.credentials = s.credentials.filter((c) => c.id !== arg);
          return null;
        });
        if (guard === 'last_passkey') {
          process.stderr.write('refused: this is the last passkey (enroll another first; --force: then nobody can sign in until `enroll`)\n');
          process.exitCode = 1;
          return;
        }
        process.stdout.write(guard ? 'not found\n' : 'removed\n');
        process.exitCode = guard ? 1 : 0;
        return;
      }
      return usage();
    }
    case 'push': {
      if (sub === 'list') {
        const list = store.read().push ?? [];
        if (!list.length) process.stdout.write('no push subscriptions\n');
        for (const p of list) {
          // Host only: the endpoint path is a secret capability, keys are never printed.
          const host = new URL(p.endpoint).hostname;
          process.stdout.write(`${p.id}  session ${p.sessionHash.slice(0, 12)}  ${host}  lang ${p.lang ?? '-'}  ${p.declarative ? 'declarative' : 'legacy-sw'}  created ${iso(p.createdAt)}\n`);
        }
        return;
      }
      if (sub === 'clear') {
        const n = store.mutate((s) => {
          const n = s.push?.length ?? 0;
          s.push = [];
          return n;
        });
        process.stdout.write(`removed ${n} push subscription(s)\n`);
        return;
      }
      return usage();
    }
    case 'auth':
      return authCommand();
    case 'beeper':
      if (sub === 'forget-token' && !arg) return forgetDataToken();
      if (sub === 'accept-pending' && !arg) return acceptPending();
      if (sub === 'reset-identity' && !arg) return resetIdentity();
      if (sub !== 'signin') return usage();
      // --data: the data token of the data volume (the beeper package prefers it and picks it up without a restart).
      if (flags.has('--data')) return arg ? usage() : beeperSignInCommand(join(dataDir, BEEPER_DATA_TOKEN), true);
      if (!arg) return usage();
      return beeperSignInCommand(arg, false);
    case 'health': {
      // Native HTTPS (KLATCHLY_TLS_CERT): its certificate names the public host, not 127.0.0.1; not checked here.
      const ok = process.env.KLATCHLY_TLS_CERT ? await httpsHealth() : (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(4000) })).ok;
      process.exitCode = ok ? 0 : 1;
      return;
    }
    default:
      usage();
  }
}

/**
 * Passkeys, and the OIDC provider (auth.ts, oidc.ts): what signs in, and what an old state file still held (dropped
 * at the server's next start). `auth oidc unlink`: the linked identity no longer signs in (its sessions stay).
 */
function authCommand(): void {
  if (sub === 'oidc' && arg === 'unlink') {
    const before = store.mutate((s) => {
      const o = storedOidc(s);
      if (o) s.auth = { mode: 'passkey' };
      return o;
    });
    process.stdout.write(before ? `unlinked ${before.iss} ${before.sub} (its sessions stay: sessions revoke-all to sign them out)\n` : 'no OIDC account linked\n');
    process.exitCode = before ? 0 : 1;
    return;
  }
  if (sub !== 'status') return usage();
  const state = store.read();
  const legacy = legacyAuth(state);
  const oidc = storedOidc(state);
  const issuer = process.env.KLATCHLY_OIDC_ISSUER;
  const pinned = process.env.KLATCHLY_OIDC_ALLOWED_SUB;
  process.stdout.write(
    `mode passkey\npasskeys ${state.credentials.length}${state.credentials.length ? '' : ' (none: cli.js enroll, then /enroll)'}\n` +
      `oidc ${issuer ? `provider ${issuer}` : 'off (KLATCHLY_OIDC_ISSUER unset)'}\n` +
      (oidc ? `oidc linked ${oidc.iss} subject ${oidc.sub} since ${oidc.linkedAt}\n` : issuer ? 'oidc linked none (cli.js enroll, then on /enroll choose the provider)\n' : '') +
      (pinned ? `oidc pinned by KLATCHLY_OIDC_ALLOWED_SUB: subject ${pinned}\n` : '') +
      (legacy ? `stored mode ${legacy}: removed, the server falls back to passkeys at start\n` : ''),
  );
}

/**
 * Signing beeper-server in (beepersignin.ts: never signed in, or its session lost), run on the Compose network by
 * scripts/beeper-signin.sh: asks for the e-mail and the code, writes the token to a new file (0400) or, with --data,
 * to the data token of the data volume (0600, replaced atomically), never prints it.
 */
async function beeperSignInCommand(out: string, record: boolean): Promise<void> {
  const io = terminalIO();
  try {
    const r = await beeperSignIn({ upstream: process.env.KLATCHLY_UPSTREAM || 'http://beeper-server:23373', out, io, record });
    io.say(`Signed in: ${r.userID || '?'}, device ${r.deviceID || '?'}, state ${r.state || '?'}. Token written (mode ${record ? '0600' : '0400'}), never shown.`);
    // A different account signed in from the terminal is the owner's choice: no token waits aside any more.
    if (record) rmSync(join(dataDir, BEEPER_PENDING_TOKEN), { force: true });
    // The terminal decides the account: it becomes the expected one (the in-app sign-in's same-account guard).
    if (record && r.userID) writeIdentity(join(dataDir, BEEPER_IDENTITY), { userID: r.userID, deviceID: r.deviceID });
    if (record) io.say('Klatchly picks the new token up within a minute (no restart).');
  } catch (e) {
    if (!(e instanceof SignInError)) throw e;
    process.stderr.write(`sign-in failed: ${e.message}\n${e.hint}\n`);
    process.exitCode = 1;
  } finally {
    io.close();
  }
}

/**
 * Removes the data token (and a token the in-app sign-in kept aside for another account): Klatchly falls back to the
 * mounted token file (KLATCHLY_TOKEN_FILE) within a minute.
 */
function forgetDataToken(): void {
  let n = 0;
  // The expected account goes too: Klatchly records it again from the token it then uses.
  for (const name of [BEEPER_DATA_TOKEN, BEEPER_PENDING_TOKEN, BEEPER_IDENTITY]) {
    const file = join(dataDir, name);
    try {
      rmSync(file);
      n++;
      process.stdout.write(`removed ${name}\n`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  if (!n) process.stdout.write('no data token\n');
}

/**
 * The owner's choice, from the terminal only: the token the in-app sign-in kept aside because it is ANOTHER account's
 * (beeper-token.pending.json) becomes the data token, used from now on (within a minute, no restart).
 */
function acceptPending(): void {
  const pending = join(dataDir, BEEPER_PENDING_TOKEN);
  if (!existsSync(pending)) {
    process.stdout.write('no token waits aside\n');
    process.exitCode = 1;
    return;
  }
  const record = parseTokenRecord(readPrivateFileAt(pending) ?? '');
  renameSync(pending, join(dataDir, BEEPER_DATA_TOKEN));
  // That account is the expected one from now on.
  if (record?.userID) writeIdentity(join(dataDir, BEEPER_IDENTITY), { userID: record.userID, deviceID: record.deviceID });
  process.stdout.write(`${BEEPER_PENDING_TOKEN} is now the data token (${BEEPER_DATA_TOKEN}); Klatchly uses it within a minute\n`);
}

/**
 * Forgets the account Klatchly expects (after the token file was replaced with another account's from the terminal):
 * it is recorded again from the token in use at the next check.
 */
function resetIdentity(): void {
  rmSync(join(dataDir, BEEPER_IDENTITY), { force: true });
  process.stdout.write(`removed ${BEEPER_IDENTITY}: the account in use becomes the expected one at the next check\n`);
}

function httpsHealth(): Promise<boolean> {
  return new Promise((ok) => {
    const req = httpsGet({ host: '127.0.0.1', port, path: '/healthz', rejectUnauthorized: false, timeout: 4000 }, (res) => {
      res.resume();
      ok(res.statusCode === 200);
    });
    req.on('error', () => ok(false));
    req.on('timeout', () => req.destroy());
  });
}

main().catch((e: unknown) => {
  process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
