#!/bin/bash
# Exercise the actual desktop app and an isolated daemon. No live PTYs or tunnel.
set -euo pipefail
cd "$(dirname "$0")/.."
if lsof -nP -iTCP:7411 -sTCP:LISTEN >/dev/null; then echo "Port 7411 is busy" >&2; exit 1; fi
state=$(mktemp -d "${TMPDIR:-/tmp}/soa-webkit.XXXXXXXX")
cleanup() {
    if [[ -n "${server:-}" ]]; then kill "$server" 2>/dev/null || true; wait "$server" || true; fi
    rm -rf "$state"
}
trap cleanup EXIT
unset SOA_WEB_SESSION_TOKEN SOA_CLOUD_URL SOA_CLOUD_ANON_KEY
export SOA_WEB_STATE_DIR="$state" SOA_WEB_PORT=7411 SOA_WEB_HOST=127.0.0.1 SOA_WEB_AUTOPAIR=0
export SOA_WEB_OPEN_TUNNEL=0 SOA_WEB_NO_AUTO_RESUME=1 SOA_WEB_DEV=1 SOA_CHANNELS_PUBLIC=0
xcrun swiftc -swift-version 5 -target "$(uname -m)-apple-macos14.0" -D SOA_BROWSER_TEST macos/*.swift tools/check_macos.swift -o "$state/TestDesktop"
node server/src/index.js >"$state/server.log" 2>&1 &
server=$!
for i in {1..60}; do
    if curl --max-time 1 -sf http://127.0.0.1:7411/api/ping >/dev/null; then break; fi
    sleep .2
done
lsof -nP -iTCP:7411 -sTCP:LISTEN | grep -q " $server "
"$state/TestDesktop"
