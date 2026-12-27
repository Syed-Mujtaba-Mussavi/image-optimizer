import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { optimize, variants, OptimizerError } from '../src/index.js';

async function makePhotoJpeg(width = 600, height = 400): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const n = (Math.sin(x * 0.05) + Math.cos(y * 0.07)) * 40 + ((x * 7919 + y * 104729) % 37);
      raw[i] = (x / width) * 200 + n;
      raw[i + 1] = (y / height) * 200 + n / 2;
      raw[i + 2] = 120 + n;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
}

async function makePng(width = 160, height = 120, transparent = false): Promise<Buffer> {
  const pixels = Buffer.alloc(width * height * 4);
  let seed = 42;
  for (let i = 0; i < pixels.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    pixels[i] = 60 + ((seed >>> 24) % 160);
    pixels[i + 1] = 80 + ((seed >>> 16) % 120);
    pixels[i + 2] = 100 + ((seed >>> 8) % 100);
    pixels[i + 3] = transparent && (i % 8 === 0) ? 0 : 255;
  }
  return sharp(pixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

async function assertRejectsCode(fn: () => Promise<unknown>, code: OptimizerError['code']) {
  await assert.rejects(fn, (err: unknown) => err instanceof OptimizerError && err.code === code);
}

describe('shared-decode experiment', () => {
  it('preserves exact default byte parity when reuseDecoded is omitted, undefined, or false', async () => {
    const jpeg = await makePhotoJpeg();
    const png = await makePng();
    const widths = [480, 240, 120];

    const jpegDefault = await variants(jpeg, widths);
    const jpegFalse = await variants(jpeg, widths, { reuseDecoded: false });
    const jpegUndefined = await variants(jpeg, widths, { reuseDecoded: undefined });
    assert.deepEqual(jpegFalse, jpegDefault);
    assert.deepEqual(jpegUndefined, jpegDefault);

    const pngDefault = await variants(png, widths, { format: 'webp', minQuality: 80, maxQuality: 90, step: 10 });
    const pngFalse = await variants(png, widths, { format: 'webp', minQuality: 80, maxQuality: 90, step: 10, reuseDecoded: false });
    assert.deepEqual(pngFalse, pngDefault);
  });

  it('rejects reuseDecoded on optimize and rejects non-boolean or unknown options in validate', async () => {
    const jpeg = await makePhotoJpeg(160, 120);

    await assertRejectsCode(() => optimize(jpeg, { reuseDecoded: true } as never), 'INVALID_OPTIONS');
    await assertRejectsCode(() => optimize(jpeg, { reuseDecoded: false } as never), 'INVALID_OPTIONS');
    await assertRejectsCode(() => optimize(jpeg, { reuseDecoded: undefined } as never), 'INVALID_OPTIONS');

    await assertRejectsCode(() => variants(jpeg, [80], { reuseDecoded: 'yes' as never }), 'INVALID_OPTIONS');
    await assertRejectsCode(() => variants(jpeg, [80], { reuseDecoded: 1 as never }), 'INVALID_OPTIONS');
    await assertRejectsCode(() => variants(jpeg, [80], { reuseDecoded: null as never }), 'INVALID_OPTIONS');
    await assertRejectsCode(() => variants(jpeg, [80], { reuseDecoded: true, unknownFlag: true } as never), 'INVALID_OPTIONS');
    await assertRejectsCode(() => variants(jpeg, [80], { reuseDecoded: true, width: 80 } as never), 'INVALID_OPTIONS');
  });

  it('supports opt-in reuseDecoded with same output-size reference policy and without enlargement', async () => {
    const jpeg = await makePhotoJpeg(480, 320);
    const widths = [640, 320, 160];
    const results = await variants(jpeg, widths, { format: 'webp', reuseDecoded: true });

    assert.equal(results.length, 3);
    assert.deepEqual(results.map((r) => r.requestedWidth), widths);
    assert.deepEqual(results.map((r) => r.width), [480, 320, 160]);

    for (const item of results) {
      assert.equal(item.originalSize, jpeg.length);
      assert.equal(item.bytesSaved, jpeg.length - item.optimizedSize);
      assert.equal(item.compressionRatio, item.optimizedSize / jpeg.length);
      assert.equal(item.compressionPercentage, 100 * (jpeg.length - item.optimizedSize) / jpeg.length);
      assert.equal(item.inputFormat, 'jpeg');
      assert.ok(item.evaluations >= 1);
      assert.ok(item.durationMs >= 0);
      assert.ok(item.actualSsim >= 0 && item.actualSsim <= 1);
    }
  });

  it('handles EXIF orientation consistently with reuseDecoded', async () => {
    const raw = Buffer.alloc(160 * 100 * 3, 180);
    const oriented = await sharp(raw, { raw: { width: 160, height: 100, channels: 3 } })
      .jpeg({ quality: 90 })
      .withMetadata({ orientation: 6 })
      .toBuffer();

    const baseline = await variants(oriented, [60], { format: 'webp' });
    const shared = await variants(oriented, [60], { format: 'webp', reuseDecoded: true });
    assert.equal(shared[0].width, baseline[0].width);
    assert.equal(shared[0].height, baseline[0].height);
    assert.equal(shared[0].width, 60);
    assert.ok(shared[0].height > shared[0].width);
  });

  it('handles alpha preservation for WebP and rejects non-opaque alpha for JPEG under reuseDecoded', async () => {
    const transparentPng = await makePng(96, 64, true);
    const opaquePng = await makePng(96, 64, false);

    const webpOut = await variants(transparentPng, [64, 32], { format: 'webp', lossless: true, reuseDecoded: true });
    assert.equal(webpOut.length, 2);
    const decoded = await sharp(webpOut[0].buffer).ensureAlpha().raw().toBuffer();
    let hasTransparency = false;
    for (let i = 3; i < decoded.length; i += 4) {
      if (decoded[i] < 255) {
        hasTransparency = true;
        break;
      }
    }
    assert.equal(hasTransparency, true);

    await assertRejectsCode(
      () => variants(transparentPng, [64, 32], { format: 'jpeg', reuseDecoded: true }),
      'UNSUPPORTED_FORMAT',
    );

    const jpegOut = await variants(opaquePng, [64, 32], { format: 'jpeg', reuseDecoded: true });
    assert.equal(jpegOut.length, 2);
  });

  it('enforces malformed input checks, resource caps, and strict threshold failure under reuseDecoded', async () => {
    const jpeg = await makePhotoJpeg(200, 150);

    await assertRejectsCode(() => variants(Buffer.alloc(0), [100], { reuseDecoded: true }), 'INVALID_INPUT');
    await assertRejectsCode(() => variants(Buffer.from('not an image'), [100], { reuseDecoded: true }), 'INVALID_INPUT');
    await assertRejectsCode(() => variants(jpeg.subarray(0, 24), [100], { reuseDecoded: true }), 'INVALID_INPUT');

    await assertRejectsCode(
      () => variants(jpeg, [100], { maxInputBytes: jpeg.length - 1, reuseDecoded: true }),
      'LIMIT_EXCEEDED',
    );
    await assertRejectsCode(
      () => variants(jpeg, [100], { maxInputPixels: 200 * 150 - 1, reuseDecoded: true }),
      'LIMIT_EXCEEDED',
    );
    await assertRejectsCode(
      () => variants(jpeg, [100, 80, 60], { maxVariants: 2, reuseDecoded: true }),
      'LIMIT_EXCEEDED',
    );
    await assertRejectsCode(
      () => variants(jpeg, [100, 80], { maxEvaluations: 3, reuseDecoded: true }),
      'LIMIT_EXCEEDED',
    );

    await assertRejectsCode(
      () => variants(jpeg, [100], {
        format: 'webp',
        maxOutputBytes: 1,
        minQuality: 70,
        maxQuality: 80,
        step: 10,
        onThresholdFailure: 'throw',
        reuseDecoded: true,
      }),
      'THRESHOLD_NOT_MET',
    );
  });
});
