import { encode as encodeJpeg } from '@jsquash/jpeg';
import { decode as decodeWebp } from '@jsquash/webp';
import { optimizeInWorker } from './client.js';
import { hasWebpSignature } from './contract.js';

async function makeSyntheticJpeg(width = 320, height = 240) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('2D canvas context unavailable');
  }

  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, '#1d4ed8');
  grad.addColorStop(0.5, '#10b981');
  grad.addColorStop(1, '#f59e0b');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(24, 24, 96, 64);
  ctx.fillStyle = '#111827';
  ctx.beginPath();
  ctx.arc(210, 140, 48, 0, Math.PI * 2);
  ctx.fill();
  ctx.font = 'bold 20px sans-serif';
  ctx.fillText('WASM POC', 28, 64);

  const imageData = ctx.getImageData(0, 0, width, height);
  return new Uint8Array(await encodeJpeg(imageData, { quality: 92, progressive: false }));
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function runCheck(name, fn) {
  try {
    const detail = await fn();
    return { name, ok: true, detail };
  } catch (err) {
    return {
      name,
      ok: false,
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    };
  }
}

async function expectRejectCode(fn, expectedCode) {
  try {
    await Promise.resolve().then(fn);
  } catch (err) {
    if (err && err.code === expectedCode) {
      return { rejectedWith: err.code, message: err.message };
    }
    throw new Error(`Expected error code ${expectedCode}, got ${err?.code ?? err?.message}`);
  }
  throw new Error(`Expected rejection with ${expectedCode}, but resolved`);
}

async function runAll() {
  const syntheticJpeg = await makeSyntheticJpeg(320, 240);
  const checks = [];

  checks.push(
    await runCheck('synthetic-jpeg-to-webp', async () => {
      const res = await optimizeInWorker(syntheticJpeg, {
        maxWidth: 240,
        targetSsim: 0.92,
        qualities: [45, 65, 80, 90],
        mode: 'strict',
      });
      assert(res.format === 'webp', `Expected webp format, got ${res.format}`);
      assert(hasWebpSignature(res.bytes), 'Output lacks RIFF/WEBP signature');
      assert(res.width === 240 && res.height === 180, `Unexpected output dims ${res.width}x${res.height}`);
      assert(res.thresholdMet === true, 'Expected thresholdMet === true');
      assert(res.sizeTargetMet === true, 'Expected sizeTargetMet === true');
      const decoded = await decodeWebp(
        res.bytes.buffer.slice(res.bytes.byteOffset, res.bytes.byteOffset + res.bytes.byteLength)
      );
      assert(decoded.width === 240 && decoded.height === 180, `Decoded WebP dims ${decoded.width}x${decoded.height}`);
      return {
        byteLength: res.byteLength,
        quality: res.quality,
        width: res.width,
        height: res.height,
        actualSsim: Number(res.actualSsim.toFixed(5)),
      };
    })
  );

  checks.push(
    await runCheck('threshold-miss-strict', async () =>
      expectRejectCode(
        () =>
          optimizeInWorker(syntheticJpeg, {
            targetSsim: 0.99999,
            qualities: [10, 20],
            mode: 'strict',
          }),
        'THRESHOLD_MISS'
      )
    )
  );

  checks.push(
    await runCheck('threshold-miss-best-effort', async () => {
      const res = await optimizeInWorker(syntheticJpeg, {
        targetSsim: 0.99999,
        qualities: [10, 20],
        mode: 'best-effort',
      });
      assert(hasWebpSignature(res.bytes), 'Best-effort output lacks RIFF/WEBP signature');
      assert(res.thresholdMet === false, 'Expected thresholdMet === false');
      return { byteLength: res.byteLength, actualSsim: Number(res.actualSsim.toFixed(5)) };
    })
  );

  checks.push(
    await runCheck('malformed-jpeg-header-rejected', async () => {
      const malformed = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0xff, 0x00, 0x00]);
      return expectRejectCode(() => optimizeInWorker(malformed), 'MALFORMED_JPEG');
    })
  );

  checks.push(
    await runCheck('unsupported-app1-exif-rejected', async () => {
      const app1 = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x04, 0x00, 0x00]);
      return expectRejectCode(() => optimizeInWorker(app1), 'UNSUPPORTED_JPEG_METADATA');
    })
  );

  checks.push(
    await runCheck('oversized-jpeg-header-rejected', async () => {
      // Crafted SOF0 header: 8-bit, 1200x1000 (1.2 MP > 1 MP cap), 3 components.
      const oversizedHeader = new Uint8Array([
        0xff, 0xd8,
        0xff, 0xc0, 0x00, 0x11,
        0x08,
        0x03, 0xe8,
        0x04, 0xb0,
        0x03,
        0x01, 0x22, 0x00,
        0x02, 0x11, 0x01,
        0x03, 0x11, 0x01,
      ]);
      return expectRejectCode(() => optimizeInWorker(oversizedHeader), 'OVERSIZED_JPEG');
    })
  );

  checks.push(
    await runCheck('worker-timeout', async () =>
      expectRejectCode(
        () =>
          optimizeInWorker(syntheticJpeg, {
            timeoutMs: 1,
            qualities: [50, 60, 70, 80, 90],
          }),
        'TIMEOUT'
      )
    )
  );

  const passed = checks.every((c) => c.ok);
  const summary = {
    passed,
    total: checks.length,
    passedCount: checks.filter((c) => c.ok).length,
    checks,
  };

  const statusEl = document.getElementById('smoke-status');
  const outputEl = document.getElementById('smoke-output');
  statusEl.textContent = passed ? 'passed' : 'failed';
  statusEl.setAttribute('data-smoke-status', passed ? 'passed' : 'failed');
  statusEl.setAttribute('data-smoke-passed', String(passed));
  outputEl.setAttribute('data-smoke-ready', 'true');
  outputEl.textContent = JSON.stringify(summary, null, 2);
}

runAll().catch((err) => {
  const statusEl = document.getElementById('smoke-status');
  const outputEl = document.getElementById('smoke-output');
  statusEl.textContent = 'failed';
  statusEl.setAttribute('data-smoke-status', 'failed');
  statusEl.setAttribute('data-smoke-passed', 'false');
  outputEl.setAttribute('data-smoke-ready', 'true');
  outputEl.textContent = JSON.stringify(
    { passed: false, fatal: err instanceof Error ? err.message : String(err) },
    null,
    2
  );
});
