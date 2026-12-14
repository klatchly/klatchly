# beeper-server: build, first sign-in, operation

beeper-server is the official headless Beeper (the Linux build of Beeper Desktop without its interface): it keeps the
Beeper account's session, the end-to-end encryption keys and the bridges, and serves the Desktop API on port 23373.
Klatchly only talks to it, with a token (the "Beeper token") read from a secret file.

This guide covers what is done once (build, sign in to the account, verify the device, create the token file) and
what is done again (check, back up, restore, upgrade, troubleshoot). The Compose side (`.env`, reverse proxy, first
passkey) is in [self-hosting.md](self-hosting.md).

Legend:

- **verified**: observed on the images `beeper-server:4.3.284` and `4.3.352` in a throwaway container without network
  (`--network none`, empty data directory), or read in the repository's code and configuration;
- **to verify on reinstall**: written from the API specification (`GET /v1/spec`, unchanged on these points from
  4.3.229 to 4.3.352) and the notes of a first installation, without being replayable offline: signing in and
  verifying necessarily talk to Beeper's servers. Corrections are welcome.

> **Security rule 1.** A beeper-server that is **signed out** lets anyone who reaches its port sign it in to **their
> own** account: one never signed in, and also one that **lost its session** (Beeper signed it out, its device was
> removed from the account). Once signed in, its token is the account's access token. Port 23373 is therefore never
> published and never put behind a proxy: only the Compose network reaches it (see the header of `compose.yml`), and
> any container on that network could sign a signed-out beeper-server in. Klatchly watches for it (§ 4.2: a banner,
> a notification to every device) so that it is never left signed out for long. Every command below goes through
> that network, from a throwaway container.

> **Rule 2.** No command in this guide prints the token, the code received by e-mail or the recovery key. Secret
> files are named, never `cat`-ed, never pasted into an issue.

## 1. Requirements

| What | Detail |
|---|---|
| Docker with Compose v2 | The commands use `docker compose`. |
| Linux x86-64 | The official build is `linux-x64`; the base image needs glibc ≥ 2.34 (Debian 13 in `server/Dockerfile`). |
| Memory | `mem_limit: 1536m` in `compose.yml`; the database grows with the history and the media. |
| A Beeper account | Or an e-mail address to create one (step 4). |
| Another device already signed in to the account (Beeper Desktop or mobile) | For the emoji verification (step 5). Otherwise, the account's recovery key. |
| An otherwise unused uid for the containers | `KLATCHLY_UID` / `KLATCHLY_GID` in `.env` (default `10001`). They give `user:` and the build arguments of `compose.yml`; the beeper-server image runs as that uid too. |
| `python3` on the host | For `scripts/beeper-signin.sh` (it reads the resolved Compose configuration; step 4). |
| `sudo`, unless you run it as root, or as `KLATCHLY_UID` with write access to the token's directory | For `scripts/beeper-signin.sh`: the token file is created owned by `KLATCHLY_UID` (step 4); every write in its directory then goes through `sudo`. |

Compose project name: `COMPOSE_PROJECT_NAME` in `.env` (default `klatchly`). Volumes and the network take it as a prefix:
`klatchly_beeper-data`, `klatchly_default`. If you chose another name, replace `klatchly_` everywhere below.

## 2. Build the image (verified)

`server/Dockerfile` builds the image from Beeper's official Linux archive, `beeper-server-<version>-linux-x64.tar.gz`,
downloaded from Beeper's servers (`beeper-desktop.download.beeper.com`, over HTTPS) when you build it. Nothing from
Beeper is in this repository.

**Which build.** Two build arguments, which `compose.yml` takes from `.env`:

| `.env` | Build | Checked against |
|---|---|---|
| `BEEPER_VERSION` and `BEEPER_SHA256` unset (default) | Beeper's current stable build, as named by its update feed (`https://api.beeper.com/desktop/update-feed.json?bundleID=com.automattic.beeper.server&platform=linux&channel=stable&arch=x64`). The feed is read again at every build: a new release is picked up by the next `docker compose build beeper-server`, an unchanged feed keeps the build cache. | The SHA-512 the feed publishes for that archive (and its size). |
| `BEEPER_VERSION=<x.y.z>` and `BEEPER_SHA256=<64 hex>` | Exactly that build; the feed is not read (reproducible builds). | That SHA-256. |

The image is tagged `beeper-server:<BEEPER_VERSION>` (`beeper-server:latest` by default), and `/opt/beeper/BUILD` in
the image records what was fetched: the reliable way to read the two values that pin a build is

```sh
docker run --rm --entrypoint cat beeper-server:latest /opt/beeper/BUILD   # or :<BEEPER_VERSION>
# version=4.3.352
# sha256=6484…52e0
# checked-against=the SHA-512 published by Beeper's update feed
```

A build that downloads also prints them (`To pin this build: BEEPER_VERSION=4.3.352 BEEPER_SHA256=6484…52e0`), but
not a build served from the cache, and BuildKit folds that output away unless `--progress=plain`. The feed and the archive both come from Beeper over HTTPS: the
feed's SHA-512 catches a corrupted or swapped download, but Beeper publishes no signature to check them against. Pin
a build when you want to rebuild exactly the one you have been running.

**Unpacked at build time.** The binary is a single Node executable: on its first start it would unpack its embedded
application into `$XDG_CACHE_HOME/BeeperServer/<version key>/` (marked with a `.complete` file) and reuse it
afterwards. `server/unpack.py` does the same at build time, into `/opt/beeper/cache`: it reads what the launcher itself
reads (the cache name and key, the embedded payload) and decompiles nothing. The binary and the unpacked application
are owned by root, so the server cannot modify its own code; the container runs with a read-only file system
(`read_only: true`) where `/data` (volume `beeper-data`) and a `/tmp` tmpfs are the only writable places; and the
first start is quicker. If a new Beeper release changes this layout, the build stops (`launcher not found`, `server.mjs
missing from payload`) before anything is replaced: pin the last version that built (§ 9) and report it.

```sh
docker compose build beeper-server      # image beeper-server:<BEEPER_VERSION>, or beeper-server:latest
```

What the image sets (verified in the container):

| Setting | Value | Role |
|---|---|---|
| `BEEPER_SERVER_DATA_DIR` | `/data` | Data: session, E2EE keys, SQLite databases, media, logs. Volume `beeper-data`. |
| `HOME` | `/data` | |
| `HOST`, `PORT` | `0.0.0.0`, `23373` | Listening; reachable only from the Compose network. |
| `XDG_CACHE_HOME` | `/opt/beeper/cache` | The application, unpacked at build time (read-only, owned by root). |
| User | `KLATCHLY_UID:KLATCHLY_GID` | `/data` created 0700 for it (a new named volume inherits that). |
| `HEALTHCHECK` | TCP connection to port 23373 | "healthy" means "listening", **not** "signed in" (see § 7). |
| `ENTRYPOINT` | `/opt/beeper/beeper-server` | |

The binary has **no `--help` or `--version` option**: it ignores its arguments and starts the server (verified). The
version is read from `GET /v1/info`, the `X-Beeper-Desktop-Version` response header, or `/opt/beeper/BUILD`.

Upgrading from an image that unpacked itself on first start (Klatchly 0.28.0 and older): the `beeper-cache` volume
is no longer used. Once the new image runs, remove it: `docker volume rm klatchly_beeper-cache`.

## 3. First start (verified)

Start **beeper-server alone**: Klatchly cannot start until the token file exists (the `beeper_token` secret of
`compose.yml` points at `BEEPER_TOKEN_PATH` in `.env`, and the `beeper` package refuses to start without a token:
"token file missing or empty (KLATCHLY_TOKEN_FILE)").

```sh
docker compose up -d beeper-server
docker compose ps beeper-server         # wait for "healthy" (port open in about 4 s)
```

On its first start, beeper-server creates in `/data`: `account.db`, `index.db`, `migration-version`, `media/`,
`sdk-tmp/`, `logs/` (`beeper-server/`, `sdk/`, `sqlite_worker-*/`), `worker-log.log` and an anonymous telemetry id
(`rudderstack-anonymous-id.txt`). The named volume inherits the image's ownership (`KLATCHLY_UID`, 0700). With a host
directory instead of the volume, give it to that uid first
(`sudo install -d -o "$KLATCHLY_UID" -g "$KLATCHLY_GID" -m 0700 <directory>`).

### Calling the API

The port is not published, so the API is reached from a throwaway container attached to the Compose network. Define,
in your shell, from the repository root:

```sh
NET=klatchly_default
BS=http://beeper-server:23373
CURL=curlimages/curl:8.11.1
# Without the token (before signing in): reads a request body from standard input when needed.
bs_anon() { docker run --rm -i --network "$NET" "$CURL" -sS "$@"; }
# With the token: the file (0400, owned by KLATCHLY_UID) is mounted read-only and read inside the container, as that
# uid; it is never passed as an argument on the host.
bs() { docker run --rm -i --network "$NET" -u "$KLATCHLY_UID:$KLATCHLY_GID" -v "$PWD/secrets/beeper-token:/t:ro" \
  --entrypoint sh "$CURL" -c 'exec curl -sS -H "Authorization: Bearer $(cat /t)" "$@"' sh "$@"; }
KLATCHLY_UID=10001 KLATCHLY_GID=10001   # those of .env
```

Check (verified):

```sh
bs_anon "$BS/v1/info"         # {"app":{"name":"Beeper","version":"4.3.284",…},"server":{"status":"running",…}}
bs_anon "$BS/v1/app/setup"    # {"state":"needs-login",…}: not signed in yet
bs_anon "$BS/v1/accounts"     # 401 {"code":"unauthorized"}: every other route needs the token
```

Both functions were tried against a throwaway beeper-server on an `--internal` network: `bs` with a fake token gets
`401 {"message":"Invalid token"}` (the token is sent), and `POST /v1/app/setup/email` with an empty body answers
`400 VALIDATION_ERROR` without asking for a token.

`GET /v1/app/setup` is public **before** signing in (that is how an app finds out it must sign in); afterwards it
needs the token.

## 4. Sign in to the Beeper account (tested against a fake beeper-server; to verify on reinstall)

The `POST /v1/app/setup/*` routes need no token (hence rule 1). They chain: start a request, receive a code by
e-mail, send it back. The final response holds the account's token **once** (`matrix.accessToken`, "returned once
for first-party app setup"). `scripts/beeper-signin.sh` runs this flow and writes the token straight into the file
Klatchly reads, without printing it. With beeper-server started (§ 3) and the klatchly image built, from the directory
of `compose.yml`, in a terminal:

```sh
scripts/beeper-signin.sh
```

1. It reads the resolved Compose configuration (`docker compose config`) and refuses to go on if beeper-server
   publishes a port, if beeper-server is not running, or if the klatchly image is missing.
2. If the token file (`BEEPER_TOKEN_PATH`) already exists, it asks before going on; the old file is only moved aside,
   as `<name>.replaced-<date>`, once a new token has been written. (A new sign-in works on a beeper-server that is
   signed out: never signed in, or one that lost its session, whose `GET /v1/app/setup` without a token answers
   `needs-login`. It is signed in again in place, as a new device of the account; its data volume is kept.)
3. It runs `cli.js beeper signin` in a throwaway container of the klatchly image, on the Compose network, as
   `KLATCHLY_UID`, read-only and with no capabilities. That command checks that beeper-server is waiting for a sign-in
   (`GET /v1/app/setup`: `needs-login`), asks for the e-mail address of your Beeper account, has Beeper send a code,
   and asks for the code without echoing it (three tries).
4. The token is written to a new file, mode 0400, owned by `KLATCHLY_UID:KLATCHLY_GID` (never overwritten), checked
   with one call to `GET /v1/app/setup`, and moved to `BEEPER_TOKEN_PATH` (every write in that directory with `sudo`, unless you are root, or that uid with write access to it).
   Only the user id, the device id and the setup state are printed. Note the device id: it is the one in the
   account's device list, and the one to compare during verification (§ 5).

If something fails, nothing is written and your existing files stay as they were. The message says what happened:

| Message | What to do |
|---|---|
| `beeper-server publishes a port` | Remove the `ports:` of beeper-server (usually in `compose.override.yml`), `docker compose up -d beeper-server`, run again. |
| `beeper-server is not running` / `not reachable` | `docker compose up -d beeper-server`, wait for `healthy` (`docker compose ps`). |
| `image … not found` / `no sign-in command` | `docker compose build klatchly` from this checkout. |
| `already signed in to an account` | beeper-server is signed in, and its token was given once, at that sign-in. If you no longer have it, start over from an empty data volume (§ 8, a new device), and remove the old device in Beeper → Settings → Devices. (A beeper-server that lost its session is not in this case: it answers `needs-login` and is signed in again in place.) |
| `Beeper did not send a code` (`HTTP 429`…) | Check the address; wait a few minutes before trying again. |
| `the code was not accepted` | Run again for a new code. |
| `there is no Beeper account for this address` | Create the account in the official Beeper app (§ 4.1), then run again. |
| `cannot write in …` / `could not write …` | The token file's directory must exist; with `could not write` after a sign-in, the token is lost: start over from an empty volume. |

Notes:

- `secrets/` is ignored by git (`.gitignore`).
- The command's code is in `web/server/beepersignin.ts` (with its tests against a fake beeper-server in
  `web/test/beepersignin.test.ts`), the wrapper in `scripts/beeper-signin.sh`.
- The API also offers an OAuth2 PKCE flow (`/oauth/authorize`, `/oauth/token`, scopes `read` / `write`) meant for
  MCP clients; it has not been tried here.

Options of the script: `--data` writes the token to Klatchly's data volume instead of the token file
(`beeper-token.json`, mode 0600, through `docker compose run` of the klatchly service): Klatchly prefers it and uses it
within a minute, without a restart (§ 6). `--forget-data-token` removes it (Klatchly goes back to the token file);
`--accept-pending` is the terminal's answer to § 4.3.

### 4.1 Create an account (to verify)

If the code step answers `registrationRequired`, there is no account for that address. Registration goes through
`POST /v1/app/setup/register` with `{"setupRequestID", "leadToken", "username", "acceptTerms": true}`, which means
accepting Beeper's terms: `scripts/beeper-signin.sh` does not do it for you. Create the account in the official Beeper
app, then run the script again.

### 4.2 Signing in again from Klatchly (Settings → Beeper)

When beeper-server loses its session (it happened on 2026-11-27: `GET /v1/app/setup` answered `needs-login`, the token
got 401), Klatchly sees it within a minute (at once when a call or its event socket is refused with 401, otherwise
every 45 s while something is wrong, every 10 s while it syncs or waits for verification, every 5 minutes while
all is well; a token file changed from the terminal is seen within 30 s), and:

- shows a banner over the chat list ("Beeper is signed out — Fix", "Waiting for device verification"), and a dot on
  the Settings button; calls answer 502 `beeper_signed_out` (never 401/403) and its event socket waits instead of
  reconnecting blindly;
- notifies every device once the state has lasted about 3 minutes, again every 24 hours while it lasts, and once
  "back to normal" (`data/beeper-health.json` keeps track: a restart does not notify again);
- offers, in **Settings → Beeper**, everything to fix it from a phone: the state (account, device, verified, first
  sync, beeper-server's version, which token is in use), then a single column of steps: **Sign in** (the e-mail
  address, then the code Beeper sends), **Verify** (with another device: the emojis to compare, or with the recovery
  key), **Syncing**, **Ready**.

Every action there needs a recent sign-in to Klatchly or a passkey confirmation (step-up), and is limited (3 sign-ins
per 15 minutes, 3 codes per sign-in, 5 recovery keys per hour, 30 verification actions per minute). The token goes to
Klatchly's data volume (`beeper-token.json`, 0600) and is used at once: the sockets reconnect with it, no container is
recreated. The browser never gets it; the code, the token and the recovery key are never logged nor kept (but the
token), the e-mail address only masked (`m***@example.com`). Every sign-in from Klatchly notifies the other devices
and is logged with the account and device ids.

Which token is used: the first one beeper-server accepts, the data token first, then the token file
(`KLATCHLY_TOKEN_FILE`); the log and Settings → Beeper say which. `KLATCHLY_BEEPER_INAPP_SETUP=0` turns the sign-in
and verification off in the app (the page then only shows the state).

Still terminal-only: a different account (§ 4.3), creating an account (§ 4.1), resetting the recovery key and setting
up cross-signing (§ 5.2), and a beeper-server signed in with a token Klatchly does not hold ("token-rejected").

### 4.3 Signed in to ANOTHER account

Klatchly records the account it expects (`data/beeper-identity.json`, 0600) and shows it before a sign-in ("Expected
account: @…"). How it is set, and who may change it:

- recorded once, from the data token's record (it names its account), or else from the first check whose token
  beeper-server accepts (in any state: the account is known before `ready`);
- on a new install (no account recorded and no token at all), the first sign-in from the app becomes the expected
  account, recorded at once;
- with no account recorded but a token there (an install from before this rule, found signed out), the app does not
  sign in at all: sign in from the terminal (`scripts/beeper-signin.sh --data`);
- the app **never replaces** it with another account: a token in use that reads as another account is logged and
  every device is notified, and the expected account stays. Only the terminal changes it: `signin --data` and
  `accept-pending` record their account, `forget-token` and `cli.js beeper reset-identity` remove it (it is then
  recorded again from the token in use). A sign-in from the app that ends on **another** account is never
used by the app: its token is kept aside (`beeper-token.pending.json`, 0600), the banner says "beeper-server is now
signed in to a DIFFERENT account", every device is notified, and nothing in the app activates it. beeper-server is
then signed in to that account all the same (there is no sign-out endpoint), so decide from the terminal:

- keep that account: `docker compose run --rm --no-deps -T --entrypoint /nodejs/bin/node klatchly /app/dist/cli.js
  beeper accept-pending` (or `scripts/beeper-signin.sh --accept-pending`): it becomes the data token;
- go back to your account: stop beeper-server, start over from an empty data volume (§ 8: a new device), sign in
  (`scripts/beeper-signin.sh --data` or Settings → Beeper), and remove the stray device in that other account.

## 5. Device verification (to verify on reinstall)

Without verification, beeper-server cannot decrypt encrypted messages. Settings → Beeper does § 5.1 and § 5.2 from
the app (§ 4.2: "Verify with another device" asks with `purpose: login`, the way it worked on 2026-11-27; the emojis
then show in big, with their names; only the actions beeper-server offers are shown). By hand, follow the state:

```sh
bs "$BS/v1/app/setup" | python3 -c 'import json,sys; r=json.load(sys.stdin); print(r["state"], r.get("matrix",{}).get("deviceID"), r["e2ee"])'
```

Possible states, in order: `needs-login` → `initializing` → `needs-cross-signing-setup` (account without cross-signing:
create it, see below) → `needs-verification` → `needs-secrets` → `needs-first-sync` → `ready`.

### 5.1 By comparing emojis with another device

The method used on the first installation: compare emojis with a Beeper device already signed in. With the API:

```sh
# Ask for verification from beeper-server (the account's other devices show the request).
bs -X POST -H 'Content-Type: application/json' -d '{"purpose":"login"}' "$BS/v1/app/setup/verifications"
# … or, if the request comes from the other device, find it and accept it:
bs "$BS/v1/app/setup/verifications"                      # items[].id, state, direction, availableActions
V=<verification id>
bs -X POST "$BS/v1/app/setup/verifications/$V/accept"     # only if direction = incoming

# When state = ready: start the comparison, read the emojis.
bs -X POST "$BS/v1/app/setup/verifications/$V/sas/start"
bs "$BS/v1/app/setup/verifications/$V" | python3 -c 'import json,sys; v=json.load(sys.stdin)["verification"]; print(v["state"], v.get("sas"))'
# The emojis (sas.emojis) must be the same, in the same order, as on the other device. Only then:
bs -X POST "$BS/v1/app/setup/verifications/$V/sas/confirm"
# and confirm on the other device too. state becomes done.
```

The emojis are not secret; if they differ, cancel (`POST …/$V/cancel`) and start again: someone else may be
answering the request. `"purpose":"login"` rather than `"device"` (the default) worked on 2026-11-27: the request,
accepted on a phone, went straight to `sas_ready` with the emojis; once confirmed, `done`, then `needs-first-sync` and
`ready` within seconds. A QR-code verification is also described
(`qr/scan`, `qr/confirm-scanned`), but it needs reading a QR code shown by the other device.

### 5.2 With the recovery key (to verify)

If no other device is available, the account's recovery key unlocks the secrets. Type it without echo and pass it on
standard input:

```sh
read -rs -p "Recovery key: " RK; echo
python3 -c 'import json,sys; print(json.dumps({"recoveryKey": sys.argv[1]}))' "$RK" | \
  bs -X POST -H 'Content-Type: application/json' --data-binary @- "$BS/v1/app/setup/verification/recovery-key" | \
  python3 -c 'import json,sys; print(json.load(sys.stdin)["session"]["state"])'
unset RK
```

`…/recovery-key/reset` then `…/reset/confirm` create a **new** key when the old one is lost: the response contains it,
so it is shown once; copy it at once into a password manager, never into a file of the repository. It is also the way
out of the `needs-cross-signing-setup` state.

### 5.3 Done

Wait for `ready` (the first sync can take several minutes with many chats); then `bs "$BS/v1/accounts"` lists the
messaging accounts. Beeper's "cloud" accounts arrive by themselves. A **local bridge** (one that runs inside
beeper-server itself, provider `local`, for example Signal: bridge `local-signal`, accounts `local-signal_ba_…`) does
**not** come back: its login and data belong to the old device, and a sign-in as a new device starts without them.
beeper-server then simply stops listing the account (no `reconnect_required`): `/v1/bridges` still shows the bridge
`available` with `activeAccountCount` 0 and `…/logins` is empty.

What Klatchly does about it (beeper 1.4, accounts 1.4):

- Settings → Beeper's "ready" screen lists the local bridges that lost their account (`GET
  /api/beeper/setup/lost-bridges`, a read of `/v1/bridges` only) and leads to Settings → Networks.
- The connector reports such accounts (ids it once learnt, `beeper-accounts.json`, of a local bridge that lists none
  now) as lost on its login targets, so Settings → Networks shows them even if Klatchly never saw them listed.
- "Add a network…" on that page (passkey first) lists every bridge that can be connected from here (QR code or code);
  those that sign in through a browser are shown as "In the Beeper app".
- Settings → Networks keeps the lost account as a card, "Signal (local bridge), no longer listed for N days" (kept 30
  days or until "Forget"), counted in the Settings badge; every device is notified after 3 minutes, reminded every 24 h,
  told when it is back.
- "Reconnect" on that card asks for the passkey, then creates a login session on the bridge (`POST
  /v1/bridges/{id}/login-sessions`, the account id only when beeper-server still lists it; no flow given, so
  beeper-server uses the bridge's default one), shows the QR code drawn by Klatchly's server and holds the long
  `POST …/login-sessions/{sid}/steps/{stepID}` `{"type":"display_and_wait"}` call itself while the page asks every 2 s.
  The QR code is never logged nor cached; at most 5 attempts per 15 minutes; closing the panel cancels the session
  (`DELETE …/login-sessions/{sid}`); an expired code is replaced with "New code".
- beeper-server 4.3.284 may **restart right after a successful local-bridge login** (seen on 2026-12-01 with Signal:
  the SDK logged the login complete, then panicked a second later, `cannot create context from nil parent` in
  `LocalMatrixConnector.registerForPushNotifications`, and the container restarted). The held `display_and_wait` call
  then fails with a lost connection although the account is connected. Klatchly (beeper 1.5) does not call that a
  failure: the page shows "Checking the connection…" while it asks beeper-server again for up to 90 s (the login
  session if it survived, else the bridge's accounts against those listed when the session started); a new account on
  the bridge, or the one being reconnected back to connected, is a success like any other (audit line, "reconnected"
  push, missing card gone). Nothing found: failed with `upstream_restarted_unknown` (check Settings → Networks, or try
  again), and no `DELETE` for a session beeper-server forgot.

Before reconnecting Signal, remove the old linked device on the phone (Signal → Settings → Linked devices: the old
"Beeper" entry), then scan the new code within ~60 s (Signal → Settings → Linked devices → +). Never call
`GET /v1/bridges/{id}/login-flows` on a server in use: it is not a plain read (it can provision and start a bridge).
The same session can be run by hand with `/v1/bridges/{id}/login-sessions` as above (the `display_and_wait` step must
be submitted, or the bridge never finishes).

## 6. The token file for Klatchly (verified in the configuration)

`compose.yml` gives Klatchly the token file named by `BEEPER_TOKEN_PATH` in `.env` as a Docker secret:

```sh
BEEPER_TOKEN_PATH=./secrets/beeper-token     # mounted at /run/secrets/beeper_token
```

`scripts/beeper-signin.sh` creates it as it must be: mode 0400, owned by `KLATCHLY_UID:KLATCHLY_GID`, so that only
the containers' uid reads it. A token file you made otherwise must be given the same owner and mode:

```sh
sudo install -o "$KLATCHLY_UID" -g "$KLATCHLY_GID" -m 0400 <your token file> secrets/beeper-token
ls -l secrets/                                # 0400 KLATCHLY_UID; never print the contents
```

Klatchly reads this file by path whenever it changes (`web/ext/beeper/server/upstream.ts`: `KLATCHLY_TOKEN_FILE`,
default `/run/secrets/beeper_token`, surrounding whitespace removed) and reaches beeper-server at `KLATCHLY_UPSTREAM`
(default `http://beeper-server:23373`). A token in its data volume (`beeper-token.json`: signed in from Settings →
Beeper, § 4.2, or with `scripts/beeper-signin.sh --data`) comes first; the token file is the fallback when
beeper-server refuses it. The token only goes into the `Authorization` header of its calls to beeper-server: never
into a response, a log or a page. With the in-app sign-in on (the default), Klatchly also starts without any token,
signed out, and Settings → Beeper signs beeper-server in. Compose still needs the secret file to exist: for a start
without a token, give it an empty placeholder (an empty file counts as no token):

```sh
sudo install -o "$KLATCHLY_UID" -g "$KLATCHLY_GID" -m 0400 /dev/null secrets/beeper-token
```

Then start Klatchly and enroll the first passkey ([self-hosting.md](self-hosting.md), "First run"):

```sh
docker compose up -d klatchly
docker compose logs klatchly | tail -n 20    # packages announced at start, no token error
```

If the token file is replaced (a new sign-in with the script, without `--data`), `docker compose up -d
--force-recreate klatchly`: a replaced file is a new file, which a running container's mount does not show. The data
token needs nothing: it is picked up within a minute.

## 7. Checks

| What | Command | Expected |
|---|---|---|
| The container listens | `docker compose ps beeper-server` | `healthy` (TCP test only) |
| Version | `bs_anon "$BS/v1/info"` | `app.version` = the image tag |
| Signed in and verified | `bs "$BS/v1/app/setup"` | `"state":"ready"`, `e2ee.verified: true` |
| The token is accepted | `bs -o /dev/null -w '%{http_code}\n' "$BS/v1/accounts"` | `200` (`401`: wrong token) |
| No published port | `docker compose port beeper-server 23373` | nothing (an error) |
| Klatchly | `curl -fsS http://127.0.0.1:<KLATCHLY_PORT>/healthz` | `ok` |

## 8. Backing up and restoring the volume

The `klatchly_beeper-data` volume holds the account's session and the encryption keys: it is the equivalent of a signed-in
device. Treat it as a secret (root, 0600, outside the repository). Below, `BACKUPS` is a directory of your choice, for
example `BACKUPS=/srv/backups/klatchly`.

### Backup (cold)

```sh
docker compose stop klatchly beeper-server
sudo install -d -m 700 "$BACKUPS"
IMG=$(docker compose config --images | grep '^beeper-server:')   # the image in use, as a tool
docker run --rm --network none -u 0 --entrypoint tar -v klatchly_beeper-data:/data:ro -v "$BACKUPS":/b \
  "$IMG" --numeric-owner -C /data -czf /b/beeper-data-$(date +%Y%m%d-%H%M%S).tar.gz .
sudo sh -c "chmod 600 '$BACKUPS'/beeper-data-*.tar.gz"
docker compose start beeper-server klatchly
```

The beeper-server image is used as the tool (`tar` and `gzip` are in it), without network. A hot copy risks an
inconsistent SQLite database (`account.db-wal`): stop first. Logs (`logs/`) can be left out with `--exclude=./logs`.

Also back up, with the same care: `secrets/`, `.env`, `compose.override.yml` if you have one, your reverse-proxy
configuration, and the Klatchly volume (`klatchly_klatchly-data`: passkeys, hashed sessions, settings) the same way.

### Restore (to verify on reinstall)

```sh
docker compose stop klatchly beeper-server
docker volume create klatchly_beeper-data            # an empty volume (or empty it after a backup)
IMG=$(docker compose config --images | grep '^beeper-server:')
docker run --rm --network none -u 0 --entrypoint tar -v klatchly_beeper-data:/data -v "$BACKUPS":/b:ro \
  "$IMG" --numeric-owner -C /data -xpzf /b/beeper-data-<date>.tar.gz
docker compose up -d beeper-server && bs "$BS/v1/app/setup"     # ready, same deviceID as before
```

Precautions:

- The token stays the backup's: `secrets/beeper-token` must come from the same time.
- Never run two beeper-servers on two copies of the same volume: it would be the same Matrix device twice, with
  encryption keys that diverge.
- Restoring an old backup can lose the keys of messages received since (unreadable messages): prefer the latest.

## 9. Upgrading

The session and the token survive an upgrade (same volume). Back up first (§ 8): a newer beeper-server may migrate
its databases.

**Following the latest build (default).** Keep the running image under another tag to roll back, rebuild (the
feed names the new build, checked against its SHA-512), then restart beeper-server alone:

```sh
docker tag beeper-server:latest beeper-server:previous
docker compose build beeper-server              # what it took: /opt/beeper/BUILD (§ 2)
docker compose stop klatchly beeper-server      # then back up (§ 8)
docker compose up -d --no-deps beeper-server && docker compose up -d --no-deps klatchly
```

Rolling back: `docker tag beeper-server:previous beeper-server:latest`, then `docker compose up -d --no-deps
beeper-server` (if the new version migrated its databases, restore the backup of § 8 first).

Klatchly's own update (`docker compose up -d --build --no-deps klatchly`, [self-hosting.md](self-hosting.md#updates))
leaves beeper-server alone; without `--no-deps`, `--build` would rebuild it too, which in this mode is this upgrade
without the tag and the backup.

**A pinned build.** Find the new version: build the current one once without the pin, which tags it
`beeper-server:latest` and records its values (values set in the shell take precedence over `.env`):

```sh
BEEPER_VERSION=latest BEEPER_SHA256= docker compose build beeper-server
docker run --rm --entrypoint cat beeper-server:latest /opt/beeper/BUILD
```

Put the two values in `.env` (`BEEPER_VERSION`, `BEEPER_SHA256`), give the image its tag
(`docker tag beeper-server:latest beeper-server:<new version>`, or `docker compose build beeper-server` again, which
downloads that same archive and checks the SHA-256), stop, back up, `docker compose up -d --no-deps beeper-server`,
then `docker compose up -d --no-deps klatchly`. The old image keeps its own tag: rolling back is putting the old values
back in `.env` and `docker compose up -d --no-deps beeper-server` (restoring the backup first if the databases were
migrated).

If a build stops on `launcher not found` or `server.mjs missing from payload` (§ 2), the new release changed the
binary's layout: pin the last version that built and report the issue.

After the upgrade, run the checks of § 7; the new version's API specification is at `GET /v1/spec`
(`bs "$BS/v1/spec"`): compare it with the previous one before relying on a changed route. Klatchly's Matrix rooms
(joining, leaving: [self-hosting.md](self-hosting.md#matrix-rooms)) use `/_matrix/client/v3/join/{roomIdOrAlias}` and
`/_matrix/client/v3/rooms/{roomId}/leave`, which Beeper does not document: check that the new specification still
lists them.

## 10. Troubleshooting

`docker logs` shows almost nothing: the useful logs are in the volume.

```sh
docker compose exec beeper-server sh -c 'ls -l /data/logs/beeper-server/'
docker compose exec beeper-server sh -c 'tail -n 200 /data/logs/beeper-server/*.log'
docker compose exec beeper-server sh -c 'grep -h error_internal /data/logs/beeper-server/*.log | tail -n 20'
```

The other directories of `/data/logs/` (`sdk/`, `sqlite_worker-*/`) are for the bridges and the database. Logs can
contain names and message excerpts: do not publish them as they are.

| Symptom | Lead |
|---|---|
| Klatchly does not start: "token file missing or empty (KLATCHLY_TOKEN_FILE), and the in-app sign-in is off" | `secrets/beeper-token` missing, empty or unreadable by `KLATCHLY_UID` while `KLATCHLY_BEEPER_INAPP_SETUP=0` (§ 4, § 6). |
| "Beeper is signed out" (banner, notification), or everything fails with 401 from beeper-server | beeper-server lost its session: Settings → Beeper, or `scripts/beeper-signin.sh --data` (§ 4.2). |
| "beeper-server does not accept Klatchly's token" (token-rejected) | It was signed in with a token Klatchly does not hold (another sign-in from a terminal): give Klatchly that token (§ 6), or start over (§ 8). |
| "signed in to a DIFFERENT account" | § 4.3. |
| `healthy` but Klatchly is empty | Not `ready` yet (first sync, verification pending): § 5. |
| `needs-verification` that does not move | Request declined or expired on the other device: `GET /v1/app/setup/verifications`, cancel, start again (§ 5.1). |
| "Unable to decrypt" messages | Device not verified or secrets missing (`e2ee.secrets`): recovery key (§ 5.2). |
| A media upload refused with no visible error | Look for `error_internal` / `failed to reupload media` in the logs; such a case was fixed once by upgrading beeper-server (§ 9). |
| Build: `launcher not found`, `server.mjs missing from payload` | A new Beeper release changed the binary's layout (§ 2): pin the last version that built (§ 9). |
| Build: `BEEPER_VERSION=… is not Beeper's current stable build` | A version alone only works while it is the feed's current one: add its `BEEPER_SHA256` (in `/opt/beeper/BUILD` of the image built from it, § 2), or unset both to follow the latest. |
| Build: `SHA-256 …, but BEEPER_SHA256 is …` | A typo in `.env`, or not the archive you pinned: nothing was installed. |
| Build: `HTTP 404` | That version is no longer published by Beeper: pin a newer one. |
| Build: `no network during the build?` | The build downloads from `api.beeper.com` and `beeper-desktop.download.beeper.com`: allow them. |
| The server starts when given `--help` | Normal: the binary ignores its arguments (§ 2). Stop it. |

To debug by hand: `docker compose exec beeper-server bash` (there is no `curl` in the image; use `bs` / `bs_anon`).
Publishing the port, even on `127.0.0.1`, is only for a short while, from `compose.override.yml`, and never before
signing in (rule 1).
