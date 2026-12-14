"""Download the official beeper-server build from Beeper and check it, at image build time (server/Dockerfile).

Two ways to name the build:
  --version latest (or the feed's current version), no --sha256: the build that Beeper's update feed (--feed, a
      copy of the feed's JSON) names, checked against the SHA-512 the feed publishes for it;
  --version x.y.z --sha256 <64 hex>: exactly that build, checked against that SHA-256; the feed is not read.
Either way the download is over HTTPS from Beeper's download host only (a redirect elsewhere is refused), and the
SHA-256 of the archive is printed and written to <out>/BUILD so that a build can be pinned later. Writes
<out>/beeper-server (the binary) and <out>/BUILD (what was fetched).

usage: python3 -I fetch.py --version <latest|x.y.z> [--sha256 <hex>] [--feed <feed.json>] --out <dir>
"""
import argparse
import base64
import hashlib
import hmac
import json
import re
import sys
import tarfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

BUILDS = "https://beeper-desktop.download.beeper.com/builds/"
VERSION = re.compile(r"^[0-9]+(\.[0-9]+){1,3}$")
SHA256 = re.compile(r"^[0-9a-f]{64}$")
PIN_HINT = "pin a build that worked with BEEPER_VERSION and BEEPER_SHA256 (docs/beeper-server.md, section 9)"


class SameHostRedirects(urllib.request.HTTPRedirectHandler):
    """Follows a redirect only to HTTPS on Beeper's download host (as BUILDS names it); anything else is refused."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not redirect_allowed(newurl):
            raise urllib.error.HTTPError(req.full_url, code, f"redirect to {newurl!r} refused (not HTTPS on Beeper's download host)", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def redirect_allowed(url):
    target, builds = urlsplit(url), urlsplit(BUILDS)
    return target.scheme == "https" and target.hostname == builds.hostname and target.port in (None, 443) and not target.username and not target.password


OPENER = urllib.request.build_opener(SameHostRedirects)


def fail(message):
    sys.exit(f"fetch.py: {message}")


def archive_name(version):
    return f"beeper-server-{version}-linux-x64.tar.gz"


def download(url, dest):
    """Download url to dest; returns (sha256 hex, sha512 digest, size). Three attempts on network errors."""
    request = urllib.request.Request(url, headers={"User-Agent": "klatchly-image-build"})
    for attempt in (1, 2, 3):
        sha256, sha512, size = hashlib.sha256(), hashlib.sha512(), 0
        try:
            with OPENER.open(request, timeout=60) as response, dest.open("wb") as out:
                while chunk := response.read(1 << 20):
                    out.write(chunk)
                    sha256.update(chunk)
                    sha512.update(chunk)
                    size += len(chunk)
            return sha256.hexdigest(), sha512.digest(), size
        except urllib.error.HTTPError as e:
            if 300 <= e.code < 400:
                fail(f"{url}: {e.reason}")
            fail(f"{url}: HTTP {e.code} (is this version still published by Beeper?)")
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if attempt == 3:
                fail(f"{url}: {e} (no network during the build?)")
            print(f"fetch.py: {url}: {e}; retrying", file=sys.stderr)
            time.sleep(5 * attempt)


def from_feed(feed_path, wanted, archive):
    """The feed's current build: download it and check the feed's SHA-512. Returns (version, sha256)."""
    try:
        feed = json.loads(Path(feed_path).read_text())
    except (OSError, ValueError) as e:
        fail(f"cannot read the update feed ({e})")
    version, url, digest = feed.get("version"), feed.get("url"), feed.get("sha512")
    if not isinstance(version, str) or not VERSION.match(version):
        fail(f"the update feed names no usable version: {version!r}")
    if url != BUILDS + archive_name(version):
        fail(f"the update feed points outside Beeper's download host, refused: {url!r}")
    try:
        expected = base64.b64decode(digest or "", validate=True)
    except ValueError:
        expected = b""
    if len(expected) != 64:
        fail("the update feed gives no usable SHA-512 for this build: pin one with BEEPER_VERSION and BEEPER_SHA256")
    if wanted not in ("latest", version):
        fail(f"BEEPER_VERSION={wanted} is not Beeper's current stable build ({version}). To build an older version,"
             " set BEEPER_SHA256 to its SHA-256 too (in /opt/beeper/BUILD of the image built from it).")
    sha256, sha512, size = download(url, archive)
    if not hmac.compare_digest(sha512, expected):
        fail(f"{archive_name(version)}: the SHA-512 does not match the update feed's; nothing was installed")
    if str(feed.get("download_size", size)) != str(size):
        fail(f"{archive_name(version)}: {size} bytes, the update feed says {feed.get('download_size')}")
    return version, sha256, "the SHA-512 published by Beeper's update feed"


def pinned(version, wanted_sha256, archive):
    if not VERSION.match(version):
        fail(f"BEEPER_VERSION={version!r}: expected latest or a version such as 4.3.352")
    sha256, _, _ = download(BUILDS + archive_name(version), archive)
    if not hmac.compare_digest(sha256, wanted_sha256):
        fail(f"{archive_name(version)}: SHA-256 {sha256}, but BEEPER_SHA256 is {wanted_sha256}; nothing was installed"
             " (a typo in BEEPER_SHA256, or not the file you pinned)")
    return version, sha256, "BEEPER_SHA256"


def main():
    parser = argparse.ArgumentParser(description="Fetch and check the official beeper-server build.")
    parser.add_argument("--version", default="latest")
    parser.add_argument("--sha256", default="")
    parser.add_argument("--feed", default="")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    archive = out / "beeper-server.tar.gz"
    wanted_sha256 = args.sha256.strip().lower()

    if wanted_sha256:
        if not SHA256.match(wanted_sha256):
            fail("BEEPER_SHA256 must be 64 hexadecimal characters (the archive's SHA-256)")
        if args.version == "latest":
            fail("BEEPER_SHA256 pins one build: set BEEPER_VERSION to its version too")
        version, sha256, checked = pinned(args.version, wanted_sha256, archive)
    else:
        if not args.feed:
            fail("no update feed given (--feed) and no BEEPER_SHA256 to pin a build")
        version, sha256, checked = from_feed(args.feed, args.version, archive)

    member = f"beeper-server-{version}-linux-x64/beeper-server"
    with tarfile.open(archive) as tar:
        try:
            info = tar.getmember(member)
        except KeyError:
            fail(f"{member} is not in the archive: its layout changed; {PIN_HINT}")
        if not info.isfile():
            fail(f"{member} is not a regular file in the archive")
        with tar.extractfile(info) as src, (out / "beeper-server").open("wb") as dst:
            while chunk := src.read(1 << 20):
                dst.write(chunk)
    (out / "beeper-server").chmod(0o755)
    archive.unlink()
    (out / "BUILD").write_text(f"version={version}\nsha256={sha256}\nchecked-against={checked}\n")
    print(f"beeper-server {version}: archive SHA-256 {sha256}, checked against {checked}.")
    print(f"To pin this build: BEEPER_VERSION={version} BEEPER_SHA256={sha256}")


if __name__ == "__main__":
    main()
