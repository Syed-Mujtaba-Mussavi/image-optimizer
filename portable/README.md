# Portable WASM Image Engine PoC

Isolated browser-side proof of concept replacing Sharp for a narrow static image path using pinned WASM codecs (`@jsquash/jpeg`, `@jsquash/webp`, `@jsquash/resize`) and `ssim.js` inside a dedicated Web Worker.

## Verification Status

- **Verified Chrome-only proof (not universal)**: Synthetic smoke suite (`7/7` checks) passed in a sandboxed headless Chrome `154` browser against the built Vite `8.4.6` bundle.
- **No cross-browser or production claims**: Firefox, Safari, mobile browsers, and real-world camera/device corpora are unverified.
- **No Sharp equivalence**: Output bytes, resampling kernels, and SSIM scores are not claimed equivalent to Sharp.

## Scope & Limits

- **Input**: Static baseline 8-bit 3-component JPEG (`SOF0`) only, with valid `EOI` and no trailing bytes; default caps are `4 MiB` (`maxSourceBytes`), `1 MP` / `1,000,000` pixels (`maxPixels`), and `4096` px max edge (`maxDimension`).
- **Rejected before decode**: Malformed JPEG markers/lengths, `APP1` (EXIF/XMP), `APP2` (ICC profiles), progressive (`SOF2`) and all non-baseline SOF markers, non-8-bit precision, non-3-component images (e.g., grayscale or CMYK), zero-dimension headers, incomplete/empty/restart-only scans, missing `EOI`, and trailing bytes after `EOI`.
- **Output**: WebP only (`RIFF`/`WEBP`), with optional `maxWidth` downscaling without enlarging.
- **Selection**: Up to `5` candidate qualities (default `[50, 62, 74, 84, 92]`), evaluated on luminance SSIM at longest edge `<= 256` against decoded WebP output; selects the smallest qualifying byte length.
- **No silent fallback**: `strict` mode (default) throws `THRESHOLD_MISS` if targets are missed instead of falling back to `best-effort`, original JPEG, Canvas, Sharp, or remote uploads.
- **Hard worker timeout**: `optimizeInWorker` terminates the Web Worker and rejects with `TIMEOUT` after `timeoutMs` (integer in `1..2147483647` ms, default `15000` ms).
- **Synthetic test only**: Smoke checks exercise synthetic canvas-generated JPEGs and crafted headers only.

## Optional PoC Dependencies & Licenses

Runtime dependencies (isolated inside `portable/`, no Sharp or native C++ addons):

- `@jsquash/jpeg` (`1.6.0`) — Apache-2.0
- `@jsquash/resize` (`2.1.1`) — Apache-2.0
- `@jsquash/webp` (`1.5.0`) — Apache-2.0
- `ssim.js` (`3.5.0`) — MIT

Dev/test dependencies (not shipped in runtime bundle):

- `vite` (`8.4.6`) — MIT
- `playwright-core` (`1.66.1`) — Apache-2.0 (launches an existing system Chrome via `CHROME_PATH`, default `/usr/bin/google-chrome`, without disabling the Chrome sandbox)

Verify transitive dependency licenses from `portable/package-lock.json` before any production adoption.

## Local Verification (Node 24)

```bash
cd portable
npm ci
npm audit --omit=dev
npm run build
npm test
```

Set `CHROME_PATH` if Google Chrome is not located at `/usr/bin/google-chrome`.
