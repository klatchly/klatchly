"""Unpack beeper-server's embedded app at image build time.

beeper-server is a Node single-executable: on first start its launcher writes the
embedded payload.tar.gz to $XDG_CACHE_HOME/BeeperServer/<cacheKey>/ and marks it with
.complete. Doing the same here lets the container run with a read-only filesystem, and the unpacked app stays
owned by root. It reads only what the launcher itself reads (its cache name and key, the payload) and decompiles
nothing. If a new Beeper release changes this layout, the build stops here: pin the last version that built.

usage: python3 -I unpack.py <beeper-server binary> <cache root>
"""
import re
import sys
import tarfile
import zlib
from pathlib import Path

PIN_HINT = "pin the last version that built with BEEPER_VERSION and BEEPER_SHA256 (docs/beeper-server.md, section 9)"
binary, cache_root = Path(sys.argv[1]), Path(sys.argv[2])
blob = binary.read_bytes()

launcher = re.search(rb'const cacheAppName = "([^"]+)"\s*const cacheKey = "([^"]+)"', blob)
if not launcher:
    sys.exit("launcher not found: the payload layout changed (check server-launcher.cjs); " + PIN_HINT)
app_name, cache_key = (part.decode() for part in launcher.groups())

# The payload is the first gzip stream after the asset name.
name_at = blob.rfind(b"payload.tar.gz")
gzip_at = blob.find(b"\x1f\x8b\x08", name_at) if name_at >= 0 else -1
if gzip_at < 0:
    sys.exit("embedded payload.tar.gz not found; " + PIN_HINT)
inflater = zlib.decompressobj(16 + zlib.MAX_WBITS)
tar_path = cache_root / "payload.tar"
cache_root.mkdir(parents=True, exist_ok=True)
with tar_path.open("wb") as out:
    out.write(inflater.decompress(blob[gzip_at:]))
if not inflater.eof:
    sys.exit("payload.tar.gz is truncated; " + PIN_HINT)

target = cache_root / app_name / cache_key
target.mkdir(parents=True)
with tarfile.open(tar_path) as tar:
    tar.extractall(target, filter="data")
tar_path.unlink()
if not (target / "app/build/main/server.mjs").is_file():
    sys.exit("server.mjs missing from payload; " + PIN_HINT)
(target / ".complete").touch()
print(f"unpacked {app_name}/{cache_key}")
