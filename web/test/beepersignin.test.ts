import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beeperSignIn, checkNeedsLogin, maskEmail, parseTokenRecord, requestCode, setupClient, SignInError, startSignIn, submitCode, type SignInIO } from '../server/beepersignin.js';

// Signing beeper-server in (server/beepersignin.ts, cli.js beeper signin) against a fake beeper-server: the setup
// routes in order, the token written once to a new 0400 file (or, --data, a 0600 record replaced atomically) and never
// said, every refusal leaving no file, and the steps on their own as the beeper package's in-app sign-in runs them
// (ext/beeper/test/setup.test.ts, against the stateful fake of test/fakebeeper.ts).

const TOKEN = 'syt_fake_secret_token_value';
type Reply = [number, unknown?];
interface Fake {
  setup: (auth: string | undefined) => Reply;
  start: () => Reply;
  email: (body: Record<string, unknown>) => Reply;
  response: (body: Record<string, unknown>) => Reply;
}
let fake: Fake;
let calls: string[];
let server: Server;
let upstream: string;

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c));
    req.on('end', () => {
      calls.push(`${req.method} ${req.url}`);
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const route = `${req.method} ${req.url}`;
      const [status, json] =
        route === 'GET /v1/app/setup'
          ? fake.setup(req.headers.authorization)
          : route === 'POST /v1/app/setup/start'
            ? fake.start()
            : route === 'POST /v1/app/setup/email'
              ? fake.email(body)
              : route === 'POST /v1/app/setup/response'
                ? fake.response(body)
                : [404, { code: 'NOT_FOUND' }];
      res.writeHead(status, json === undefined ? {} : { 'content-type': 'application/json' });
      res.end(json === undefined ? undefined : JSON.stringify(json));
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  upstream = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());

const signedIn = (): Reply => [200, { matrix: { userID: '@me:beeper.com', deviceID: 'DEVICE1', accessToken: TOKEN, homeserver: 'https://matrix.beeper.com' }, session: { state: 'initializing' } }];
beforeEach(() => {
  calls = [];
  fake = {
    setup: (auth) => (auth === `Bearer ${TOKEN}` ? [200, { state: 'needs-verification' }] : auth ? [401, { code: 'unauthorized' }] : [200, { state: 'needs-login' }]),
    start: () => [200, { setupRequestID: 'req-1', signInMethods: ['email'] }],
    email: (b) => (b.setupRequestID === 'req-1' && b.email === 'me@example.com' ? [204] : [400, { code: 'VALIDATION_ERROR' }]),
    response: (b) => (b.setupRequestID === 'req-1' && b.response === '123456' ? signedIn() : [400, { code: 'INVALID_CODE', message: 'Invalid code' }]),
  };
});

/** Scripted answers; records what was asked (and whether hidden) and everything said. */
function scripted(answers: string[]): SignInIO & { asked: [string, boolean][]; said: string[] } {
  const asked: [string, boolean][] = [];
  const said: string[] = [];
  return {
    asked,
    said,
    ask: async (q, hidden = false) => {
      asked.push([q, hidden]);
      const a = answers.shift();
      if (a === undefined) throw new Error(`unexpected question: ${q}`);
      return a;
    },
    say: (l) => said.push(l),
  };
}
const outFile = () => join(mkdtempSync(join(tmpdir(), 'klatchly-signin-')), 'beeper-token');

test('signs in: e-mail, hidden code, token written once to a new 0400 file, never said; the state read with it', async () => {
  const out = outFile();
  const io = scripted(['me@example.com', '123456']);
  const r = await beeperSignIn({ upstream: upstream + '/', out, io });
  assert.deepEqual(r, { userID: '@me:beeper.com', deviceID: 'DEVICE1', state: 'needs-verification' });
  assert.equal(readFileSync(out, 'utf8'), TOKEN);
  assert.equal(statSync(out).mode & 0o777, 0o400);
  assert.deepEqual(io.asked.map(([, hidden]) => hidden), [false, true], 'the code is asked hidden, the e-mail not');
  assert.ok(!io.said.join('\n').includes(TOKEN) && !io.said.join('\n').includes('123456'), 'neither the token nor the code is said');
  assert.deepEqual(calls, ['GET /v1/app/setup', 'POST /v1/app/setup/start', 'POST /v1/app/setup/email', 'POST /v1/app/setup/response', 'GET /v1/app/setup']);
});

test('an existing token file: refused before anything reaches beeper-server, and left as it was', async () => {
  const out = outFile();
  writeFileSync(out, 'old');
  await assert.rejects(beeperSignIn({ upstream, out, io: scripted([]) }), (e: unknown) => e instanceof SignInError && /already exists/.test(e.message));
  assert.equal(readFileSync(out, 'utf8'), 'old');
  assert.deepEqual(calls, []);
});

test('a directory that cannot be written: refused before signing in', async () => {
  await assert.rejects(beeperSignIn({ upstream, out: join(outFile(), 'missing', 'token'), io: scripted([]) }), /cannot write/);
  assert.deepEqual(calls, []);
});

test('already signed in (the setup state wants a token), or not waiting for a sign-in: refused, nothing asked', async () => {
  const out = outFile();
  fake.setup = () => [401, { code: 'unauthorized' }];
  await assert.rejects(beeperSignIn({ upstream, out, io: scripted([]) }), (e: unknown) => e instanceof SignInError && /already signed in/.test(e.message) && /empty data volume/.test(e.hint));
  fake.setup = () => [200, { state: 'ready' }];
  await assert.rejects(beeperSignIn({ upstream, out, io: scripted([]) }), /not waiting for a sign-in \(state ready\)/);
  assert.ok(!existsSync(out));
});

test('a wrong code is asked again; after the last attempt, nothing is written', async () => {
  let out = outFile();
  let io = scripted(['me@example.com', '000000', '123456']);
  await beeperSignIn({ upstream, out, io });
  assert.equal(readFileSync(out, 'utf8'), TOKEN);
  assert.match(io.said.join('\n'), /Not accepted \(HTTP 400 INVALID_CODE: Invalid code\)/);

  out = outFile();
  io = scripted(['me@example.com', '1', '2']);
  await assert.rejects(beeperSignIn({ upstream, out, io, attempts: 2 }), (e: unknown) => e instanceof SignInError && /not accepted/.test(e.message) && /Nothing was written/.test(e.hint));
  assert.ok(!existsSync(out));
});

test('no account for the address: refused (the account is created in the official app), nothing written', async () => {
  const out = outFile();
  fake.response = () => [200, { registrationRequired: true, leadToken: 'lead', usernameSuggestions: ['me'] }];
  await assert.rejects(beeperSignIn({ upstream, out, io: scripted(['me@example.com', '123456']) }), (e: unknown) => e instanceof SignInError && /no Beeper account/.test(e.message) && /official Beeper app/.test(e.hint));
  assert.ok(!existsSync(out));
});

test('Beeper refuses to send a code, or offers no e-mail sign-in: the refusal is said with its code', async () => {
  const out = outFile();
  fake.email = () => [429, { code: 'TOO_MANY_REQUESTS', message: 'Slow down' }];
  await assert.rejects(beeperSignIn({ upstream, out, io: scripted(['me@example.com']) }), /did not send a code: HTTP 429 TOO_MANY_REQUESTS: Slow down/);
  await assert.rejects(beeperSignIn({ upstream, out, io: scripted(['not an address']) }), /not an e-mail address/);
  fake.start = () => [200, { setupRequestID: 'req-1', signInMethods: ['passkey'] }];
  await assert.rejects(beeperSignIn({ upstream, out, io: scripted([]) }), /no sign-in by e-mail code/);
  assert.ok(!existsSync(out));
});

test('beeper-server not reachable: says so, with what to start', async () => {
  const out = outFile();
  await assert.rejects(beeperSignIn({ upstream: 'http://127.0.0.1:1', out, io: scripted([]) }), (e: unknown) => e instanceof SignInError && /not reachable/.test(e.message) && /docker compose up -d beeper-server/.test(e.hint));
  assert.ok(!existsSync(out));
});

test('--data: the token written as a record (JSON, 0600) over an existing data token, atomically; never said', async () => {
  const out = outFile();
  writeFileSync(out, '{"token":"old"}', { mode: 0o600 });
  const io = scripted(['me@example.com', '123456']);
  const r = await beeperSignIn({ upstream, out, io, record: true });
  assert.equal(r.userID, '@me:beeper.com');
  const rec = parseTokenRecord(readFileSync(out, 'utf8'));
  assert.deepEqual({ ...rec, savedAt: '' }, { token: TOKEN, userID: '@me:beeper.com', deviceID: 'DEVICE1', savedAt: '' });
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dirname(out)), ['beeper-token'], 'no temporary file left');
  assert.ok(!io.said.join('\n').includes(TOKEN));
});

test('the steps on their own (the in-app sign-in): masked addresses, refusals with machine-readable codes', async () => {
  assert.equal(maskEmail('me@example.com'), 'm***@example.com');
  assert.equal(maskEmail('nobody'), '***');
  const c = setupClient(upstream);
  await checkNeedsLogin(c);
  const { requestID } = await startSignIn(c);
  await assert.rejects(requestCode(c, requestID, 'x'), (e: unknown) => e instanceof SignInError && e.code === 'bad_email');
  await requestCode(c, requestID, 'me@example.com');
  assert.deepEqual(await submitCode(c, requestID, '000000'), { kind: 'rejected', said: 'HTTP 400 INVALID_CODE: Invalid code', retry: true });
  const ok = await submitCode(c, requestID, '123456');
  assert.equal(ok.kind === 'token' && ok.token, TOKEN);
  fake.setup = () => [401, {}];
  await assert.rejects(checkNeedsLogin(c), (e: unknown) => e instanceof SignInError && e.code === 'already_signed_in');
  fake.setup = () => [200, { state: 'needs-verification' }];
  await assert.rejects(checkNeedsLogin(c), (e: unknown) => e instanceof SignInError && e.code === 'not_signed_out' && /session was lost/.test(e.hint));
});
