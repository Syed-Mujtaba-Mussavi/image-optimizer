'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const CLI_PATH = process.env.IMAGE_OPTIMIZER_CLI || path.resolve(__dirname, '../dist/cli.js');

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8' });
}

async function makeGradientPng(filePath, width = 96, height = 96) {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      raw[i] = (x * 3 + y) % 256;
      raw[i + 1] = (y * 5 + x) % 256;
      raw[i + 2] = ((x ^ y) * 7) % 256;
    }
  }
  await sharp(raw, { raw: { width, height, channels: 3 } }).png().toFile(filePath);
}

test('advanced CLI options, formats, strict size limit, and error handling', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'io-adv-cli-'));
  t.after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  const inputPng = path.join(tmpDir, 'input.png');
  await makeGradientPng(inputPng);

  await t.test('--version plain and --json', () => {
    const plain = runCli(['--version']);
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout.trim(), /^\d+\.\d+\.\d+/);

    const json = runCli(['--version', '--json']);
    assert.equal(json.status, 0, json.stderr);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.ok, true);
    assert.equal(payload.version, plain.stdout.trim());
  });

  await t.test('default webp output preserves schemaVersion 1 and WebP signature', async () => {
    const outWebp = path.join(tmpDir, 'default.webp');
    const res = runCli([inputPng, '--output', outWebp, '--min-quality', '75', '--max-quality', '85', '--step', '5']);
    assert.equal(res.status, 0, res.stderr);

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.ok, true);
    assert.equal(payload.format, 'webp');
    assert.equal(payload.lossless, false);
    assert.equal(payload.sizeTargetMet, true);
    assert.ok(payload.evaluations >= 1);
    assert.ok(payload.durationMs >= 0);

    const bytes = await fsp.readFile(outWebp);
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(bytes.subarray(8, 12).toString('ascii'), 'WEBP');
  });

  await t.test('jpeg (.jpg), png (lossless), and avif outputs', async () => {
    const outJpg = path.join(tmpDir, 'out.jpg');
    const jpgRes = runCli([inputPng, '--format', 'jpeg', '--output', outJpg, '--max-output-bytes', '500000']);
    assert.equal(jpgRes.status, 0, jpgRes.stderr);
    const jpgPayload = JSON.parse(jpgRes.stdout);
    assert.equal(jpgPayload.format, 'jpeg');
    assert.equal(jpgPayload.sizeTargetMet, true);
    const jpgBytes = await fsp.readFile(outJpg);
    assert.deepEqual([...jpgBytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    const jpgMeta = await sharp(outJpg).metadata();
    assert.equal(jpgMeta.format, 'jpeg');

    const outPng = path.join(tmpDir, 'out.png');
    const pngRes = runCli([inputPng, '--format', 'png', '--output', outPng, '--lossless']);
    assert.equal(pngRes.status, 0, pngRes.stderr);
    const pngPayload = JSON.parse(pngRes.stdout);
    assert.equal(pngPayload.format, 'png');
    assert.equal(pngPayload.lossless, true);
    const pngBytes = await fsp.readFile(outPng);
    assert.deepEqual([...pngBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const outAvif = path.join(tmpDir, 'out.avif');
    const avifRes = runCli([inputPng, '--format', 'avif', '--output', outAvif, '--min-quality', '50', '--max-quality', '70', '--step', '10']);
    assert.equal(avifRes.status, 0, avifRes.stderr);
    const avifPayload = JSON.parse(avifRes.stdout);
    assert.equal(avifPayload.format, 'avif');
    const avifMeta = await sharp(outAvif).metadata();
    assert.equal(avifMeta.format, 'heif');
  });

  await t.test('best-effort --max-output-bytes miss writes output with sizeTargetMet false', () => {
    const bestEffortOut = path.join(tmpDir, 'best-effort-miss.webp');
    const res = runCli([inputPng, '--output', bestEffortOut, '--max-output-bytes', '1']);
    assert.equal(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.ok, true);
    assert.equal(payload.sizeTargetMet, false);
    assert.ok(payload.optimizedSize > 1);
    assert.ok(payload.evaluations >= 1);
    assert.ok(payload.durationMs >= 0);
    assert.equal(fs.existsSync(bestEffortOut), true);
  });

  await t.test('strict --max-output-bytes miss exits 1 with THRESHOLD_NOT_MET and writes no output', () => {
    const missOut = path.join(tmpDir, 'miss.webp');
    const res = runCli([inputPng, '--output', missOut, '--max-output-bytes', '1', '--on-threshold-failure', 'throw']);
    assert.equal(res.status, 1);
    const errPayload = JSON.parse(res.stderr);
    assert.equal(errPayload.schemaVersion, 1);
    assert.equal(errPayload.ok, false);
    assert.equal(errPayload.error.code, 'THRESHOLD_NOT_MET');
    assert.equal(fs.existsSync(missOut), false);
  });

  await t.test('no overwrite on existing destination', async () => {
    const existing = path.join(tmpDir, 'existing.webp');
    await fsp.writeFile(existing, 'keep-me');
    const res = runCli([inputPng, '--output', existing]);
    assert.equal(res.status, 1);
    const errPayload = JSON.parse(res.stderr);
    assert.equal(errPayload.error.code, 'INVALID_INPUT');
    assert.equal(await fsp.readFile(existing, 'utf8'), 'keep-me');
  });

  await t.test('duplicate args, format mismatch, and invalid option combinations exit 2', () => {
    const dup = runCli([inputPng, '--format', 'webp', '--format', 'jpeg', '--output', path.join(tmpDir, 'dup.webp')]);
    assert.equal(dup.status, 2);
    assert.equal(JSON.parse(dup.stderr).error.code, 'INVALID_OPTIONS');

    const mismatch = runCli([inputPng, '--format', 'png', '--output', path.join(tmpDir, 'bad.webp')]);
    assert.equal(mismatch.status, 2);
    assert.equal(JSON.parse(mismatch.stderr).error.code, 'INVALID_OPTIONS');

    const badWidth = runCli([inputPng, '--output', path.join(tmpDir, 'wide.webp'), '--width', '16384']);
    assert.equal(badWidth.status, 2);
    assert.equal(JSON.parse(badWidth.stderr).error.code, 'INVALID_OPTIONS');

    const jpegLossless = runCli([inputPng, '--format', 'jpeg', '--lossless', '--output', path.join(tmpDir, 'bad.jpg')]);
    assert.equal(jpegLossless.status, 2);
    assert.equal(JSON.parse(jpegLossless.stderr).error.code, 'INVALID_OPTIONS');

    const pngQuality = runCli([inputPng, '--format', 'png', '--min-quality', '80', '--output', path.join(tmpDir, 'bad.png')]);
    assert.equal(pngQuality.status, 2);
    assert.equal(JSON.parse(pngQuality.stderr).error.code, 'INVALID_OPTIONS');
  });
});
