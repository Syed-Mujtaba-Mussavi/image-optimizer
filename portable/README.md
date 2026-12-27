# Portable WASM Image Engine PoC

Isolated browser-side proof of concept replacing Sharp for a narrow static image path using pinned WASM codecs (`@jsquash/jpeg`, `@jsquash/webp`, `@jsquash/resize`) and `ssim.js` inside a dedicated Web Worker.

## Scope & Honest Limitations

- **Input**: Static baseline 8-bit 3-component JPEG (`SOF0`) only, capped at `4 MiB` and `1 MP` (`1,000,000` pixels) by default.
- **Rejected before decode**: Malformed JPEG markers/lengths, `APP1` (EXIF), `APP2` (ICC), progressive (`SOF2`) and non-baseline SOF markers, non-8-bit precision, and non-3-component images (e.g., grayscale or CMYK).
- **Output**: WebP only (`RIFF`/`WEBP`), optional `maxWidth` downscale without enlarging.
- **Selection**: Up to 5 candidate qualities, evaluated on luminance SSIM at longest edge `<= 256` against decoded WebP output; picks smallest qualifying byte length, with explicit `strict` (`THRESHOLD_MISS`) vs `best-effort` mode. No silent fallback or remote upload.
- **No Sharp equivalence**: Output bytes, resampling kernels, and SSIM behavior are not claimed equivalent to Sharp.
- **Synthetic test only**: Smoketest exercises synthetic canvas-generated JPEGs and crafted headers only. No device/browser support claims are made prior to local verification.
- **Not for production deployment**: Isolated branch/directory PoC with no package root changes.

## Local Verification (Node 24)

```bash
cd portable
npm install
npm audit --omit=dev
npm run build
npm run preview
```

In a separate terminal with headless Chrome:

```bash
google-chrome --headless --dump-dom --virtual-time-budget=10000 http://127.0.0.1:4173/
```

Inspect `data-smoke-status="passed"` and the JSON payload in `#smoke-output`.
