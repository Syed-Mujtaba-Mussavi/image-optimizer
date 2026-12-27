# Shared Decode Experiment (`reuseDecoded`)

## Scope and Status

This is an isolated performance experiment evaluating repeated Sharp decoding versus an explicit opt-in shared raw RGBA decode inside `variants()`.

- **No default change**: `variants()` keeps repeated Sharp decoding as the default (`reuseDecoded` omitted or `false`) with exact byte-for-byte parity.
- **Experimental opt-in only**: `reuseDecoded?: boolean` is accepted only on `variants()` and rejected on `optimize()`.
- **No release/CLI/dependency changes**: No CLI flags, package version, or dependencies were modified.

## Design Comparison

### Baseline (default: `reuseDecoded` omitted or `false`)

Each requested width runs `decode(input, maxInputPixels, requestedWidth)`:

1. Inspects container metadata and enforces format/animation/pixel caps.
2. Applies EXIF orientation via `.rotate()`.
3. Resizes during the decode pipeline via `.resize({ width, withoutEnlargement: true })`.
4. Converts to 8-bit sRGB RGBA via `.toColourspace('srgb').ensureAlpha().raw()`.

For JPEG (and other codecs with shrink-on-load support), libvips/libjpeg can perform DCT shrink-on-load before Lanczos resampling.

### Opt-in (`reuseDecoded: true` on `variants`)

1. Decodes the input once via `decode(input, maxInputPixels)` (EXIF-rotated 8-bit sRGB RGBA).
2. For each requested width sequentially:
   - If `width >= decoded.info.width`, reuses the decoded RGBA buffer directly (`withoutEnlargement: true`).
   - Otherwise resizes from the shared raw RGBA buffer via `sharp(decoded.data, { raw }).resize({ width, withoutEnlargement: true }).raw()`.

## Why the Default Was Not Changed

Shrink-on-load during compressed decode and resizing after `.toColourspace('srgb').ensureAlpha()` on raw RGBA buffers execute different resampling pipelines. As a result, `reuseDecoded: true` can produce slightly different pixel values and output byte sizes compared to repeated Sharp decode (for example, JPEG width `240` differed by `+986` bytes). Each pipeline also computes its SSIM self-score against its own resized reference, so baseline and shared-decode SSIM values use distinct references and cannot be compared or subtracted directly. Because exact byte parity with the default path is not guaranteed across codecs and inputs, shared decode cannot safely replace the default.

## Safety, Caps, and Policy

- **Validation**: `validate()` rejects unknown options and non-boolean `reuseDecoded` values (`INVALID_OPTIONS`). `optimize()` rejects `reuseDecoded` (`INVALID_OPTIONS`).
- **Resource caps**: `maxInputBytes`, `maxInputPixels`, `maxVariants`, `maxEvaluations`, `maxDimension(format)`, and `maxOutputBytes` apply identically.
- **Output-size reference**: `originalSize`, `bytesSaved`, `compressionPercentage`, and `compressionRatio` continue to reference the encoded input `Buffer` length (`input.length`), not the raw RGBA buffer byte length.
- **Strict mode**: `onThresholdFailure: 'throw'` behavior is unchanged.
- **Memory trade-off**: Keeping one full-resolution RGBA buffer (`width * height * 4` bytes) in memory across sequential widths avoids repeated full-frame decompression at the cost of retaining that buffer until `variants()` completes.

## Observed Benchmark and Test Results

Measured on Node 24.11 (Linux x64) with Sharp 0.35.6 using 3 warm iterations after 1 warmup on synthetic 1200x800 inputs across sequential `[800, 480, 240]` widths:

- **JPEG (1200x800, widths `800`, `480`, `240`)**:
  - Median latency: `1098.14ms` (baseline) vs `1106.57ms` (`reuseDecoded: true`, ~0.77% slower).
  - Mean RSS delta: `4.21MB` (baseline) vs `13.92MB` (`reuseDecoded: true`); endpoint-max RSS (`max(rssBefore, rssAfter)`): `343.72MB` vs `328.58MB`.
  - Output parity: widths `800` and `480` were byte-equal; width `240` was not exact parity (`+986` bytes). Pipeline SSIM self-scores use distinct resized references and are reported individually without a diff.
- **PNG (1200x800, widths `800`, `480`, `240`)**:
  - Median latency: `1238.14ms` (baseline) vs `1177.12ms` (`reuseDecoded: true`, ~4.93% faster).
  - Output parity: all widths (`800`, `480`, `240`) were byte-equal.
  - Endpoint-max RSS (`max(rssBefore, rssAfter)`): `380.46MB` for both baseline and `reuseDecoded: true`.
- **Caveats**: RSS is sampled only at run endpoints (`before`/`after`), so `rssEndpointMaxBytes` and `maxRssEndpointMaxBytes` cannot capture transient mid-run memory peaks; same-process RSS measurements are not a guaranteed memory cap, and these results are from a small synthetic sample.
- **Tests**: 27 + 6 tests passed, preserving `reuseDecoded` as opt-in with no default change.

## Reproducing Measurements

Measure on target hardware with:

```sh
npx tsc -p tsconfig.test.json && node build-test/test/shared-decode-benchmark.js
```

Set `BENCH_ITERS=5` (or another positive safe integer) to adjust measured warm iterations; unset defaults to `3`, and invalid values (`0`, negative, fractional, non-numeric, or non-finite) fail explicitly before the benchmark runs. The benchmark compares baseline vs `reuseDecoded: true` on synthetic 1200x800 JPEG and PNG inputs across sequential `[800, 480, 240]` widths and reports wall-clock timing, RSS deltas and endpoint-max samples (`maxRssEndpointMaxBytes`, which does not capture transient mid-run peaks), output byte equality, sizes, and per-pipeline SSIM self-scores (`baselineSsim`, `sharedSsim`, each against its own resized reference; no `ssimDiff`).

### Regression Checks

```sh
npx tsc -p tsconfig.test.json
# Unset BENCH_ITERS defaults to 3; output includes maxRssEndpointMaxBytes and omits ssimDiff
node build-test/test/shared-decode-benchmark.js
# Invalid BENCH_ITERS values fail explicitly before running the benchmark (expect non-zero exit)
for v in "" "0" "-1" "1.5" "abc" "Infinity" "9007199254740992"; do
  BENCH_ITERS="$v" node build-test/test/shared-decode-benchmark.js && exit 1 || true
done
# Direct runBenchmark() guard rejects invalid iteration/warmup counts
node --input-type=module -e "import { runBenchmark } from './build-test/test/shared-decode-benchmark.js'; for (const args of [[1.5], [0], [1, -1], [1, 1.5]]) { await runBenchmark(...args).then(() => process.exit(1), () => {}); }"
```
