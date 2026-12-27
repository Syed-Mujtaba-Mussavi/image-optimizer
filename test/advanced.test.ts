import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { ssim } from 'ssim.js';
import {
  optimize,
  variants,
  OptimizerError,
  OptimizerErrorCode,
  OptimizeOptions,
  OptimizedImage,
} from '../src';
import { grain, photo } from './fixtures';

function rejects(promise: Promise<unknown>, code: OptimizerErrorCode) {
  return assert.rejects(promise, (error) => error instanceof OptimizerError && error.code === code);
}

async function rgba(input: Buffer) {
  const { data, info: { width, height } } = await sharp(input).toColourspace('srgb')
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width, height, data: new Uint8ClampedArray(data) };
}

test('encodes avif, jpeg, and png with valid signatures, Sharp metadata, and decoded dimensions', async () => {
  const input = await photo(160, 120);

  const avif = await optimize(input, { format: 'avif', width: 120, minSsim: 0.9 });
  assert.equal(avif.format, 'avif');
  assert.equal(avif.buffer.subarray(4, 8).toString('ascii'), 'ftyp');
  assert.equal(avif.buffer.subarray(8, 12).toString('ascii'), 'avif');
  const avifMeta = await sharp(avif.buffer).metadata();
  assert.ok(['avif', 'heif'].includes(avifMeta.format ?? ''));
  assert.deepEqual([avifMeta.width, avifMeta.height], [120, 90]);
  assert.deepEqual([avif.width, avif.height], [120, 90]);

  const jpeg = await optimize(input, { format: 'jpeg', width: 100, minSsim: 0.9 });
  assert.equal(jpeg.format, 'jpeg');
  assert.deepEqual([...jpeg.buffer.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  const jpegMeta = await sharp(jpeg.buffer).metadata();
  assert.equal(jpegMeta.format, 'jpeg');
  assert.deepEqual([jpegMeta.width, jpegMeta.height], [100, 75]);
  assert.deepEqual([jpeg.width, jpeg.height], [100, 75]);

  const png = await optimize(input, { format: 'png', width: 80 });
  assert.equal(png.format, 'png');
  assert.equal(png.lossless, true);
  assert.equal(png.quality, 100);
  assert.equal(png.actualSsim, 1);
  assert.deepEqual([...png.buffer.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pngMeta = await sharp(png.buffer).metadata();
  assert.equal(pngMeta.format, 'png');
  assert.deepEqual([pngMeta.width, pngMeta.height], [80, 60]);
  assert.deepEqual([png.width, png.height], [80, 60]);

  const avifVariants = await variants(input, [80, 40], { format: 'avif', minSsim: 0.9 });
  assert.deepEqual(avifVariants.map((v) => [v.format, v.requestedWidth, v.width]), [
    ['avif', 80, 80],
    ['avif', 40, 40],
  ]);
});

test('alpha preservation for avif/png and non-opaque rejection vs opaque acceptance for jpeg', async () => {
  const translucent = await grain(8, true, 64, 48);
  const before = await rgba(translucent);

  const png = await optimize(translucent, { format: 'png' });
  assert.equal((await sharp(png.buffer).metadata()).hasAlpha, true);
  assert.deepEqual(await rgba(png.buffer), before);

  const avifLossless = await optimize(translucent, { format: 'avif', lossless: true });
  assert.equal((await sharp(avifLossless.buffer).metadata()).hasAlpha, true);
  assert.ok(avifLossless.lossless);

  const avifLossy = await optimize(translucent, { format: 'avif', minSsim: 0.8 });
  assert.equal((await sharp(avifLossy.buffer).metadata()).hasAlpha, true);

  await rejects(optimize(translucent, { format: 'jpeg' }), 'UNSUPPORTED_FORMAT');

  // 4-channel PNG whose alpha is 255 everywhere is opaque and valid for JPEG.
  const opaqueRgba = await grain(8, false, 64, 48);
  const jpeg = await optimize(opaqueRgba, { format: 'jpeg', minSsim: 0.9 });
  assert.equal(jpeg.format, 'jpeg');
  assert.equal((await sharp(jpeg.buffer).metadata()).format, 'jpeg');
});

test('enforces PNG lossless-only and JPEG lossy-only option constraints', async () => {
  const input = await grain();

  const pngDefault = await optimize(input, { format: 'png' });
  const pngExplicit = await optimize(input, { format: 'png', lossless: true });
  assert.equal(pngDefault.lossless, true);
  assert.equal(pngExplicit.lossless, true);

  for (const opts of [
    { format: 'png', lossless: false },
    { format: 'png', minQuality: 70 },
    { format: 'png', maxQuality: 90 },
    { format: 'png', step: 5 },
    { format: 'png', onThresholdFailure: 'lossless' },
  ] as const) {
    await rejects(optimize(input, opts as OptimizeOptions<'png'>), 'INVALID_OPTIONS');
  }

  await rejects(optimize(input, { format: 'jpeg', lossless: true }), 'INVALID_OPTIONS');
  await rejects(optimize(input, { format: 'jpeg', onThresholdFailure: 'lossless' }), 'INVALID_OPTIONS');
});

test('maxOutputBytes sets sizeTargetMet independently of SSIM thresholdMet and throws in strict mode', async () => {
  const input = await photo(160, 120);
  const unconstrained = await optimize(input, { format: 'jpeg', minSsim: 0.9, minQuality: 70, maxQuality: 90, step: 10 });
  assert.equal(unconstrained.sizeTargetMet, true);
  assert.equal(unconstrained.thresholdMet, true);

  // Pick a byte limit between the smallest qualifying candidate and an impossible 1-byte budget.
  const tightBudget = Math.max(1, unconstrained.optimizedSize - 1);
  const bestEffort = await optimize(input, {
    format: 'jpeg',
    minSsim: 0.9,
    minQuality: 70,
    maxQuality: 90,
    step: 10,
    maxOutputBytes: tightBudget,
  });
  assert.equal(bestEffort.thresholdMet, true);
  assert.equal(bestEffort.sizeTargetMet, false);
  assert.equal(bestEffort.optimizedSize, unconstrained.optimizedSize);

  await rejects(
    optimize(input, {
      format: 'jpeg',
      minSsim: 0.9,
      minQuality: 70,
      maxQuality: 90,
      step: 10,
      maxOutputBytes: tightBudget,
      onThresholdFailure: 'throw',
    }),
    'THRESHOLD_NOT_MET',
  );

  // Lossless/PNG strict byte miss must also throw THRESHOLD_NOT_MET.
  await rejects(
    optimize(input, { format: 'png', maxOutputBytes: 1, onThresholdFailure: 'throw' }),
    'THRESHOLD_NOT_MET',
  );
  await rejects(
    optimize(input, { format: 'avif', lossless: true, maxOutputBytes: 1, onThresholdFailure: 'throw' }),
    'THRESHOLD_NOT_MET',
  );

  // SSIM miss with satisfied byte budget keeps thresholdMet=false and sizeTargetMet=true.
  const grainInput = await grain();
  const ssimMiss = await optimize(grainInput, { minSsim: 0.9999, maxOutputBytes: 1024 * 1024 });
  assert.equal(ssimMiss.thresholdMet, false);
  assert.equal(ssimMiss.sizeTargetMet, true);
  await rejects(
    optimize(grainInput, { minSsim: 0.9999, maxOutputBytes: 1024 * 1024, onThresholdFailure: 'throw' }),
    'THRESHOLD_NOT_MET',
  );
});

test('independent Sharp quality grid checks for jpeg and avif', async () => {
  const input = await grain(16, false, 80, 60);
  const ref = await rgba(input);

  const jpegCandidates: Array<{ quality: number; buffer: Buffer; score: number }> = [];
  for (const quality of [90, 80, 70]) {
    const buffer = await sharp(input).removeAlpha().jpeg({ quality }).toBuffer();
    const score = Math.min(1, ssim(ref, await rgba(buffer), { downsample: false }).mssim);
    jpegCandidates.push({ quality, buffer, score });
  }
  const jpegScores = jpegCandidates.map((c) => c.score).sort((a, b) => a - b);
  const rawThreshold = jpegScores[0] < jpegScores[1]
    ? (jpegScores[0] + jpegScores[1]) / 2
    : jpegScores[0] < jpegScores[2]
      ? (jpegScores[0] + jpegScores[2]) / 2
      : Math.max(0, jpegScores[2] - 1e-6);
  const jpegThreshold = Math.max(0, Math.min(1, rawThreshold));
  const jpegExpected = jpegCandidates.filter((c) => c.score >= jpegThreshold);
  jpegExpected.sort((a, b) => a.buffer.length - b.buffer.length || b.quality - a.quality);
  assert.ok(jpegExpected.length > 0);
  const jpegActual = await optimize(input, { format: 'jpeg', minQuality: 70, maxQuality: 90, step: 10, minSsim: jpegThreshold });
  assert.equal(jpegActual.thresholdMet, true);
  assert.equal(jpegActual.quality, jpegExpected[0].quality);
  assert.deepEqual(jpegActual.buffer, jpegExpected[0].buffer);

  const avifExpected: Array<{ quality: number; buffer: Buffer }> = [];
  for (const quality of [90, 70]) {
    const buffer = await sharp(input).avif({ quality }).toBuffer();
    if (ssim(ref, await rgba(buffer), { downsample: false }).mssim >= 0.85) {
      avifExpected.push({ quality, buffer });
    }
  }
  avifExpected.sort((a, b) => a.buffer.length - b.buffer.length || b.quality - a.quality);
  assert.ok(avifExpected.length > 0);
  const avifActual = await optimize(input, { format: 'avif', minQuality: 70, maxQuality: 90, step: 20, minSsim: 0.85 });
  assert.equal(avifActual.thresholdMet, true);
  assert.equal(avifActual.quality, avifExpected[0].quality);
  assert.deepEqual(avifActual.buffer, avifExpected[0].buffer);
});

test('independent Sharp fallback check when no JPEG candidate meets minSsim', async () => {
  const input = await grain(16, false, 80, 60);
  const ref = await rgba(input);
  const q90Buffer = await sharp(input).removeAlpha().jpeg({ quality: 90 }).toBuffer();
  for (const quality of [90, 80, 70]) {
    const buffer = quality === 90 ? q90Buffer : await sharp(input).removeAlpha().jpeg({ quality }).toBuffer();
    assert.ok(ssim(ref, await rgba(buffer), { downsample: false }).mssim < 0.9);
  }

  const fallback = await optimize(input, { format: 'jpeg', minQuality: 70, maxQuality: 90, step: 10, minSsim: 0.9 });
  assert.equal(fallback.thresholdMet, false);
  assert.equal(fallback.quality, 90);
  assert.deepEqual(fallback.buffer, q90Buffer);
  await rejects(
    optimize(input, { format: 'jpeg', minQuality: 70, maxQuality: 90, step: 10, minSsim: 0.9, onThresholdFailure: 'throw' }),
    'THRESHOLD_NOT_MET',
  );
});

test('rejects invalid format and maxOutputBytes options before decoding', async () => {
  const bad = Buffer.from('not an image');
  for (const value of ['gif', 'tiff', 'bmp', '', null, 42]) {
    await rejects(optimize(bad, { format: value } as unknown as OptimizeOptions), 'INVALID_OPTIONS');
  }
  for (const value of [0, -1, 1.5, NaN, Infinity, -Infinity, 2 ** 53, '100', null]) {
    await rejects(optimize(bad, { maxOutputBytes: value } as unknown as OptimizeOptions), 'INVALID_OPTIONS');
  }
});

test('enforces resource bounds across new formats', async () => {
  const input = await grain();
  assert.equal((await optimize(input, { format: 'png', maxEvaluations: 1 })).evaluations, 1);
  await rejects(variants(input, [32, 64], { format: 'png', maxEvaluations: 1 }), 'LIMIT_EXCEEDED');
  assert.equal((await variants(input, [32, 64], { format: 'png', maxEvaluations: 2 })).length, 2);

  await rejects(optimize(input, { format: 'jpeg', maxEvaluations: 4 }), 'LIMIT_EXCEEDED');
  assert.equal((await optimize(input, { format: 'jpeg', maxEvaluations: 5 })).evaluations, 5);
  await rejects(optimize(input, { format: 'avif', maxInputBytes: input.length - 1 }), 'LIMIT_EXCEEDED');
  await rejects(optimize(input, { format: 'png', maxInputPixels: 96 * 64 - 1 }), 'LIMIT_EXCEEDED');
});

test('TypeScript default format literal webp and actual runtime statistics', async () => {
  const pngInput = await grain();
  const jpgInput = await photo(120, 80);

  const defaultRes = await optimize(pngInput);
  const defaultLiteral: 'webp' = defaultRes.format;
  assert.equal(defaultLiteral, 'webp');

  const noFormatOptsRes = await optimize(pngInput, { width: 64 });
  const noFormatLiteral: 'webp' = noFormatOptsRes.format;
  assert.equal(noFormatLiteral, 'webp');

  const compatOpts: OptimizeOptions = { minQuality: 80 };
  const compatRes: OptimizedImage = await optimize(pngInput, compatOpts);
  assert.equal(compatRes.format, 'webp');

  const avifRes = await optimize(pngInput, { format: 'avif', minSsim: 0.8 });
  const avifLiteral: 'avif' = avifRes.format;
  assert.equal(avifLiteral, 'avif');

  const jpegRes = await optimize(jpgInput, { format: 'jpeg', minSsim: 0.9 });
  const jpegLiteral: 'jpeg' = jpegRes.format;
  assert.equal(jpegLiteral, 'jpeg');

  const pngRes = await optimize(pngInput, { format: 'png' });
  const pngLiteral: 'png' = pngRes.format;
  assert.equal(pngLiteral, 'png');

  const webpVar = await variants(pngInput, [48]);
  const varLiteral: 'webp' = webpVar[0].format;
  assert.equal(varLiteral, 'webp');

  // Actual durationMs, evaluations, inputFormat, and compressionRatio.
  assert.equal(defaultRes.inputFormat, 'png');
  assert.equal(jpegRes.inputFormat, 'jpeg');
  assert.equal(defaultRes.evaluations, 5);
  assert.equal(pngRes.evaluations, 1);

  const fallbackRes = await optimize(pngInput, { onThresholdFailure: 'lossless' });
  assert.equal(fallbackRes.evaluations, 6);

  for (const res of [defaultRes, jpegRes, pngRes, fallbackRes, webpVar[0]]) {
    assert.ok(Number.isFinite(res.durationMs) && res.durationMs >= 0);
    assert.ok(Number.isFinite(res.compressionRatio) && res.compressionRatio > 0);
    assert.equal(res.compressionRatio, res.optimizedSize / res.originalSize);
    assert.ok(Math.abs((1 - res.compressionRatio) * 100 - res.compressionPercentage) < 1e-12);
  }
});
