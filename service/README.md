# image-optimizer-ssim Local HTTP Service

Local-only HTTP and Docker baseline wrapping the compiled `dist/index.js` engine using Node's built-in `node:http` and `child_process.fork` (zero additional web dependencies).

## Prerequisites

- Node.js `>= 20.9.0`
- Built engine (`npm run build` so `dist/index.js` exists) and `sharp` installed

## Run Locally

```bash
npm run build
node service/server.cjs
```

By default the service binds to `127.0.0.1:8080`.

## Run Tests

```bash
npm run build
node --test service/test.cjs
```

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address. Any non-loopback host fails startup unless `BEARER_TOKEN` is set. |
| `PORT` | `8080` | Listening port (`0` selects an ephemeral port). |
| `BEARER_TOKEN` | _(unset)_ | Optional on loopback; required (non-empty, no whitespace) for non-loopback binds. Enforced on `/v1/*`. |
| `JOB_TIMEOUT_MS` | `30000` | Real child-process deadline in milliseconds (`SIGTERM` followed by `SIGKILL` escalation). |
| `BODY_TIMEOUT_MS` | `30000` | Request body read deadline in milliseconds before returning `408`. |
| `RESPONSE_TIMEOUT_MS` | `30000` | Response write/drain deadline in milliseconds after request processing completes; destroys stalled sockets so the concurrency slot is released. |
| `MAX_CONCURRENT_JOBS` | `2` | Maximum concurrent in-flight `/v1/*` requests (held from pre-body admission until response completion/close/`RESPONSE_TIMEOUT_MS`) and forked worker processes before returning `503`. |
| `MAX_BODY_BYTES` | `25165824` | Maximum encoded HTTP request body size (24 MiB), enforced via `Content-Length` before buffering and during streaming reads (`413`). |
| `MAX_RESPONSE_BYTES` | `33554432` | Maximum serialized HTTP response size in UTF-8 bytes (32 MiB); oversized normal responses return `413`, and error payloads are bounded to fit. |

## Endpoints

See [openapi.json](./openapi.json) for the full schema.

- `GET /healthz` -> `200 {"status":"ok"}`
- `GET /version` -> `200 {"name":"image-optimizer-ssim","version":"0.4.0","apiVersion":"v1"}`
- `POST /v1/optimize` -> JSON `{ imageBase64, options? }` -> `200` `{ dataBase64, format, width, ...metadata }` (includes `sizeTargetMet`, `thresholdMet`, `compressionRatio`, `inputFormat`, `durationMs`, `evaluations`)
- `POST /v1/variants` -> JSON `{ imageBase64, widths, options? }` -> `200` `{ variants: [{ requestedWidth, dataBase64, format, width, ...metadata }] }`

### Supported Codecs & Constraints

- **Output formats (`options.format`)**: `webp` (default), `jpeg`, `png`, `avif` on both `/v1/optimize` and `/v1/variants`.
- **Service width cap**: `options.width` and `widths[]` are capped at `1..16383` pixels across all output codecs (never enlarges).
- **Codec constraints**:
  - `webp`: lossy (`quality` `1..100`) and `lossless: true`.
  - `jpeg`: lossy-only (`quality` `1..100`); does not preserve alpha transparency or support true lossless encoding.
  - `png`: lossless codec; photographic images cannot lower lossy quality to meet tight `maxOutputBytes` budgets without resizing.
  - `avif`: lossy and `lossless: true`; substantially higher CPU encode time, so large images or wide quality sweeps may hit `JOB_TIMEOUT_MS` (`504`) or `maxEvaluations` (`413`).
- **Byte budget & strict failure**: optional `options.maxOutputBytes` (positive integer) is tracked via `sizeTargetMet` (`true` when unset or satisfied). With `onThresholdFailure: "throw"`, missing either `minSsim` or `maxOutputBytes` fails with `422` (`THRESHOLD_NOT_MET`) with no hidden codec or mode fallback.

### Security & Limits

- Strict RFC 8259 JSON parsing rejects duplicate keys at any depth and unknown fields.
- Strict padded Base64 validation rejects URLs, `data:` URIs, whitespace, and non-canonical padding.
- Caller limit overrides (`maxInputBytes`, `maxInputPixels`, `maxVariants`, `maxEvaluations`) are rejected with `400`; the underlying library enforces its defaults (`16 MiB`, `4,194,304 px`, `8` variants, `50` evaluations).
- Request body reads are bounded by `MAX_BODY_BYTES` (`413`, checked on declared `Content-Length` and streamed bytes) and `BODY_TIMEOUT_MS` (`408`).
- Serialized normal responses exceeding `MAX_RESPONSE_BYTES` return `413` (`LIMIT_EXCEEDED`). Error payloads are bounded to `<= MAX_RESPONSE_BYTES`: if the full `{"error":{"code","message"}}` JSON exceeds the cap, the server truncates `message` with `...` on UTF-16 surrogate boundaries; if `message: ""` still does not fit, it drops `message` (`{"error":{"code"}}`); for extremely tiny caps that cannot fit the error code, it falls back to `{"error":{}}` (`>= 12` bytes), `{}` (`>= 2` bytes), or an empty body (`1` byte).
- `MAX_CONCURRENT_JOBS` caps both in-flight `/v1/*` requests and active forked worker processes, returning `503` (`Retry-After: 1`) when saturated. An in-flight request slot is held from pre-body admission through response `finish`/`close` (even after the worker process exits), with `RESPONSE_TIMEOUT_MS` destroying stalled slow-reader sockets so slots recover deterministically.
- No filesystem image reads, remote URL fetches, or secret logging.
- Each job runs in a forked worker with scrubbed environment (`BEARER_TOKEN` is never passed to workers) and is killed on deadline, client disconnect, or server shutdown.

## Docker (Local Loopback Only)

The Docker image builds the TypeScript engine from the root manifest, installs production runtime dependencies (`sharp`, `ssim.js`) from `service/package.json` + `service/package-lock.json`, and preserves the root `package.json` in the runtime stage for `/version`.

Generate or refresh `service/package-lock.json` if needed, then build from the repository root:

```bash
npm --prefix service install --package-lock-only
docker build -f service/Dockerfile -t image-optimizer-local .
```

Verify runtime dependencies offline with `--network none`:

```bash
docker run --rm --network none image-optimizer-local node -e "require('sharp'); require('ssim.js'); console.log('ok')"
```

Run locally bound strictly to the host loopback interface (`127.0.0.1`). Because container port forwarding requires binding `0.0.0.0` inside the container namespace, provide an explicit `BEARER_TOKEN`:

```bash
docker run --rm \
  -p 127.0.0.1:8080:8080 \
  -e HOST=0.0.0.0 \
  -e BEARER_TOKEN="replace-with-local-random-token" \
  image-optimizer-local
```

Verify local loopback endpoints from another terminal:

```bash
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/version
```

Do not publish or deploy this service to public interfaces.
