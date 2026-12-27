# Ecosystem Compatibility (`image-optimizer-ssim@0.4.0`)

`image-optimizer-ssim` is a Node.js/TypeScript library and CLI that pairs `sharp` (`>=0.35.6`, peer dependency) with `ssim.js` to produce SSIM-guided WebP images.

## Compatibility Matrix

| Target | Status | Notes |
| --- | --- | --- |
| Ubuntu on Node.js `20.9`, `22`, `24`; Linux, macOS, Windows on Node.js `22` | **Verified** | `engines.node` is `>=20.9.0`; `sharp >=0.35.6` required. `image-optimizer-ssim@0.4.0` is published on npm; isolated tests run against the installed consumer package. |
| CommonJS (`require`) | **Verified** | Package entry is `dist/index.js` (`main`). |
| ESM `import` of CJS | **Verified** | Node ESM can `import { optimize, OptimizerError } from 'image-optimizer-ssim'`. **Not** a dual CJS/ESM package. |
| `pnpm`, Yarn PnP (Linux) | **Previously tested** | Tested previously on Linux; re-verify for final `0.4.0` release if using strict hoisting/PnP. |
| Bun, Deno | **Unverified** | Native `sharp` / Node-API compatibility is not verified here. |
| Electron (main process) | **Unverified** | Must run in the Node.js main process only, with ABI matching `sharp`. See [electron-main.cjs](../examples/frameworks/electron-main.cjs). |
| ARM64, musl (Alpine Linux) | **Unverified** | Depends on `sharp` prebuilt binaries or source builds for the target libc/arch. |
| Browser, Flutter | **Unsupported** | Cannot run `sharp` (native libvips / Node-API). |
| Future service clients | **Separate** | Browser/mobile/edge clients should call a separate backend service rather than running `sharp` in-process. |

## Integration Paths

1. **Node.js / TypeScript Server-Side Buffer API:**
   Use `optimize(buffer, { onThresholdFailure: 'throw' })` directly in Node.js server runtimes (Node HTTP, Express, Fastify, NestJS, Next.js Node.js runtime). See [examples/frameworks/README.md](../examples/frameworks/README.md).
2. **Non-Node Languages (CLI Wrappers):**
   Use the `image-optimizer-ssim` CLI binary via argument arrays (no shell interpolation). Existing wrappers for Python, Go, Rust, PHP, and Java are documented in [examples/README.md](../examples/README.md).

## Strict Failure Policy & Untrusted Uploads

- **Strict failure policy:** `optimize()` defaults to `onThresholdFailure: 'best-effort'`. Server integrations handling quality guarantees should explicitly pass `onThresholdFailure: 'throw'` and handle `OptimizerError` (`INVALID_INPUT`, `INVALID_OPTIONS`, `UNSUPPORTED_FORMAT`, `LIMIT_EXCEEDED`, `THRESHOLD_NOT_MET`, `PROCESSING_FAILED`).
- **Untrusted upload caveats:** Enforce HTTP/IPC payload size caps (`<= 16 MiB` default `maxInputBytes`) before buffering, do not fetch remote URLs from user input, and apply authentication, rate limiting, and content validation before exposing endpoints publicly.

## Actionable Smoke & Integration Commands

> **Verification Status:** Tested on Linux (Node `24.11`, packed `image-optimizer-ssim@0.4.0`, `sharp@0.35.6`) in copied isolated consumer directories with the installed package: Node HTTP `3/3` passed (including chunked overflow); Express `5.3.0`, Fastify `5.12.10`, and NestJS `12.7.6` passed loopback WebP `200` and invalid `400` checks; Next.js route (`nextjs-route.ts`) passed TypeScript compilation and direct handler `200`/`400`/`413` checks (**full Next.js runtime not tested**); Electron (`electron-main.cjs`) **not tested**. No CI workflow is configured yet (planned separately).

Copy the target example into an isolated consumer directory with `image-optimizer-ssim@0.4.0` and `sharp@0.35.6` installed (or run the Node built-in HTTP integration test, which tests `POST /optimize`, `400 INVALID_INPUT`, and chunked overflow):

```sh
node --test examples/frameworks/node-http.test.mjs
```

Generate a local synthetic image and run a manual smoke request against `examples/frameworks/node-http-server.mjs`:

```sh
node -e "require('sharp')({create:{width:800,height:600,channels:3,background:{r:120,g:160,b:200}}}).png().toFile('sample.png')"
node examples/frameworks/node-http-server.mjs
# In another shell:
curl -sS -X POST --data-binary @sample.png -H 'Content-Type: image/png' http://127.0.0.1:3000/optimize -o out.webp
```
