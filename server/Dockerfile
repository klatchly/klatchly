# syntax=docker/dockerfile:1
# Beeper Server (headless Beeper, Desktop API on :23373): the official Linux build, downloaded from Beeper's servers
# when the image is built. Nothing from Beeper is in this repository or in a published image.
#
# Which build (build arguments; compose.yml passes them from .env):
#   BEEPER_VERSION=latest (default) and no BEEPER_SHA256: Beeper's current stable build, named by its update feed
#     (BEEPER_FEED) and checked against the SHA-512 the feed publishes for it. Each build reads the feed again: a new
#     release invalidates the cache, an unchanged feed keeps it.
#   BEEPER_VERSION=<x.y.z> and BEEPER_SHA256=<64 hex>: exactly that build, checked against that SHA-256, without
#     reading the feed (reproducible builds). /opt/beeper/BUILD in the image keeps the two values that pin what it
#     fetched (docker run --rm --entrypoint cat beeper-server:<tag> /opt/beeper/BUILD); the "To pin this build" line
#     fetch.py prints is not shown on a cached build, and BuildKit folds it away unless --progress=plain.
# fetch.py downloads and checks; unpack.py then extracts the binary's embedded app at build time (what the binary
# would otherwise do on its first start, in a writable cache), so the container runs read-only and the app's code
# stays owned by root.
ARG BEEPER_VERSION=latest
ARG BEEPER_SHA256=
ARG BEEPER_FEED=https://api.beeper.com/desktop/update-feed.json?bundleID=com.automattic.beeper.server&platform=linux&channel=stable&arch=x64
# Runtime user and owner of /data (default 10001; compose.yml passes KLATCHLY_UID/KLATCHLY_GID from .env).
ARG KLATCHLY_UID=10001
ARG KLATCHLY_GID=10001

FROM python:3.12.16-slim-trixie@sha256:962f801b08c870ac2a51b72bf02dae38c9a4162319e5e882ec244e198188d54e AS tools
COPY fetch.py unpack.py /opt/klatchly/

# The update feed, only when no SHA-256 pins the build (the stage below picks one of these two).
FROM tools AS feed
ARG BEEPER_FEED
ADD ${BEEPER_FEED} /tmp/feed.json

FROM tools AS feed-skipped

FROM feed${BEEPER_SHA256:+-skipped} AS fetch
ARG BEEPER_VERSION
ARG BEEPER_SHA256
RUN python3 -I /opt/klatchly/fetch.py --version "$BEEPER_VERSION" --sha256 "$BEEPER_SHA256" --feed /tmp/feed.json --out /out \
 && python3 -I /opt/klatchly/unpack.py /out/beeper-server /out/cache

# Debian 13. glibc >= 2.34 and libstdc++ (GLIBCXX_3.4.29) needed.
FROM debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
ARG KLATCHLY_UID
ARG KLATCHLY_GID
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g ${KLATCHLY_GID} beeper && useradd -u ${KLATCHLY_UID} -g ${KLATCHLY_GID} -M -d /data -s /usr/sbin/nologin beeper \
 && install -d -m 700 -o ${KLATCHLY_UID} -g ${KLATCHLY_GID} /data
# Binary and unpacked app owned by root: the server cannot modify its own code. BUILD: version and SHA-256 fetched.
COPY --from=fetch --chown=0:0 /out/beeper-server /out/BUILD /opt/beeper/
COPY --from=fetch --chown=0:0 /out/cache /opt/beeper/cache
ENV XDG_CACHE_HOME=/opt/beeper/cache \
    BEEPER_SERVER_DATA_DIR=/data \
    HOME=/data \
    HOST=0.0.0.0 \
    PORT=23373
USER ${KLATCHLY_UID}:${KLATCHLY_GID}
VOLUME ["/data"]
EXPOSE 23373
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/23373"]
ENTRYPOINT ["/opt/beeper/beeper-server"]
