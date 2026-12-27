#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"

for cmd in node dart; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Missing required command: $cmd" >&2
    exit 1
  fi
done

for f in service/server.cjs service/clients/dart/client.dart service/clients/dart/smoke.dart; do
  if [[ ! -f "$REPO_ROOT/$f" ]]; then
    echo "Missing required file: $f" >&2
    exit 1
  fi
done

TMP_DIR="$(mktemp -d)"
SERVER_PID=""

cleanup() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" >/dev/null 2>&1; then
    kill "$SERVER_PID" >/dev/null 2>&1 || true
    wait "$SERVER_PID" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

export NODE_PATH="$REPO_ROOT/service/node_modules:$REPO_ROOT/node_modules"

SYNTH_PNG="$TMP_DIR/synthetic.png"
node -e '
const sharp = require("sharp");
const outPath = process.argv[1];
const width = 128;
const height = 128;
const raw = Buffer.alloc(width * height * 3);
for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 3;
    raw[i] = (x * 2) & 255;
    raw[i + 1] = (y * 2) & 255;
    raw[i + 2] = ((x + y) * 2) & 255;
  }
}
sharp(raw, { raw: { width, height, channels: 3 } })
  .png()
  .toFile(outPath)
  .catch((err) => { console.error(err); process.exit(1); });
' "$SYNTH_PNG"

PORT="$(node -e '
const net = require("node:net");
const s = net.createServer();
s.listen(0, "127.0.0.1", () => {
  console.log(s.address().port);
  s.close();
});
')"

TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')"
SERVER_LOG="$TMP_DIR/server.log"

HOST=127.0.0.1 PORT="$PORT" BEARER_TOKEN="$TOKEN" node "$REPO_ROOT/service/server.cjs" >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!

export NO_PROXY="127.0.0.1,localhost"
export no_proxy="127.0.0.1,localhost"
export SERVICE_ORIGIN="http://127.0.0.1:${PORT}"
export BEARER_TOKEN="$TOKEN"

healthy=0
for _ in $(seq 1 50); do
  if ! kill -0 "$SERVER_PID" >/dev/null 2>&1; then
    echo "Temp service exited prematurely. Logs:" >&2
    cat "$SERVER_LOG" >&2
    exit 1
  fi
  if node -e 'fetch(process.env.SERVICE_ORIGIN + "/healthz").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'; then
    healthy=1
    break
  fi
  sleep 0.2
done

if [[ "$healthy" -ne 1 ]]; then
  echo "Timed out waiting for temp loopback service /healthz. Logs:" >&2
  cat "$SERVER_LOG" >&2
  exit 1
fi

if command -v ss >/dev/null 2>&1; then
  listeners="$(ss -H -ltn "sport = :$PORT" | awk '{print $4}')"
  if [[ -z "$listeners" ]]; then
    echo "Expected loopback listener on port $PORT, found none" >&2
    exit 1
  fi
  while IFS= read -r addr; do
    if [[ "$addr" != 127.0.0.1:* && "$addr" != "[::1]:"* ]]; then
      echo "Refusing non-loopback listener address: $addr" >&2
      exit 1
    fi
  done <<< "$listeners"
fi

dart run "$REPO_ROOT/service/clients/dart/smoke.dart" "$SYNTH_PNG"
