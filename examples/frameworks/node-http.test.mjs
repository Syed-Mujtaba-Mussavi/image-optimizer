import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createOptimizeServer, MAX_INPUT_BYTES } from './node-http-server.mjs';

async function startServer(t) {
  const server = createOptimizeServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}/optimize`;
}

test('POST /optimize returns WebP meeting SSIM threshold for synthetic PNG', async (t) => {
  const url = await startServer(t);
  const png = await sharp({
    create: {
      width: 128,
      height: 96,
      channels: 3,
      background: { r: 64, g: 128, b: 192 },
    },
  })
    .png()
    .toBuffer();

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: png,
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/webp');
  const ssim = Number(res.headers.get('x-optimized-ssim'));
  assert.ok(Number.isFinite(ssim) && ssim >= 0.98, `Expected SSIM >= 0.98, got ${ssim}`);

  const out = Buffer.from(await res.arrayBuffer());
  assert.equal(out.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(out.subarray(8, 12).toString('ascii'), 'WEBP');
});

test('POST /optimize rejects non-image input with 400 INVALID_INPUT', async (t) => {
  const url = await startServer(t);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('not-an-image'),
  });

  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, 'INVALID_INPUT');
});

test('POST /optimize aborts chunked upload exceeding MAX_INPUT_BYTES', async (t) => {
  const url = await startServer(t);
  const chunk = Buffer.alloc(1024 * 1024, 0x41);
  const chunkCount = Math.floor(MAX_INPUT_BYTES / chunk.length) + 1;

  const outcome = await new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' } },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode });
      },
    );
    req.on('error', (err) => {
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE') {
        resolve({ aborted: err.code });
        return;
      }
      reject(err);
    });

    for (let i = 0; i < chunkCount; i += 1) {
      if (req.destroyed) break;
      req.write(chunk);
    }
    req.end();
  });

  assert.ok(
    outcome.status === 413 || outcome.aborted === 'ECONNRESET' || outcome.aborted === 'EPIPE',
    `Expected 413 or connection reset on chunked overflow, got ${JSON.stringify(outcome)}`,
  );
});
