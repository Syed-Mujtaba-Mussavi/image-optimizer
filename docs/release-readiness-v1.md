# v1.0 Release Readiness

> Status: **Partial / Pending** — Not yet ready for `v1.0.0`. Date: `2026-12-27`. This document records only verified baseline facts, open unmerged candidates, observed runtime checks, and remaining release gates without unverified claims.

## 1. Public Baseline (`v0.4.0`)

- **Package**: [`image-optimizer-ssim`](https://www.npmjs.com/package/image-optimizer-ssim) (`v0.4.0` on npm)
- **Registry tarball SHA1**: `5831962a4f674c8188e249058364c388e92feeda`
- **Format scope**: WebP only
- **Runtime & engine requirements**: `Node >= 20.9`, `Sharp >= 0.35.6`
- **Security audit**: `0` vulnerabilities (`npm audit`) **only at tested install** (not a security guarantee)
- **Surface status**: Published API, variants, and CLI (`schemaVersion: 1`) are on the `v0.4.0` npm baseline; `v0.5.0` is a local release candidate pending publication (not yet on npm; fresh local pack external checks passed, while full release CI and post-publish npm checks remain pending)

## 2. Merged PRs & `v0.5.0` Candidate State

All source PRs `#8`–`#15` are merged to `main` (base `3aa0cb7`, `85/85` graph, `main` CI `12/12` passed). These changes are not included in published `v0.4.0`:

| PR | Head | Base / Stacking | Scope / CI Status |
| --- | --- | --- | --- |
| [`mohammadhojjat-dev/image-optimizer#8`](https://github.com/mohammadhojjat-dev/image-optimizer/pull/8) | `1c5917a` | Merged to `main` | `14/14` advanced multi-format |
| [`mohammadhojjat-dev/image-optimizer#9`](https://github.com/mohammadhojjat-dev/image-optimizer/pull/9) | `151f8b0` | Merged to `main` | `15/15` passed after one retry (historical macOS first attempt cancelled with zero steps; run 52063728795, job 160987576912 succeeded) |
| [`mohammadhojjat-dev/image-optimizer#10`](https://github.com/mohammadhojjat-dev/image-optimizer/pull/10) | `0c1ec3e` | Merged to `main` | Experimental browser PoC (source-only; baseline JPEG only; no EXIF, ICC, progressive, or CMYK) |
| [`mohammadhojjat-dev/image-optimizer#11`](https://github.com/mohammadhojjat-dev/image-optimizer/pull/11) | `4aaefc8` | Merged to `main` | Source-only local HTTP service, Docker, and client examples |
| [`mohammadhojjat-dev/image-optimizer#12`](https://github.com/mohammadhojjat-dev/image-optimizer/pull/12) | `0dd5f13` | Merged to `main` | Opt-in `reuseDecoded` perf |
| [`mohammadhojjat-dev/image-optimizer#13`](https://github.com/mohammadhojjat-dev/image-optimizer/pull/13) | `7886bcc` | Merged to `main` | Merged final reviewed head |
| [`mohammadhojjat-dev/image-optimizer#14`](https://github.com/mohammadhojjat-dev/image-optimizer/pull/14) | `c72e192` | Merged to `main` | Merged final reviewed head |
| [`mohammadhojjat-dev/image-optimizer#15`](https://github.com/mohammadhojjat-dev/image-optimizer/pull/15) | `57cb938` | Merged to `main` | Merged final reviewed head |
| [`mohammadhojjat-dev/image-optimizer-site#3`](https://github.com/mohammadhojjat-dev/image-optimizer-site/pull/3) | `f148dc4` | External site PR | `3/3` green automated preview only |

> **Merge & Candidate Status**: `#8`–`#15` are merged (`3aa0cb7`, `85/85` graph, `main` CI `12/12` passed). Fresh local pack external checks passed on the `v0.5.0` candidate; full release CI and post-publish npm checks remain pending.

## 3. Observed Environment Verification (`v0.4.0`)

- **Native-free Sharp WASM (`Node 24.11`)**: API, variants, and CLI checks passed (`SSIM 0.9999474223892029`, `emscripten 7.0.1`, no native OS modules).
- **Alpine Linux (`musl`)**: Local Docker (`UID 1000`, `Node 22.24.0` x64, native `musl` `Sharp 0.35.6`) passed (API `SSIM 1`, variants `32/64`).
- **Bun `1.5.0` & Deno `2.9.10`**: Tested published API strict `width: 64` and variants `[32, 64]`, CLI `schemaVersion: 1`, `thresholdMet: true`, same `SSIM 0.9999474223892029`. Deno ran with no network permission and FFI allowed for scoped temp modules. Note: Node compatibility strings (`process.version`) reported by Bun/Deno are not actual Node versions.
- **Experimental Browser (`#10`, unmerged)**: Baseline JPEG only; no EXIF, ICC, progressive, or CMYK support.
- **Scope boundary**: No universal platform or browser-native support promise is made.

### Reproducing Published API Checks

```js
const assert=require('node:assert/strict'),sharp=require('sharp'),opt=require('image-optimizer-ssim');
(async()=>{const input=await sharp({create:{width:128,height:128,channels:3,background:{r:180,g:70,b:20}}}).png().toBuffer();const out=await opt.optimize(input,{width:64,minSsim:.98,onThresholdFailure:'throw'});assert(out.width===64&&out.thresholdMet&&out.actualSsim>=.98);const variants=await opt.variants(input,[32,64]);assert(variants.length===2);console.log(JSON.stringify({nodeCompat:process.version,bun:process.versions.bun,deno:process.versions.deno,sharp:sharp.versions.sharp,ssim:out.actualSsim,widths:variants.map(x=>x.width)}))})().catch(e=>{console.error(e);process.exitCode=1})
```

## 4. Remaining `v1.0` Release Checklist (Partial / Pending)

1. **Freeze API + CLI schema**: Lock semver, public API, and CLI schema before `v1.0.0`.
2. **Security/audit & representative benchmark**: Enforce resource caps, verify dependency/audit posture beyond a single tested install, and run representative quality, speed, and memory benchmarks.
3. **Verify real platform matrix**: Run automated CI across target operating systems, CPU architectures, and runtimes.
4. **`v0.5.0` candidate verification**: Run full local, pack, and CI checks on the `v0.5.0` candidate before any release promotion (`#8`–`#15` already merged on `main`).
5. **Documentation truth**: Keep docs strictly aligned with verified behavior—no unsupported claims.
6. **User approval + post-publish tests**: Obtain explicit user release approval followed by post-publish npm registry smoke tests.
