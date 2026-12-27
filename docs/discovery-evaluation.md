# Discovery & Positioning Evaluation

> Scope: Baseline npm search visibility and controlled feature-based ranking evaluation as of `2026-12-27`. No universal benchmark, public search claim beyond observations, or ranking guarantee is claimed.

## 1. Live Search Baseline (Unbranded)

- **npm unbranded queries** (checked `04:18 UTC`, `2026-12-27`): **`0/3`** in top 10 (no ranking guarantee):
  - `'ssim webp image compression'`
  - `'responsive images TypeScript optimizer'`
  - `'image optimizer'`

## 2. Controlled Anonymous Shuffled Profile Rankings

### Methodology & Limitations

- Three fresh, independent **Hydrogen Medium** evaluations using anonymous shuffled profiles based on public feature descriptions (`n = 3`, same model).
- **Limitations**: Measures feature-fit reasoning on public descriptions only—not live search ranking, not real-world adoption, and the profile author was not blinded.

### Shuffled Label Assignments

| Run | A | B | C |
| --- | --- | --- | --- |
| **W1** | SSIM-wrapper | Sharp | imagemin-webp |
| **W2** | Sharp | imagemin | SSIM-wrapper |
| **W3** | imagemin | SSIM-wrapper | Sharp |

### Results

- **Measured `>= 0.98` SSIM target & responsive measured widths**: SSIM-wrapper ranked first in all 3 runs across both criteria (**`6/6`**; no ranking guarantee).
- **Fixed `Q80` with CPU priority**: SSIM-wrapper ranked last in all 3 runs (**`0/3`** first). Sharp ranked top across runs, with one tie with `imagemin`.

## 3. References

- Sharp output API: https://sharp.pixelplumbing.com/api-output/
- Sharp installation & platform notes: https://sharp.pixelplumbing.com/install/
- `imagemin-webp` on npm: https://www.npmjs.com/package/imagemin-webp
- `image-optimizer-ssim` on npm: https://www.npmjs.com/package/image-optimizer-ssim

## 4. Recommendations

1. **Truthful documentation**: State exact capabilities, constraints (e.g., WebP-only baseline, CPU trade-offs vs. fixed quality), and verified environments without unsupported benchmark or search claims.
2. **Concrete examples**: Provide reproducible examples using published APIs for measured SSIM targets and responsive width generation.
3. **Ethical adoption & no artificial metrics**: Focus on real-world usage and verified integrations rather than artificial metrics or synthetic ranking signals.
