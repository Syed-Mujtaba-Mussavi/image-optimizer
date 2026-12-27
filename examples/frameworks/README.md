# Framework Compatibility Examples (`image-optimizer-ssim@0.4.0`)

Minimal, isolated server-side examples using the `image-optimizer-ssim` **Buffer API** (`optimize`) with an explicit strict failure policy (`onThresholdFailure: 'throw'`).

> **Status:** `image-optimizer-ssim@0.4.0` is published on npm. Verification on Linux (Node `24.11`, packed `0.4.0`, `sharp@0.35.6`) in isolated consumer setups with the installed package: Node HTTP (`node-http.test.mjs`) `3/3` passed (including chunked overflow); Express `5.3.0`, Fastify `5.12.10`, and NestJS `12.7.6` passed actual loopback WebP `200` / invalid `400` checks; Next.js route (`nextjs-route.ts`) passed TypeScript `5.7.3` compilation and direct handler `200`/`400`/`413` checks (**full Next.js runtime not tested**); Electron (`electron-main.cjs`) **not tested**. Candidate CI workflow `.github/workflows/frameworks.yml` is configured (hosted execution pending); local reproducible harness `npm run build && node examples/frameworks/smoke.mjs` passed twice against packed local `0.4.0` (Node `24.11`, `sharp@0.35.6`, Express `5.3.0`, Fastify `5.12.10`, NestJS `12.7.6`, TypeScript `5.7.3`). Existing CLI wrappers in [examples/README.md](../README.md) cover Python, Go, Rust, PHP, and Java.

## Requirements

- **Node.js:** `>=20.9.0`
- **Peer dependency:** `sharp >=0.35.6` (e.g. `sharp@0.35.6`) on a Sharp-supported native platform
- **Package:** `image-optimizer-ssim@0.4.0` (installed consumer package)

## Security & Untrusted Upload Caveats

These examples are minimal local compatibility references, **not** production-hardened endpoints:

- **No remote downloads:** Examples accept raw local/request `Buffer` bytes only and never fetch remote URLs.
- **Enforce byte caps before buffering:** Each server enforces a `16 MiB` request limit (`16 * 1024 * 1024` bytes, matching `maxInputBytes`) before passing data to `optimize()`.
- **Pixel & evaluation caps:** `optimize()` defaults to `maxInputPixels: 4_194_304` and `maxEvaluations: 50`, and rejects animated GIF/PNG/WebP/HEIF inputs.
- **Production hardening needed:** Add authentication, rate limiting, `Content-Type` / magic-byte validation, timeouts, and worker/queue isolation before exposing any endpoint to untrusted uploads.

## Automated Local Node HTTP Integration Test

Uses only Node.js built-ins (`node:test`, `node:assert/strict`, `node:http`) plus the already-required `sharp` peer dependency (no new runtime library dependencies):

```sh
node --test examples/frameworks/node-http.test.mjs
```

## Isolated Framework Setup & Smoke Commands

Generate a local synthetic test image (no remote download):

```sh
node -e "require('sharp')({create:{width:800,height:600,channels:3,background:{r:120,g:160,b:200}}}).png().toFile('sample.png')"
```

### 1. Node.js Built-in HTTP (`node-http-server.mjs`)

No extra framework packages required:

```sh
node examples/frameworks/node-http-server.mjs
# In another shell:
curl -sS -X POST --data-binary @sample.png -H 'Content-Type: image/png' http://127.0.0.1:3000/optimize -o out.webp
```

### 2. Express (`express-server.mjs`)

Copy `examples/frameworks/express-server.mjs` into an isolated consumer directory with `express`, `image-optimizer-ssim@0.4.0`, and `sharp@0.35.6` installed, then run the copied file:

```sh
npm install express image-optimizer-ssim@0.4.0 sharp@0.35.6
cp /path/to/repo/examples/frameworks/express-server.mjs ./express-server.mjs
node ./express-server.mjs
# In another shell:
curl -sS -X POST --data-binary @sample.png -H 'Content-Type: image/png' http://127.0.0.1:3001/optimize -o out.webp
```

### 3. Fastify (`fastify-server.mjs`)

Copy `examples/frameworks/fastify-server.mjs` into an isolated consumer directory with `fastify`, `image-optimizer-ssim@0.4.0`, and `sharp@0.35.6` installed, then run the copied file:

```sh
npm install fastify image-optimizer-ssim@0.4.0 sharp@0.35.6
cp /path/to/repo/examples/frameworks/fastify-server.mjs ./fastify-server.mjs
node ./fastify-server.mjs
# In another shell:
curl -sS -X POST --data-binary @sample.png -H 'Content-Type: image/png' http://127.0.0.1:3002/optimize -o out.webp
```

### 4. NestJS (`nestjs-controller.ts`)

Install NestJS server packages in an isolated TypeScript project:

```sh
npm install @nestjs/common @nestjs/core @nestjs/platform-express reflect-metadata rxjs image-optimizer-ssim@0.4.0 sharp@0.35.6
```

Compile with `tsc` (or run via your NestJS build) and `POST /optimize` with a binary image body (`Content-Type: image/png`, `<= 16 MiB`).

### 5. Next.js App Router (`nextjs-route.ts`)

Copy into `app/api/optimize/route.ts` in an isolated Next.js (`next`) project with `image-optimizer-ssim@0.4.0` and `sharp@0.35.6` installed. Keep `export const runtime = 'nodejs';` (Edge runtime cannot run Sharp). Smoke test against `http://127.0.0.1:3000/api/optimize` with `curl` as above.

### 6. Electron Main Process (`electron-main.cjs`)

> **Unverified runtime:** Electron is not yet verified in the compatibility matrix; native `sharp` binaries must match Electron's Node/ABI version.

Install `electron`, `image-optimizer-ssim@0.4.0`, and `sharp@0.35.6` in an isolated Electron app, rebuild native modules for Electron if required, and invoke `ipcRenderer.invoke('image:optimize', uint8Array)` from a preload script with `contextIsolation: true` and `nodeIntegration: false`.
