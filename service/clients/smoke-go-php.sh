#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"

for cmd in node go php; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Missing required command: $cmd" >&2
    exit 1
  fi
done

php -r '
foreach (["curl", "json"] as $ext) {
  if (!extension_loaded($ext)) {
    fwrite(STDERR, "Missing required PHP extension: $ext\n");
    exit(1);
  }
}
'

for f in service/server.cjs service/clients/go/client.go service/clients/go/open_unix.go service/clients/go/open_other.go service/clients/php/client.php; do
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

verify_image() {
  local file_path="$1"
  local expected_format="$2"
  local expected_width="$3"
  if [[ ! -s "$file_path" ]]; then
    echo "Missing or empty output image: $file_path" >&2
    exit 1
  fi
  node -e '
const assert = require("node:assert/strict");
const sharp = require("sharp");
const [filePath, expectedFmt, expectedWidthRaw] = process.argv.slice(1);
sharp(filePath).metadata().then((meta) => {
  assert.ok((meta.width || 0) > 0 && (meta.height || 0) > 0, "Invalid image dimensions: " + filePath);
  if (expectedFmt) {
    if (expectedFmt === "avif") {
      assert.ok(meta.format === "avif" || meta.format === "heif", "Unexpected format: " + meta.format);
    } else {
      assert.equal(meta.format, expectedFmt, "Unexpected format for " + filePath);
    }
  }
  if (expectedWidthRaw) {
    assert.equal(meta.width, Number(expectedWidthRaw), "Unexpected width for " + filePath);
  }
}).catch((err) => { console.error(err); process.exit(1); });
' "$file_path" "$expected_format" "$expected_width"
}

verify_optimize_json() {
  local json_out="$1"
  local expected_format="$2"
  local strict_mode="$3"
  node -e '
const assert = require("node:assert/strict");
const [raw, expectedFmt, strictMode] = process.argv.slice(1);
const parsed = JSON.parse(raw);
assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed), "Expected JSON object");
assert.ok(Number.isInteger(parsed.width) && parsed.width > 0, "Invalid width in stdout JSON");
assert.ok(Number.isInteger(parsed.height) && parsed.height > 0, "Invalid height in stdout JSON");
if (expectedFmt) {
  assert.equal(parsed.format, expectedFmt, "Unexpected format in stdout JSON");
}
assert.ok(typeof parsed.actualSsim === "number" && Number.isFinite(parsed.actualSsim) && parsed.actualSsim >= 0 && parsed.actualSsim <= 1, "Invalid actualSsim");
if (parsed.targetSsim != null) {
  assert.ok(typeof parsed.targetSsim === "number" && Number.isFinite(parsed.targetSsim) && parsed.targetSsim >= 0 && parsed.targetSsim <= 1, "Invalid targetSsim");
}
if (parsed.thresholdMet != null) {
  assert.equal(typeof parsed.thresholdMet, "boolean", "Invalid thresholdMet");
}
if (parsed.sizeTargetMet != null) {
  assert.equal(typeof parsed.sizeTargetMet, "boolean", "Invalid sizeTargetMet");
}
if (strictMode === "true") {
  assert.notEqual(parsed.thresholdMet, false, "strict=true must not succeed with thresholdMet=false");
  assert.notEqual(parsed.sizeTargetMet, false, "strict=true must not succeed with sizeTargetMet=false");
}
' "$json_out" "$expected_format" "$strict_mode"
}

verify_variants_dir() {
  local dir_path="$1"
  local expected_format="$2"
  shift 2
  shopt -s nullglob
  for w in "$@"; do
    local matches=("$dir_path/${w}."*)
    if [[ "${#matches[@]}" -ne 1 ]]; then
      echo "Expected exactly 1 variant file for width ${w} in $dir_path, found ${#matches[@]}" >&2
      exit 1
    fi
    verify_image "${matches[0]}" "$expected_format" "$w"
  done
  shopt -u nullglob
}

GO_BIN="$TMP_DIR/go-client"
GO_WIN_BIN="$TMP_DIR/go-client-windows.exe"
USE_GO_MOD=0
if [[ -f "$REPO_ROOT/service/clients/go/go.mod" ]]; then
  USE_GO_MOD=1
  (cd "$REPO_ROOT/service/clients/go" && go build -o "$GO_BIN" . && GOOS=windows GOARCH=amd64 go build -o "$GO_WIN_BIN" .)
elif [[ -f "$REPO_ROOT/go.mod" ]]; then
  go build -o "$GO_BIN" ./service/clients/go
  GOOS=windows GOARCH=amd64 go build -o "$GO_WIN_BIN" ./service/clients/go
else
  (cd "$REPO_ROOT/service/clients/go" && GO111MODULE=off go build -o "$GO_BIN" . && GO111MODULE=off GOOS=windows GOARCH=amd64 go build -o "$GO_WIN_BIN" .)
fi
if [[ ! -s "$GO_WIN_BIN" ]]; then
  echo "Expected non-empty Windows cross-compiled Go binary: $GO_WIN_BIN" >&2
  exit 1
fi

expect_reject_bounded() {
  local timeout_ms="$1"
  local out_path="$2"
  shift 2
  node -e '
const { spawnSync } = require("node:child_process");
const [timeoutMsRaw, ...cmd] = process.argv.slice(1);
const res = spawnSync(cmd[0], cmd.slice(1), {
  timeout: Number(timeoutMsRaw),
  stdio: "ignore",
  killSignal: "SIGKILL",
});
if (res.error) {
  if (res.error.code === "ETIMEDOUT") {
    console.error("Command timed out (possible hang):", cmd.join(" "));
    process.exit(124);
  }
  console.error(res.error);
  process.exit(1);
}
if (res.status === 0) {
  console.error("Expected non-zero exit status, got 0:", cmd.join(" "));
  process.exit(1);
}
' "$timeout_ms" "$@"
  if [[ -e "$out_path" ]]; then
    echo "Expected no output path on rejected invocation: $out_path" >&2
    exit 1
  fi
}

expect_no_overwrite() {
  local existing_path="$1"
  shift
  local backup_path="${existing_path}.orig"
  cp "$existing_path" "$backup_path"
  if "$@" >/dev/null 2>&1; then
    echo "Expected existing output path not to be overwritten: $existing_path" >&2
    exit 1
  fi
  if ! cmp -s "$backup_path" "$existing_path"; then
    echo "Existing output file was modified: $existing_path" >&2
    exit 1
  fi
}

PHP_CLIENT="$REPO_ROOT/service/clients/php/client.php"

# strict omitted, true, false for optimize + variants (Go & PHP)
for mode in omitted true false; do
  case "$mode" in
    omitted)
      opt_json='{"format":"webp"}'
      var_args=()
      var_fmt=""
      ;;
    true)
      opt_json='{"format":"webp","strict":true}'
      var_args=('{"format":"webp","strict":true}')
      var_fmt="webp"
      ;;
    false)
      opt_json='{"format":"webp","strict":false}'
      var_args=('{"format":"webp","strict":false}')
      var_fmt="webp"
      ;;
  esac

  go_opt_out="$TMP_DIR/go-opt-${mode}.webp"
  go_stdout="$("$GO_BIN" optimize "$SYNTH_PNG" "$go_opt_out" "$opt_json")"
  verify_optimize_json "$go_stdout" "webp" "$mode"
  verify_image "$go_opt_out" "webp" ""

  go_var_dir="$TMP_DIR/go-variants-${mode}"
  "$GO_BIN" variants "$SYNTH_PNG" '[64,96]' "$go_var_dir" ${var_args[@]+"${var_args[@]}"}
  verify_variants_dir "$go_var_dir" "$var_fmt" 64 96

  php_opt_out="$TMP_DIR/php-opt-${mode}.webp"
  php_stdout="$(php "$PHP_CLIENT" optimize "$SYNTH_PNG" "$php_opt_out" "$opt_json")"
  verify_optimize_json "$php_stdout" "webp" "$mode"
  verify_image "$php_opt_out" "webp" ""

  php_var_dir="$TMP_DIR/php-variants-${mode}"
  php "$PHP_CLIENT" variants "$SYNTH_PNG" '[64,96]' "$php_var_dir" ${var_args[@]+"${var_args[@]}"}
  verify_variants_dir "$php_var_dir" "$var_fmt" 64 96
done

expect_no_overwrite "$TMP_DIR/go-opt-omitted.webp" "$GO_BIN" optimize "$SYNTH_PNG" "$TMP_DIR/go-opt-omitted.webp" '{"format":"webp"}'
expect_no_overwrite "$TMP_DIR/php-opt-omitted.webp" php "$PHP_CLIENT" optimize "$SYNTH_PNG" "$TMP_DIR/php-opt-omitted.webp" '{"format":"webp"}'

# Duplicate CLI widths and JSON object widths must fail without creating output dir
expect_reject_bounded 5000 "$TMP_DIR/go-dup-variants" "$GO_BIN" variants "$SYNTH_PNG" '[64,64]' "$TMP_DIR/go-dup-variants"
expect_reject_bounded 5000 "$TMP_DIR/php-dup-variants" php "$PHP_CLIENT" variants "$SYNTH_PNG" '[64,64]' "$TMP_DIR/php-dup-variants"
expect_reject_bounded 5000 "$TMP_DIR/php-obj-widths" php "$PHP_CLIENT" variants "$SYNTH_PNG" '{"0":64}' "$TMP_DIR/php-obj-widths"

# FIFO bounded timeout + regular file control
FIFO_PATH="$TMP_DIR/input.fifo"
mkfifo "$FIFO_PATH"
expect_reject_bounded 5000 "$TMP_DIR/go-fifo.webp" "$GO_BIN" optimize "$FIFO_PATH" "$TMP_DIR/go-fifo.webp"
expect_reject_bounded 5000 "$TMP_DIR/php-fifo.webp" php "$PHP_CLIENT" optimize "$FIFO_PATH" "$TMP_DIR/php-fifo.webp"

REG_CONTROL="$TMP_DIR/regular-control.png"
cp "$SYNTH_PNG" "$REG_CONTROL"
"$GO_BIN" optimize "$REG_CONTROL" "$TMP_DIR/go-reg-control.webp" '{"format":"webp"}' >/dev/null
verify_image "$TMP_DIR/go-reg-control.webp" "webp" ""
php "$PHP_CLIENT" optimize "$REG_CONTROL" "$TMP_DIR/php-reg-control.webp" '{"format":"webp"}' >/dev/null
verify_image "$TMP_DIR/php-reg-control.webp" "webp" ""

# Programmatic strict validation, wire serialization (no strict key), and duplicate widths
GO_PROG_DIR="$TMP_DIR/go-prog"
mkdir -p "$GO_PROG_DIR"
cp "$REPO_ROOT/service/clients/go/"*.go "$GO_PROG_DIR/"
if [[ -f "$REPO_ROOT/service/clients/go/go.mod" ]]; then
  cp "$REPO_ROOT/service/clients/go/go.mod" "$GO_PROG_DIR/go.mod"
fi
cat <<'EOF' > "$GO_PROG_DIR/client_test.go"
package main

import (
	"os"
	"testing"
)

func TestProgrammaticStrictAndDuplicates(t *testing.T) {
	origin := os.Getenv("MOCK_ORIGIN")
	b, err := ReadLocalImageBytes(os.Getenv("SYNTH_PNG_PATH"))
	if err != nil {
		t.Fatalf("ReadLocalImageBytes failed: %v", err)
	}
	if _, err := Optimize(b, nil, origin, DefaultTimeout); err != nil {
		t.Fatalf("Optimize(nil) failed: %v", err)
	}
	falseOpts := map[string]any{"strict": false}
	if _, err := Optimize(b, falseOpts, origin, DefaultTimeout); err != nil {
		t.Fatalf("Optimize(strict=false) failed: %v", err)
	}
	if v, ok := falseOpts["strict"].(bool); !ok || v {
		t.Fatalf("caller options mutated: %+v", falseOpts)
	}
	trueOpts := map[string]any{"strict": true}
	if _, err := Optimize(b, trueOpts, origin, DefaultTimeout); err == nil {
		t.Fatal("expected Optimize(strict=true) to reject thresholdMet=false")
	}
	if v, ok := trueOpts["strict"].(bool); !ok || !v {
		t.Fatalf("caller options mutated: %+v", trueOpts)
	}
	items, err := Variants(b, []int{64, 64}, map[string]any{"strict": false}, origin, DefaultTimeout)
	if err != nil {
		t.Fatalf("Variants(duplicate widths, strict=false) failed: %v", err)
	}
	if len(items) != 2 {
		t.Fatalf("expected 2 items for programmatic duplicate widths, got %d", len(items))
	}
	if _, err := Variants(b, []int{64, 64}, map[string]any{"strict": true}, origin, DefaultTimeout); err == nil {
		t.Fatal("expected Variants(strict=true) to reject thresholdMet=false")
	}
}
EOF

cat <<'EOF' > "$TMP_DIR/mock-harness.cjs"
const http = require("node:http");
const fs = require("node:fs");
const { spawn } = require("node:child_process");

const [synthPngPath, phpClientPath, goProgDir, useGoMod] = process.argv.slice(2);
const synthB64 = fs.readFileSync(synthPngPath).toString("base64");
const token = process.env.BEARER_TOKEN || "";

const server = http.createServer((req, res) => {
  if (token && req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "bad token" } }));
    return;
  }
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "BAD_JSON", message: "invalid json" } }));
      return;
    }
    if (!parsed.options || typeof parsed.options !== "object" || Array.isArray(parsed.options)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "BAD_OPTIONS", message: "options must be object" } }));
      return;
    }
    if (Object.prototype.hasOwnProperty.call(parsed.options, "strict")) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "STRICT_ON_WIRE", message: "strict must not be serialized" } }));
      return;
    }
    if (req.url === "/v1/optimize") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        dataBase64: synthB64,
        width: 128,
        height: 128,
        format: "png",
        actualSsim: 0.70,
        targetSsim: 0.95,
        thresholdMet: false,
        sizeTargetMet: true
      }));
      return;
    }
    if (req.url === "/v1/variants") {
      const widths = Array.isArray(parsed.widths) ? parsed.widths : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        variants: widths.map((w) => ({
          requestedWidth: w,
          dataBase64: synthB64,
          width: w,
          height: w,
          format: "png",
          actualSsim: 0.70,
          targetSsim: 0.95,
          thresholdMet: false,
          sizeTargetMet: true
        }))
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
});

function runAsync(cmd, args, opts, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const child = spawn(cmd, args, { ...opts, stdio: "inherit" });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    child.once("error", finish);
    child.once("close", (code, signal) => {
      if (timedOut) {
        finish(new Error(`${cmd} timed out after ${timeoutMs}ms`));
      } else if (code !== 0) {
        finish(new Error(`${cmd} exited with code ${code}${signal ? ` (signal ${signal})` : ""}`));
      } else {
        finish(null);
      }
    });
  });
}

async function run() {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    const { port } = server.address();
    const mockOrigin = `http://127.0.0.1:${port}`;
    const phpCode = `
      require getenv('PHP_CLIENT_PATH');
      $origin = getenv('MOCK_ORIGIN');
      $bytes = read_local_image_bytes(getenv('SYNTH_PNG_PATH'));
      optimize_image($bytes, [], $origin);
      optimize_image($bytes, ['strict' => false], $origin);
      $threw = false;
      try { optimize_image($bytes, ['strict' => true], $origin); } catch (RuntimeException $e) { $threw = true; }
      if (!$threw) { fwrite(STDERR, "Expected PHP optimize_image strict=true to reject\\n"); exit(1); }
      $items = image_variants($bytes, [64, 64], ['strict' => false], $origin);
      if (count($items) !== 2) { fwrite(STDERR, "Expected 2 PHP duplicate variant items\\n"); exit(1); }
      $threwVar = false;
      try { image_variants($bytes, [64, 64], ['strict' => true], $origin); } catch (RuntimeException $e) { $threwVar = true; }
      if (!$threwVar) { fwrite(STDERR, "Expected PHP image_variants strict=true to reject\\n"); exit(1); }
    `;
    const phpEnv = { ...process.env, MOCK_ORIGIN: mockOrigin, PHP_CLIENT_PATH: phpClientPath, SYNTH_PNG_PATH: synthPngPath };
    await runAsync("php", ["-r", phpCode], { env: phpEnv }, 30000);

    const goEnv = { ...process.env, MOCK_ORIGIN: mockOrigin, SYNTH_PNG_PATH: synthPngPath };
    if (useGoMod !== "1") {
      goEnv.GO111MODULE = "off";
    }
    await runAsync("go", ["test", "-v", "."], { cwd: goProgDir, env: goEnv }, 60000);
  } finally {
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
EOF
node "$TMP_DIR/mock-harness.cjs" "$SYNTH_PNG" "$PHP_CLIENT" "$GO_PROG_DIR" "$USE_GO_MOD"

echo "Go and PHP smoke checks passed."
