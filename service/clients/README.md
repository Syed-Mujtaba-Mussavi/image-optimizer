# image-optimizer-ssim Local Clients

Minimal standard-library clients for the local-only `image-optimizer-ssim` HTTP service (`POST /v1/optimize`, `POST /v1/variants`).

## Shared Contract & Invariants

- **Local-only origin**: Defaults to `http://127.0.0.1:8080`. Only `http`/`https` loopback origins (`127.0.0.1`, `localhost`, `::1`) without credentials, query, fragment, or path are accepted.
- **No redirects or proxies**: HTTP redirects and environment/system proxies are explicitly disabled (`node:http`/`node:https` `request` with `agent: false` + 3xx rejection in JS, empty `ProxyHandler` + no-redirect handler in Python, `Proxy: nil` + `CheckRedirect` error in Go, `CURLOPT_FOLLOWLOCATION => false` + `CURLOPT_PROXY => ''` in PHP) so local data and tokens cannot be forwarded externally.
- **Local regular-file reads**: Clients accept local regular file paths or in-memory bytes only (never remote URLs, `file:`/`data:` URIs, or PHP stream wrappers) and bound actual reads on the opened file descriptor to `16 MiB` (`16777216` bytes).
- **Finite timeouts**: Defaults to `30000 ms` (`30s`).
- **Bearer token**: Read from `BEARER_TOKEN` environment variable only; never passed via CLI flags or logged.
- **Bounded responses**: Caps HTTP response reads and base64 payload lengths at `32 MiB` (`33554432` bytes).
- **Response validation & strict vs best-effort**: Validates HTTP status, strict `dataBase64` encoding/length (decodes to non-empty bounded bytes), `width`/`height` (positive integers), safe `format` matching opted `options.format` (when set and not `auto`), `actualSsim` (in `[0, 1]`), and optional `targetSsim`, `thresholdMet`, and `sizeTargetMet`. Defaults to the service's best-effort mode (preserving honest `thresholdMet` / `sizeTargetMet` / `actualSsim` / `targetSsim` flags); when `options.strict === true` is explicitly requested, HTTP `422` errors or any missed target (`thresholdMet === false`, `sizeTargetMet === false`, or `actualSsim` below target) are rejected.
- **No overwriting**: CLI examples use exclusive file creation (`wx` / `xb` / `O_EXCL` / `fopen(..., 'xb')`) and fail if the output file already exists.

## Sample Commands

Start the local service first:

```bash
npm run build
node service/server.cjs
```

Optional auth (if `BEARER_TOKEN` is set on the server):

```bash
export BEARER_TOKEN="replace-with-local-token"
```

### Node.js (`node:http`/`node:https`, Node >= 20.9.0)

```bash
node service/clients/js/client.mjs optimize ./input.png ./out.webp '{"format":"webp","minSsim":0.98}'
node service/clients/js/client.mjs variants ./input.png '[320,640]' ./out-dir '{"format":"webp"}'
```

### Python (`urllib`, Python >= 3.9)

```bash
python3 service/clients/python/client.py optimize ./input.png ./out.webp '{"format":"webp","minSsim":0.98}'
python3 service/clients/python/client.py variants ./input.png '[320,640]' ./out-dir '{"format":"webp"}'
```

### Go (`net/http`, Go >= 1.21)

```bash
(cd service/clients/go && go build . && GOOS=windows GOARCH=amd64 go build -o /tmp/go-client.exe .)
(cd service/clients/go && go run . optimize ../../../input.png ../../../out.webp '{"format":"webp","minSsim":0.98}')
(cd service/clients/go && go run . variants ../../../input.png '[320,640]' ../../../out-dir '{"format":"webp"}')
```

### PHP (`curl`, PHP >= 8.1 with `ext-curl` and `ext-json`)

```bash
php service/clients/php/client.php optimize ./input.png ./out.webp '{"format":"webp","minSsim":0.98}'
php service/clients/php/client.php variants ./input.png '[320,640]' ./out-dir '{"format":"webp"}'
```

## Smoke Tests (JS & Python)

Both smoke tests spin up an ephemeral `service/server.cjs` on `127.0.0.1` and synthetic local HTTP servers (no external requests) to verify real `optimize`/`variants`, invalid origin and remote path rejection, strict miss HTTP `422` and strict client target rejection, best-effort honest flags, format mismatch rejection, local redirect safety, and proxy-env bypass (`NODE_USE_ENV_PROXY=1` / `HTTP_PROXY` spy server in JS):

```bash
npm run build
node service/clients/smoke.mjs
python3 service/clients/smoke.py
```

## Smoke Tests & CI (Go & PHP)

Run the Go and PHP smoke suite (`service/clients/smoke-go-php.sh`, used in CI on `ubuntu-latest`) against an ephemeral loopback `service/server.cjs` (requires `node`, `go`, and `php` with `ext-curl` and `ext-json`):

```bash
npm run build
bash service/clients/smoke-go-php.sh
```

Manual CI verification steps against a `PORT=18080` instance:

1. Build engine (`npm ci && npm run build`).
2. Start `HOST=127.0.0.1 PORT=18080 node service/server.cjs &` and wait for `GET /healthz`.
3. Generate a synthetic PNG via `node -e "require('sharp')({create:{width:64,height:64,channels:3,background:{r:20,g:120,b:200}}}).png().toFile('/tmp/smoke.png')"`.
4. Run `node service/clients/smoke.mjs` and `python3 service/clients/smoke.py`.
5. Run `(cd service/clients/go && go vet . && go build -o /tmp/go-client . && GOOS=windows GOARCH=amd64 go build -o /tmp/go-client.exe . && SERVICE_ORIGIN=http://127.0.0.1:18080 /tmp/go-client optimize /tmp/smoke.png /tmp/go-out.webp '{"format":"webp"}')` and verify non-empty output + fail on existing `/tmp/go-out.webp`.
6. Run `php -l service/clients/php/client.php && SERVICE_ORIGIN=http://127.0.0.1:18080 php service/clients/php/client.php optimize /tmp/smoke.png /tmp/php-out.webp '{"format":"webp"}'` and verify non-empty output + fail on existing `/tmp/php-out.webp`.
