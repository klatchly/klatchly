#!/usr/bin/env bash
# Signs beeper-server in to your Beeper account and writes its access token to the file named by BEEPER_TOKEN_PATH
# (docs/beeper-server.md § 4). Run it from the directory of compose.yml and .env, in a terminal, once beeper-server
# is started (docker compose up -d beeper-server) and the klatchly image is built (docker compose build).
#
# It runs the sign-in in a throwaway container of the klatchly image (cli.js beeper signin) on the Compose network,
# as KLATCHLY_UID, read-only and without capabilities: beeper-server is reached by its service name and nothing is
# published. You type the e-mail address of your Beeper account, then the code Beeper sends (not shown). The token
# is never printed: it goes straight into a new file, mode 0400, owned by KLATCHLY_UID:KLATCHLY_GID. An existing
# token file is only replaced after you confirm, and kept next to it as <name>.replaced-<date>.
#
# It works on a beeper-server that is signed out: never signed in, or one that lost its session (GET /v1/app/setup
# answers needs-login). Klatchly can do the same from Settings → Beeper (docs/beeper-server.md § 4.2); this script is
# the way when the app cannot (in-app sign-in turned off, another account, no browser at hand).
#
# --data writes the token to Klatchly's data volume instead (beeper-token.json, mode 0600, through the klatchly
# service: docker compose run): Klatchly prefers it and picks it up within a minute, without a restart, and it may
# be ANOTHER account than before (the terminal is the owner's choice; the app only signs in to the same one).
# --forget-data-token removes that data token (and a token the app kept aside for another account): Klatchly falls
# back to the token file. --accept-pending makes the token the app kept aside for another account the data token.
#
# Needs: docker with Compose v2, python3 (to read the resolved Compose configuration), and sudo unless you run it as
# root, or as KLATCHLY_UID with write access to the token's directory: every step that writes there (the directory,
# the staging directory, the move into place) then runs through sudo.
# Usage: scripts/beeper-signin.sh [--yes | --data | --forget-data-token | --accept-pending]
#        (--yes: replace an existing token file without asking)
set -euo pipefail

yes=0
mode=file
case "${1:-}" in
  '') ;;
  --yes) yes=1 ;;
  --data) mode=data ;;
  --forget-data-token) mode=forget ;;
  --accept-pending) mode=accept ;;
  -h | --help) sed -n '2,/^# Usage/p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "beeper-signin: unknown option $1 (see --help)" >&2; exit 2 ;;
esac

die() { printf 'beeper-signin: %s\n' "$*" >&2; exit 1; }
# The data token's commands run in a throwaway container of the klatchly service (its user, data volume, network).
cli() { docker compose run --rm --no-deps "$@"; }
case "$mode" in
  forget) cli -T --entrypoint /nodejs/bin/node klatchly /app/dist/cli.js beeper forget-token; exit ;;
  accept) cli -T --entrypoint /nodejs/bin/node klatchly /app/dist/cli.js beeper accept-pending; exit ;;
esac
[ -t 0 ] && [ -t 1 ] || die "run this in a terminal: it asks for your e-mail address and a code"
command -v python3 >/dev/null || die "python3 is needed to read the Compose configuration"

# The resolved configuration: the klatchly image and user, the project's network, the token file, and whether
# beeper-server publishes a port (it must not).
config=$(docker compose config --format json) || die "docker compose config failed: run this next to compose.yml, with .env filled in (docs/self-hosting.md)"
fields=$(printf '%s' "$config" | python3 -I -c '
import json, sys
c = json.load(sys.stdin)
s = c["services"]
k, b = s["klatchly"], s["beeper-server"]
for v in (k["image"], k.get("user") or "10001:10001", c["networks"]["default"]["name"],
          c["secrets"]["beeper_token"]["file"], len(b.get("ports") or [])):
    print(v)
') || die "could not read the Compose configuration"
{ read -r image; read -r user; read -r network; read -r token; read -r ports; } <<<"$fields"

[ "$ports" = 0 ] || die "beeper-server publishes a port in your Compose configuration: remove it first. Until it is signed in, anyone who reaches it can sign it in to THEIR account."
docker image inspect "$image" >/dev/null 2>&1 || die "image $image not found: docker compose build klatchly"
[ -n "$(docker compose ps --status running -q beeper-server)" ] || die "beeper-server is not running: docker compose up -d beeper-server (then docker compose ps: healthy)"

if [ "$mode" = data ]; then
  echo "Signing beeper-server in (on the network $network; nothing is published); the token goes to Klatchly's data volume."
  status=0
  cli --entrypoint /nodejs/bin/node klatchly /app/dist/cli.js beeper signin --data || status=$?
  [ $status != 2 ] || die "this klatchly image has no --data sign-in: rebuild it from this checkout (docker compose build klatchly)"
  [ $status = 0 ] || die "no token was written (what to do is said above)"
  echo "Next: verify beeper-server's device (Settings → Beeper, or docs/beeper-server.md § 5)."
  exit 0
fi

uid=${user%%:*} gid=${user#*:}
[ "$gid" != "$user" ] || gid=$uid
dir=$(dirname "$token")
name=$(basename "$token")
# Every write in the token's directory goes through the same path: sudo, unless this user can do it all itself (root,
# or KLATCHLY_UID with write access to the directory, or to its parent when it does not exist yet).
sudo=()
if [ "$(id -u)" != 0 ]; then
  where=$dir
  [ -d "$where" ] || where=$(dirname "$dir")
  if [ "$(id -u)" != "$uid" ] || [ ! -w "$where" ]; then
    command -v sudo >/dev/null || die "cannot write $dir as $(id -un): run this as root, or as uid $uid with write access to it"
    sudo=(sudo)
  fi
fi

if "${sudo[@]}" test -e "$token"; then
  if [ $yes = 0 ]; then
    printf '%s already exists. A new sign-in only works on a beeper-server that is signed out (never signed in, or its\n' "$token"
    printf 'session lost). Replace it? The old file is kept as %s.replaced-<date>. [y/N] ' "$name"
    read -r answer
    case "$answer" in y | Y | yes) ;; *) die "nothing changed" ;; esac
  fi
fi

"${sudo[@]}" test -d "$dir" || "${sudo[@]}" install -d -m 700 "$dir"
# A private staging directory next to the token, owned by KLATCHLY_UID: the container writes the new file there,
# then it is moved into place (same file system: owner and mode are kept).
stage=$("${sudo[@]}" mktemp -d "$dir/.beeper-signin.XXXXXX") || die "cannot create a staging directory in $dir"
cleanup() { "${sudo[@]}" rm -rf "$stage"; }
trap cleanup EXIT
"${sudo[@]}" chmod 700 "$stage"
[ "$(id -u)" = "$uid" ] || "${sudo[@]}" chown "$uid:$gid" "$stage"

echo "Signing beeper-server in (on the network $network; nothing is published)."
status=0
docker run --rm -it --network "$network" --user "$uid:$gid" --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true -e KLATCHLY_UPSTREAM=http://beeper-server:23373 \
  -v "$stage:/out" --entrypoint /nodejs/bin/node "$image" /app/dist/cli.js beeper signin /out/beeper-token || status=$?
if [ $status = 2 ]; then
  die "this klatchly image has no sign-in command: rebuild it from this checkout (docker compose build klatchly)"
fi
if [ $status != 0 ] || ! "${sudo[@]}" test -s "$stage/beeper-token"; then
  echo >&2
  echo "beeper-signin: no token was written (what to do is said above). Your existing files are unchanged." >&2
  echo "  Logs of beeper-server: docker compose exec beeper-server sh -c 'tail -n 50 /data/logs/beeper-server/*.log'" >&2
  exit 1
fi

if "${sudo[@]}" test -e "$token"; then
  old="$token.replaced-$(date +%Y%m%d-%H%M%S)"
  "${sudo[@]}" mv "$token" "$old"
  echo "Previous token file kept as $old (delete it once you no longer need it)."
fi
"${sudo[@]}" mv "$stage/beeper-token" "$token"
echo "Token file: $token (mode 0400, owner $uid:$gid)."
echo "Next: verify beeper-server's device from another Beeper device (docs/beeper-server.md § 5), then:"
echo "  docker compose up -d --force-recreate klatchly   (a replaced token file is only seen by a new container)"
