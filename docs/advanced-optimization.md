# Advanced Optimization & Multi-Format Contract

> **Release Notice (`0.5.0`):** The multi-format (`avif`, `jpeg`, `png`), quality-grid, byte-budget, `reuseDecoded`, and CLI options documented here apply to `image-optimizer-ssim@0.5.0`. Prior release `0.4.0` supports WebP-only CLI/public behavior; do not rely on these options against `0.4.0`. Before `0.5.0` is published on npm, test from a local pack; install `image-optimizer-ssim@0.5.0` once registry availability is verified.

## Core API Contract (`src/index.ts`)

### Formats & Options (`OptimizeOptions<F>`)

`OutputFormat` is `'webp' | 'avif' | 'jpeg' | 'png'` (default `'webp'`).

| Option | Type / Range | Default | Notes |
| --- | --- | --- | --- |
| `format` | `'webp' \| 'avif' \| 'jpeg' \| 'png'` | `'webp'` | Controls codec and max width cap |
| `width` | Integer `1..maxDim` | source width | `maxDim`: `16383` (`webp`), `65535` (`avif`/`jpeg`), `MAX_SAFE_INTEGER` (`png`); never enlarges |
| `minSsim` | Finite number `0..1` | `0.98` | Target luminance SSIM at measurement dimensions |
| `maxSsimDimension` | Integer `1..1024` | `512` | Longest edge used for SSIM measurement only |
| `maxQuality` | Integer `1..100` | `90` | Inclusive upper quality bound (`>= minQuality`) |
| `minQuality` | Integer `1..100` | `70` | Inclusive lower quality bound (`<= maxQuality`) |
| `step` | Positive safe integer | `5` | Quality grid step |
| `lossless` | `boolean` | `format === 'png'` | Direct lossless encode; disallowed for `jpeg`, required for `png` |
| `onThresholdFailure` | `'best-effort' \| 'lossless' \| 'throw'` | `'best-effort'` | `'lossless'` disallowed when `format === 'jpeg'` or `lossless === true` |
| `maxOutputBytes` | Positive safe integer | unset | Tracked via `sizeTargetMet`; throws `THRESHOLD_NOT_MET` when `onThresholdFailure: 'throw'` |
| `maxInputBytes` | Positive safe integer | `16 MiB` | Enforced before decode (`LIMIT_EXCEEDED`) |
| `maxInputPixels` | Positive safe integer | `4,194,304` | Enforced on decoded pixel count |
| `maxVariants` | Positive safe integer | `8` | Cap for `variants()` |
| `maxEvaluations` | Positive safe integer | `50` | Worst-case encode/measurement cap across call |

### Result (`OptimizedImage<F>`)

Includes `buffer`, `format`, `width`, `height`, `quality` (`100` when lossless), `lossless`, `ssim`, `actualSsim`, `measurementWidth`, `measurementHeight`, `targetSsim`, `thresholdMet`, `sizeTargetMet` (`true` when `maxOutputBytes` is unset or `optimizedSize <= maxOutputBytes`), `originalSize`, `optimizedSize`, `bytesSaved`, `compressionPercentage`, `compressionRatio`, `inputFormat`, `durationMs`, `evaluations`.

`variants(input, widths, options)` runs `optimize` sequentially per width and prepends `requestedWidth` to each result. `VariantOptions` also accepts experimental `reuseDecoded?: boolean` (default `false`) to decode the source once and resize from raw RGBA across widths.

`OptimizerError` codes: `INVALID_INPUT`, `INVALID_OPTIONS`, `UNSUPPORTED_FORMAT`, `LIMIT_EXCEEDED`, `THRESHOLD_NOT_MET`, `PROCESSING_FAILED`.

## CLI Contract (`src/cli.ts`)

### Flags

- `--output <path>`: Required; must not exist (`lstat` + exclusive `wx` temp file + `link`). Suffix must match `--format` (`.webp`, `.avif`, `.jpg`/`.jpeg`, `.png`).
- `--format <webp|avif|jpeg|png>`: Optional; defaults to `webp`.
- `--width <1..maxDim>`: Optional; validated against format width cap (`16383` for `webp`, `65535` for `avif`/`jpeg`).
- `--min-ssim <0..1>`, `--on-threshold-failure <best-effort|lossless|throw>`.
- `--max-output-bytes <bytes>`: Optional positive safe integer. Defaults to best-effort (writes output with `sizeTargetMet: false` if missed, no hard budget guarantee); with `--on-threshold-failure throw`, exits `1` with `THRESHOLD_NOT_MET` and writes **no output file**.
- `--min-quality <1..100>`, `--max-quality <1..100>`, `--step <int>`: Quality search controls (rejected if `lossless` or `png`).
- `--lossless`: Direct lossless encode (rejected for `jpeg`).
- `--json`: Emit JSON output (default for optimization results).
- `--version`, `--help`: Print version or usage (JSON with `schemaVersion: 1` when `--json` is passed).

### Exit Codes & JSON Envelope

- `0`: Success (`{ schemaVersion: 1, ok: true, output, ...metadata }`, omitting `buffer`).
- `1`: Runtime/input/limit/processing failure (`{ schemaVersion: 1, ok: false, error: { code, message } }`).
- `2`: `INVALID_OPTIONS` (parse errors, duplicate flags, format/extension mismatch, invalid option values or combinations).

### Operational Bounds & Caveats

- CLI reads regular files only (`O_RDONLY | O_NONBLOCK`, 16 MiB cap) and publishes outputs via a same-directory temp dir and hard-link (`link`), which requires filesystem hard-link support on the destination directory.
- Image decoding and encoding rely on `sharp`/libvips native libraries; bounded limits reduce resource exhaustion risk but do not constitute a universal safety guarantee against all malformed or adversarial media.
