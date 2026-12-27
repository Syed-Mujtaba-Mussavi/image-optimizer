'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { spawn } = childProcess;
const sharp = require('sharp');

const { createServiceServer, startServer, parseStrictJson } = require('./server.cjs');
const pkg = require('../package.json');

async function makeSyntheticPng(width, height, noisy = false) {
  const raw = Buffer.alloc(width * height * 4);
  let state = 0x12345678;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      if (noisy) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        raw[idx] = state & 0xff;
        raw[idx + 1] = (state >>> 8) & 0xff;
        raw[idx + 2] = (state >>> 16) & 0xff;
      } else {
        raw[idx] = (x * 4) & 0xff;
        raw[idx + 1] = (y * 4) & 0xff;
        raw[idx + 2] = ((x + y) * 2) & 0xff;
      }
      raw[idx + 3] = 255;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function makeAnimatedPng() {
  const base = await makeSyntheticPng(8, 8);
  const acTlData = Buffer.alloc(8);
  acTlData.writeUInt32BE(2, 0);
  acTlData.writeUInt32BE(0, 4);
  const typeAndData = Buffer.concat([Buffer.from('acTL', 'latin1'), acTlData]);
  const chunk = Buffer.alloc(12 + acTlData.length);
  chunk.writeUInt32BE(acTlData.length, 0);
  typeAndData.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(typeAndData), 4 + typeAndData.length);
  // Insert immediately after 8-byte PNG signature + 25-byte IHDR chunk.
  return Buffer.concat([base.subarray(0, 33), chunk, base.subarray(33)]);
}

function isWebp(buf) {
  return buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP';
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

async function waitForFile(filePath, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (content) return content;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForExit(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Process ${pid} still alive after ${timeoutMs}ms`);
}

async function postRaw(url, rawBody, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: rawBody,
  });
  const json = await res.json();
  return { status: res.status, headers: res.headers, json };
}

test('healthz, version, routing, and happy-path optimize/variants', async (t) => {
  const srv = await startServer({ host: '127.0.0.1', port: 0 });
  t.after(() => srv.close());

  const health = await fetch(`${srv.url}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });

  const version = await fetch(`${srv.url}/version`);
  assert.equal(version.status, 200);
  assert.deepEqual(await version.json(), { name: pkg.name, version: pkg.version, apiVersion: 'v1' });

  const notFound = await fetch(`${srv.url}/missing`);
  assert.equal(notFound.status, 404);

  const methodErr = await fetch(`${srv.url}/v1/optimize`, { method: 'GET' });
  assert.equal(methodErr.status, 405);

  const png = await makeSyntheticPng(64, 48);
  const imageBase64 = png.toString('base64');

  const opt = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64, options: { width: 48 } }));
  assert.equal(opt.status, 200);
  assert.equal(opt.json.format, 'webp');
  assert.equal(opt.json.width, 48);
  assert.equal(opt.json.height, 36);
  assert.equal(opt.json.thresholdMet, true);
  assert.equal(typeof opt.json.ssim, 'number');
  assert.equal(typeof opt.json.optimizedSize, 'number');
  assert.equal(isWebp(Buffer.from(opt.json.dataBase64, 'base64')), true);

  const vars = await postRaw(`${srv.url}/v1/variants`, JSON.stringify({ imageBase64, widths: [32, 16] }));
  assert.equal(vars.status, 200);
  assert.equal(vars.json.variants.length, 2);
  assert.equal(vars.json.variants[0].requestedWidth, 32);
  assert.equal(vars.json.variants[0].width, 32);
  assert.equal(vars.json.variants[1].requestedWidth, 16);
  assert.equal(vars.json.variants[1].width, 16);
  assert.equal(isWebp(Buffer.from(vars.json.variants[0].dataBase64, 'base64')), true);
  assert.equal(isWebp(Buffer.from(vars.json.variants[1].dataBase64, 'base64')), true);
});

test('body cap rejects oversized Content-Length and chunked streams with 413', async (t) => {
  const srv = await startServer({ host: '127.0.0.1', port: 0, maxBodyBytes: 1024 });
  t.after(() => srv.close());

  const oversized = JSON.stringify({ imageBase64: 'A'.repeat(2048) });
  const clRes = await postRaw(`${srv.url}/v1/optimize`, oversized);
  assert.equal(clRes.status, 413);
  assert.equal(clRes.json.error.code, 'LIMIT_EXCEEDED');

  const chunkedRes = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: srv.port,
        path: '/v1/optimize',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Transfer-Encoding': 'chunked',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        });
      }
    );
    req.on('error', reject);
    req.write('{"imageBase64":"');
    req.write('A'.repeat(1500));
    req.end('"}');
  });
  assert.equal(chunkedRes.status, 413);
  assert.equal(chunkedRes.json.error.code, 'LIMIT_EXCEEDED');
});

test('validation rejects malformed input, URLs, limit overrides, unsupported formats, duplicate/unknown keys, and strict miss', async (t) => {
  const srv = await startServer({ host: '127.0.0.1', port: 0 });
  t.after(() => srv.close());

  const png = await makeSyntheticPng(32, 32);
  const validB64 = png.toString('base64');

  // Wrong Content-Type
  const ctRes = await postRaw(`${srv.url}/v1/optimize`, '{}', { 'Content-Type': 'text/plain' });
  assert.equal(ctRes.status, 415);

  // Malformed JSON
  const badJson = await postRaw(`${srv.url}/v1/optimize`, '{"imageBase64":');
  assert.equal(badJson.status, 400);

  // Duplicate top-level and nested keys
  const dupTop = await postRaw(`${srv.url}/v1/optimize`, `{"imageBase64":"${validB64}","imageBase64":"${validB64}"}`);
  assert.equal(dupTop.status, 400);

  const dupNested = await postRaw(
    `${srv.url}/v1/optimize`,
    `{"imageBase64":"${validB64}","options":{"minSsim":0.9,"minSsim":0.5}}`
  );
  assert.equal(dupNested.status, 400);

  // Unknown top-level and nested keys
  const unknownTop = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64: validB64, extra: 1 }));
  assert.equal(unknownTop.status, 400);

  const unknownOpt = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64: validB64, options: { bogus: 1 } }));
  assert.equal(unknownOpt.status, 400);

  // URLs and data URIs rejected
  for (const urlInput of ['https://example.com/test.png', 'file:///etc/passwd', `data:image/png;base64,${validB64}`]) {
    const urlRes = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64: urlInput }));
    assert.equal(urlRes.status, 400);
  }

  // Non-strict base64 rejected
  for (const badB64 of ['abc', 'AR==', `${validB64.slice(0, 4)} ${validB64.slice(4)}`]) {
    const b64Res = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64: badB64 }));
    assert.equal(b64Res.status, 400);
  }

  // Corrupt image bytes rejected
  const corrupt = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64: Buffer.from('not-an-image').toString('base64') }));
  assert.equal(corrupt.status, 400);

  // Caller limit overrides rejected
  for (const override of ['maxInputBytes', 'maxInputPixels', 'maxVariants', 'maxEvaluations']) {
    const ovRes = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64: validB64, options: { [override]: 1 } }));
    assert.equal(ovRes.status, 400);
  }

  // width rejected on variants, widths rejected on optimize
  const widthOnVariants = await postRaw(`${srv.url}/v1/variants`, JSON.stringify({ imageBase64: validB64, widths: [16], options: { width: 16 } }));
  assert.equal(widthOnVariants.status, 400);
  const widthsOnOptimize = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64: validB64, widths: [16] }));
  assert.equal(widthsOnOptimize.status, 400);

  // Too many variants -> 413
  const tooManyVars = await postRaw(`${srv.url}/v1/variants`, JSON.stringify({ imageBase64: validB64, widths: [1, 2, 3, 4, 5, 6, 7, 8, 9] }));
  assert.equal(tooManyVars.status, 413);

  // Animated PNG -> 415 UNSUPPORTED_FORMAT
  const apng = await makeAnimatedPng();
  const apngRes = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64: apng.toString('base64') }));
  assert.equal(apngRes.status, 415);
  assert.equal(apngRes.json.error.code, 'UNSUPPORTED_FORMAT');

  // Strict miss -> 422 THRESHOLD_NOT_MET
  const noisy = await makeSyntheticPng(64, 64, true);
  const strictMiss = await postRaw(
    `${srv.url}/v1/optimize`,
    JSON.stringify({
      imageBase64: noisy.toString('base64'),
      options: { minSsim: 0.999999, maxQuality: 10, minQuality: 10, onThresholdFailure: 'throw' },
    })
  );
  assert.equal(strictMiss.status, 422);
  assert.equal(strictMiss.json.error.code, 'THRESHOLD_NOT_MET');
});

test('non-loopback requires explicit bearer token and rejects unauthorized requests without leaking token', async (t) => {
  assert.throws(() => createServiceServer({ host: '0.0.0.0', port: 0 }), /BEARER_TOKEN/);

  const secret = 'local-test-bearer-secret';
  const srv = await startServer({ host: '127.0.0.1', port: 0, bearerToken: secret });
  t.after(() => srv.close());

  const png = await makeSyntheticPng(16, 16);
  const body = JSON.stringify({ imageBase64: png.toString('base64') });

  const unauth = await postRaw(`${srv.url}/v1/optimize`, body);
  assert.equal(unauth.status, 401);
  assert.equal(JSON.stringify(unauth.json).includes(secret), false);

  const wrong = await postRaw(`${srv.url}/v1/optimize`, body, { Authorization: 'Bearer wrong-token' });
  assert.equal(wrong.status, 401);
  assert.equal(JSON.stringify(wrong.json).includes(secret), false);

  const ok = await postRaw(`${srv.url}/v1/optimize`, body, { Authorization: `Bearer ${secret}` });
  assert.equal(ok.status, 200);
});

test('concurrency executes up to cap and returns 503 when saturated', async (t) => {
  const srvReal = await startServer({ host: '127.0.0.1', port: 0, maxConcurrentJobs: 2 });
  t.after(() => srvReal.close());

  const png = await makeSyntheticPng(32, 32);
  const body = JSON.stringify({ imageBase64: png.toString('base64') });
  const [r1, r2] = await Promise.all([
    postRaw(`${srvReal.url}/v1/optimize`, body),
    postRaw(`${srvReal.url}/v1/optimize`, body),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);

  // Deterministic saturation check using a scoped worker fixture.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgopt-sat-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const slowWorker = path.join(tmpDir, 'slow-worker.cjs');
  fs.writeFileSync(
    slowWorker,
    `process.once('message', () => {
      setTimeout(() => {
        process.send({ ok: true, result: { dataBase64: '', format: 'webp', width: 1, height: 1, quality: 80, lossless: false, ssim: 1, actualSsim: 1, measurementWidth: 1, measurementHeight: 1, targetSsim: 0.98, thresholdMet: true, originalSize: 1, optimizedSize: 1, bytesSaved: 0, compressionPercentage: 0 } }, () => process.exit(0));
      }, 150);
    });`
  );

  const srvSat = await startServer({
    host: '127.0.0.1',
    port: 0,
    maxConcurrentJobs: 1,
    workerPath: slowWorker,
  });
  t.after(() => srvSat.close());

  const firstPromise = postRaw(`${srvSat.url}/v1/optimize`, body);
  await new Promise((r) => setTimeout(r, 40));
  const second = await postRaw(`${srvSat.url}/v1/optimize`, body);
  assert.equal(second.status, 503);
  assert.equal(second.json.error.code, 'SERVICE_UNAVAILABLE');
  const first = await firstPromise;
  assert.equal(first.status, 200);
});

test('real child timeout kills worker process once and server close cleans up active children', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgopt-timeout-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const png = await makeSyntheticPng(16, 16);
  const body = JSON.stringify({ imageBase64: png.toString('base64') });

  // 1. Timeout fixture that ignores SIGTERM to prove SIGKILL escalation kills real child.
  const timeoutPidFile = path.join(tmpDir, 'timeout.pid');
  const hangWorker = path.join(tmpDir, 'hang-worker.cjs');
  fs.writeFileSync(
    hangWorker,
    `const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(timeoutPidFile)}, String(process.pid));
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);`
  );

  const srvTimeout = await startServer({
    host: '127.0.0.1',
    port: 0,
    jobTimeoutMs: 100,
    killGraceMs: 50,
    workerPath: hangWorker,
  });
  t.after(() => srvTimeout.close());

  const timedOut = await postRaw(`${srvTimeout.url}/v1/optimize`, body);
  assert.equal(timedOut.status, 504);
  assert.equal(timedOut.json.error.code, 'TIMEOUT');

  const timedOutPid = Number(await waitForFile(timeoutPidFile));
  await waitForExit(timedOutPid);
  assert.equal(srvTimeout.getActiveJobCount(), 0);

  // 2. Server close cleanup kills active in-flight child before resolving.
  const closePidFile = path.join(tmpDir, 'close.pid');
  const closeWorker = path.join(tmpDir, 'close-worker.cjs');
  fs.writeFileSync(
    closeWorker,
    `const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(closePidFile)}, String(process.pid));
    setInterval(() => {}, 1000);`
  );

  const srvClose = await startServer({
    host: '127.0.0.1',
    port: 0,
    jobTimeoutMs: 10000,
    killGraceMs: 50,
    workerPath: closeWorker,
  });

  const inflight = postRaw(`${srvClose.url}/v1/optimize`, body).catch(() => null);
  const closePid = Number(await waitForFile(closePidFile));
  await srvClose.close();
  assert.equal(isProcessAlive(closePid), false);
  assert.equal(srvClose.getActiveJobCount(), 0);
  await inflight;
});

test('CLI subprocess starts on ephemeral loopback port and stops cleanly on SIGTERM', async () => {
  const serverEntry = path.join(__dirname, 'server.cjs');
  const proc = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let url;
  try {
    url = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('Subprocess startup timeout')), 5000);
      proc.stdout.on('data', (chunk) => {
        out += chunk.toString('utf8');
        const match = /listening on (http:\/\/\S+)/.exec(out);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Subprocess exited early with code ${code}`));
      });
    });

    const health = await fetch(`${url}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });
  } finally {
    if (proc.exitCode === null) proc.kill('SIGTERM');
  }

  const exitCode = await new Promise((resolve) => proc.once('exit', resolve));
  assert.equal(exitCode, 0);
});

test('parseStrictJson handles numeric values, scientific notation, invalid leading zeros, duplicate keys, and depth limits', () => {
  assert.deepEqual(parseStrictJson('{"width":48,"zero":0,"neg":-12,"frac":0.25}'), {
    width: 48,
    zero: 0,
    neg: -12,
    frac: 0.25,
  });
  assert.deepEqual(parseStrictJson('[0,1,2,3,4,5,6,7,8,9,-1,2.5]'), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, -1, 2.5]);
  assert.deepEqual(parseStrictJson('{"pos":1e5,"neg":-2.5e-3,"upper":6.02E+23}'), {
    pos: 1e5,
    neg: -2.5e-3,
    upper: 6.02e23,
  });

  assert.throws(() => parseStrictJson('1e309'), SyntaxError);
  for (const badNum of ['01', '-01', '{"a":01}', '[00]', '1.', '1e', '1e+', '-', '.5', '+1', '123abc']) {
    assert.throws(() => parseStrictJson(badNum), SyntaxError);
  }

  for (const dup of ['{"a":1,"a":2}', '{"a":{"b":1,"b":2}}', '[{"k":1,"k":2}]', '{"__proto__":1,"__proto__":2}']) {
    assert.throws(() => parseStrictJson(dup), SyntaxError);
  }

  assert.doesNotThrow(() => parseStrictJson('['.repeat(32) + '1' + ']'.repeat(32)));
  assert.throws(() => parseStrictJson('['.repeat(33) + '1' + ']'.repeat(33)), SyntaxError);
});

test('worker spawn error before exit releases slot, avoids crash, and allows clean close', async (t) => {
  const serverPath = require.resolve('./server.cjs');
  const cachedServer = require.cache[serverPath];
  const origFork = childProcess.fork;
  let forkCalls = 0;
  let startSpawnErrServer;

  childProcess.fork = () => {
    forkCalls++;
    const fakeChild = new EventEmitter();
    fakeChild.pid = undefined;
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;
    fakeChild.kill = () => false;
    fakeChild.send = () => {
      if (forkCalls === 1) throw new Error('spawn ENOENT');
    };
    process.nextTick(() => fakeChild.emit('error', new Error('spawn ENOENT')));
    return fakeChild;
  };
  try {
    delete require.cache[serverPath];
    ({ startServer: startSpawnErrServer } = require('./server.cjs'));
  } finally {
    childProcess.fork = origFork;
    if (cachedServer) require.cache[serverPath] = cachedServer;
  }

  const srv = await startSpawnErrServer({ host: '127.0.0.1', port: 0, maxConcurrentJobs: 1 });
  t.after(() => srv.close());

  const png = await makeSyntheticPng(16, 16);
  const body = JSON.stringify({ imageBase64: png.toString('base64') });

  const r1 = await postRaw(`${srv.url}/v1/optimize`, body);
  assert.equal(r1.status, 500);
  assert.equal(r1.json.error.code, 'PROCESSING_FAILED');
  assert.equal(srv.getActiveJobCount(), 0);

  const r2 = await postRaw(`${srv.url}/v1/optimize`, body);
  assert.equal(r2.status, 500);
  assert.equal(r2.json.error.code, 'PROCESSING_FAILED');
  assert.equal(srv.getActiveJobCount(), 0);

  await srv.close();
});

test('slowloris body timeout and bounded in-flight requests protect slots', async (t) => {
  const srvTimeout = await startServer({ host: '127.0.0.1', port: 0, maxConcurrentJobs: 1, bodyTimeoutMs: 80 });
  t.after(() => srvTimeout.close());

  const timedOut = await new Promise((resolve, reject) => {
    let done = false;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: srvTimeout.port,
        path: '/v1/optimize',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '100',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          done = true;
          resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        });
      }
    );
    req.on('error', (err) => {
      if (!done) reject(err);
    });
    req.write('{"imageBase64":"');
  });
  assert.equal(timedOut.status, 408);
  assert.equal(timedOut.json.error.code, 'REQUEST_TIMEOUT');

  const png = await makeSyntheticPng(16, 16);
  const validJson = JSON.stringify({ imageBase64: png.toString('base64') });
  const recovered = await postRaw(`${srvTimeout.url}/v1/optimize`, validJson);
  assert.equal(recovered.status, 200);

  const srvBounded = await startServer({ host: '127.0.0.1', port: 0, maxConcurrentJobs: 1, bodyTimeoutMs: 500 });
  t.after(() => srvBounded.close());

  let req1Handle;
  const req1Promise = new Promise((resolve, reject) => {
    req1Handle = http.request(
      {
        hostname: '127.0.0.1',
        port: srvBounded.port,
        path: '/v1/optimize',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(validJson, 'utf8')),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        });
      }
    );
    req1Handle.on('error', reject);
    req1Handle.write(validJson.slice(0, 10));
  });

  await new Promise((r) => setTimeout(r, 30));
  const saturated = await postRaw(`${srvBounded.url}/v1/optimize`, validJson);
  assert.equal(saturated.status, 503);
  assert.equal(saturated.json.error.code, 'SERVICE_UNAVAILABLE');

  req1Handle.end(validJson.slice(10));
  const req1Res = await req1Promise;
  assert.equal(req1Res.status, 200);
});

test('response size cap rejects oversized serialized output with 413', async (t) => {
  const srv = await startServer({ host: '127.0.0.1', port: 0, maxResponseBytes: 100 });
  t.after(() => srv.close());

  const png = await makeSyntheticPng(16, 16);
  const res = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64: png.toString('base64') }));
  assert.equal(res.status, 413);
  assert.equal(res.json.error.code, 'LIMIT_EXCEEDED');
});

test('mid-job client disconnect terminates real worker and releases slot', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgopt-disconnect-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const pidFile = path.join(tmpDir, 'worker.pid');
  const workerScript = path.join(tmpDir, 'disconnect-worker.cjs');
  fs.writeFileSync(
    workerScript,
    `const fs = require('node:fs');
    const pidFile = ${JSON.stringify(pidFile)};
    if (!fs.existsSync(pidFile)) {
      fs.writeFileSync(pidFile, String(process.pid));
      setInterval(() => {}, 1000);
    } else {
      process.once('message', () => {
        process.send({ ok: true, result: { dataBase64: '', format: 'webp', width: 1, height: 1, quality: 80, lossless: false, ssim: 1, actualSsim: 1, measurementWidth: 1, measurementHeight: 1, targetSsim: 0.98, thresholdMet: true, originalSize: 1, optimizedSize: 1, bytesSaved: 0, compressionPercentage: 0 } }, () => process.exit(0));
      });
    }`
  );

  const srv = await startServer({
    host: '127.0.0.1',
    port: 0,
    maxConcurrentJobs: 1,
    jobTimeoutMs: 10000,
    killGraceMs: 50,
    workerPath: workerScript,
  });
  t.after(() => srv.close());

  const png = await makeSyntheticPng(16, 16);
  const body = JSON.stringify({ imageBase64: png.toString('base64') });

  const req = http.request({
    hostname: '127.0.0.1',
    port: srv.port,
    path: '/v1/optimize',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    },
  });
  req.on('error', () => {});
  req.end(body);

  const workerPid = Number(await waitForFile(pidFile));
  assert.equal(srv.getActiveJobCount(), 1);

  req.destroy();
  await waitForExit(workerPid);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(srv.getActiveJobCount(), 0);

  const nextRes = await postRaw(`${srv.url}/v1/optimize`, body);
  assert.equal(nextRes.status, 200);
});

test('wrong HTTP methods return 405 with Allow header and non-JSON variants requests return 415', async (t) => {
  const srv = await startServer({ host: '127.0.0.1', port: 0 });
  t.after(() => srv.close());

  const methodChecks = [
    { path: '/healthz', method: 'POST', allow: 'GET' },
    { path: '/version', method: 'POST', allow: 'GET' },
    { path: '/v1/optimize', method: 'GET', allow: 'POST' },
    { path: '/v1/variants', method: 'GET', allow: 'POST' },
  ];
  for (const check of methodChecks) {
    const res = await fetch(`${srv.url}${check.path}`, { method: check.method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), check.allow);
  }

  const badCt = await postRaw(`${srv.url}/v1/variants`, '{}', { 'Content-Type': 'text/plain' });
  assert.equal(badCt.status, 415);
  assert.equal(badCt.json.error.code, 'UNSUPPORTED_MEDIA_TYPE');
});

async function assertEncodedFormat(buf, expectedFormat) {
  if (expectedFormat === 'webp') {
    assert.equal(isWebp(buf), true);
  } else if (expectedFormat === 'jpeg') {
    assert.equal(buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff, true);
  } else if (expectedFormat === 'png') {
    assert.equal(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), true);
  } else if (expectedFormat === 'avif') {
    assert.equal(buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp', true);
  }
  const meta = await sharp(buf).metadata();
  if (expectedFormat === 'avif') {
    assert.ok(meta.format === 'heif' || meta.format === 'avif');
  } else {
    assert.equal(meta.format, expectedFormat);
  }
}

function assertOptimizeResultFields(item, expectedFormat) {
  assert.equal(item.format, expectedFormat);
  assert.equal(typeof item.dataBase64, 'string');
  assert.ok(item.dataBase64.length > 0);
  assert.equal(Number.isInteger(item.width) && item.width > 0, true);
  assert.equal(Number.isInteger(item.height) && item.height > 0, true);
  assert.equal(Number.isInteger(item.quality), true);
  assert.equal(typeof item.lossless, 'boolean');
  assert.equal(Number.isFinite(item.ssim), true);
  assert.equal(Number.isFinite(item.actualSsim), true);
  assert.equal(Number.isInteger(item.measurementWidth), true);
  assert.equal(Number.isInteger(item.measurementHeight), true);
  assert.equal(Number.isFinite(item.targetSsim), true);
  assert.equal(typeof item.thresholdMet, 'boolean');
  assert.equal(typeof item.sizeTargetMet, 'boolean');
  assert.equal(Number.isInteger(item.originalSize) && item.originalSize > 0, true);
  assert.equal(Number.isInteger(item.optimizedSize) && item.optimizedSize > 0, true);
  assert.equal(Number.isInteger(item.bytesSaved), true);
  assert.equal(Number.isFinite(item.compressionPercentage), true);
  assert.equal(Number.isFinite(item.compressionRatio) && item.compressionRatio > 0, true);
  assert.equal(item.inputFormat, 'png');
  assert.equal(Number.isFinite(item.durationMs) && item.durationMs >= 0, true);
  assert.equal(Number.isInteger(item.evaluations) && item.evaluations >= 1, true);
}

test('optimize and variants support webp, jpeg, png, and avif with full stats and non-enumerable fields serialized', async (t) => {
  const srv = await startServer({ host: '127.0.0.1', port: 0 });
  t.after(() => srv.close());

  const png = await makeSyntheticPng(64, 48);
  const imageBase64 = png.toString('base64');

  for (const format of ['webp', 'jpeg', 'png', 'avif']) {
    const opt = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64, options: { format, width: 48 } }));
    assert.equal(opt.status, 200);
    assertOptimizeResultFields(opt.json, format);
    assert.equal(opt.json.width, 48);
    assert.equal(opt.json.sizeTargetMet, true);
    await assertEncodedFormat(Buffer.from(opt.json.dataBase64, 'base64'), format);
  }

  const vars = await postRaw(
    `${srv.url}/v1/variants`,
    JSON.stringify({ imageBase64, widths: [32, 16], options: { format: 'jpeg', maxOutputBytes: 512 * 1024 } })
  );
  assert.equal(vars.status, 200);
  assert.equal(vars.json.variants.length, 2);
  for (const [idx, expectedWidth] of [32, 16].entries()) {
    const item = vars.json.variants[idx];
    assert.equal(item.requestedWidth, expectedWidth);
    assert.equal(item.width, expectedWidth);
    assert.equal(item.sizeTargetMet, true);
    assertOptimizeResultFields(item, 'jpeg');
    await assertEncodedFormat(Buffer.from(item.dataBase64, 'base64'), 'jpeg');
  }
});

test('maxOutputBytes tracks misses, enforces strict 422 without fallback, and validates format and width bounds', async (t) => {
  const srv = await startServer({ host: '127.0.0.1', port: 0 });
  t.after(() => srv.close());

  const noisy = await makeSyntheticPng(64, 64, true);
  const noisyB64 = noisy.toString('base64');

  const bestEffortMiss = await postRaw(
    `${srv.url}/v1/optimize`,
    JSON.stringify({
      imageBase64: noisyB64,
      options: { format: 'webp', minSsim: 0.1, maxOutputBytes: 10, onThresholdFailure: 'best-effort' },
    })
  );
  assert.equal(bestEffortMiss.status, 200);
  assert.equal(bestEffortMiss.json.format, 'webp');
  assert.equal(bestEffortMiss.json.thresholdMet, true);
  assert.equal(bestEffortMiss.json.sizeTargetMet, false);
  assert.equal(bestEffortMiss.json.optimizedSize > 10, true);

  const strictOptMiss = await postRaw(
    `${srv.url}/v1/optimize`,
    JSON.stringify({
      imageBase64: noisyB64,
      options: { format: 'jpeg', minSsim: 0.1, maxOutputBytes: 10, onThresholdFailure: 'throw' },
    })
  );
  assert.equal(strictOptMiss.status, 422);
  assert.equal(strictOptMiss.json.error.code, 'THRESHOLD_NOT_MET');

  const strictVarsMiss = await postRaw(
    `${srv.url}/v1/variants`,
    JSON.stringify({
      imageBase64: noisyB64,
      widths: [48, 32],
      options: { format: 'png', minSsim: 0.1, maxOutputBytes: 10, onThresholdFailure: 'throw' },
    })
  );
  assert.equal(strictVarsMiss.status, 422);
  assert.equal(strictVarsMiss.json.error.code, 'THRESHOLD_NOT_MET');

  for (const badFormat of ['tiff', 'jpg', 123]) {
    const optBadFmt = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64: noisyB64, options: { format: badFormat } }));
    assert.equal(optBadFmt.status, 400);
    assert.equal(optBadFmt.json.error.code, 'INVALID_OPTIONS');

    const varsBadFmt = await postRaw(`${srv.url}/v1/variants`, JSON.stringify({ imageBase64: noisyB64, widths: [32], options: { format: badFormat } }));
    assert.equal(varsBadFmt.status, 400);
    assert.equal(varsBadFmt.json.error.code, 'INVALID_OPTIONS');
  }

  for (const badBudget of [0, -1, 1.5, '100']) {
    const optBadBudget = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64: noisyB64, options: { maxOutputBytes: badBudget } }));
    assert.equal(optBadBudget.status, 400);
    assert.equal(optBadBudget.json.error.code, 'INVALID_OPTIONS');

    const varsBadBudget = await postRaw(`${srv.url}/v1/variants`, JSON.stringify({ imageBase64: noisyB64, widths: [32], options: { maxOutputBytes: badBudget } }));
    assert.equal(varsBadBudget.status, 400);
    assert.equal(varsBadBudget.json.error.code, 'INVALID_OPTIONS');
  }

  for (const badWidth of [0, 16384]) {
    const optBadWidth = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64: noisyB64, options: { format: 'jpeg', width: badWidth } }));
    assert.equal(optBadWidth.status, 400);
    assert.equal(optBadWidth.json.error.code, 'INVALID_OPTIONS');

    const varsBadWidth = await postRaw(`${srv.url}/v1/variants`, JSON.stringify({ imageBase64: noisyB64, widths: [badWidth], options: { format: 'jpeg' } }));
    assert.equal(varsBadWidth.status, 400);
    assert.equal(varsBadWidth.json.error.code, 'INVALID_OPTIONS');
  }
});

test('openapi.json matches optimize and variants request/response schemas', async (t) => {
  const spec = JSON.parse(fs.readFileSync(path.join(__dirname, 'openapi.json'), 'utf8'));
  const schemas = spec.components.schemas;

  assert.deepEqual(schemas.OptimizeOptions.properties.format.enum, ['webp', 'jpeg', 'png', 'avif']);
  assert.deepEqual(schemas.VariantsOptions.properties.format.enum, ['webp', 'jpeg', 'png', 'avif']);
  assert.equal(schemas.OptimizeOptions.properties.maxOutputBytes.type, 'integer');
  assert.equal(schemas.OptimizeOptions.properties.maxOutputBytes.minimum, 1);
  assert.equal(schemas.VariantsOptions.properties.maxOutputBytes.type, 'integer');
  assert.equal(schemas.VariantsOptions.properties.maxOutputBytes.minimum, 1);
  assert.equal(schemas.OptimizeOptions.properties.width.maximum, 16383);
  assert.equal(schemas.VariantsRequest.properties.widths.items.maximum, 16383);
  assert.deepEqual(schemas.OptimizeResponse.properties.format.enum, ['webp', 'jpeg', 'png', 'avif']);
  assert.equal(schemas.OptimizeOptions.properties.lossless.type, 'boolean');
  assert.equal(schemas.OptimizeOptions.properties.lossless.default, undefined);
  assert.equal(typeof schemas.OptimizeOptions.properties.lossless.description, 'string');
  assert.equal(schemas.VariantsOptions.properties.lossless.type, 'boolean');
  assert.equal(schemas.VariantsOptions.properties.lossless.default, undefined);
  assert.equal(typeof schemas.VariantsOptions.properties.lossless.description, 'string');
  assert.ok(spec.paths['/v1/optimize'].post.responses['422']);
  assert.ok(spec.paths['/v1/variants'].post.responses['422']);

  const srv = await startServer({ host: '127.0.0.1', port: 0 });
  t.after(() => srv.close());

  const png = await makeSyntheticPng(48, 32);
  const imageBase64 = png.toString('base64');

  const opt = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64, options: { format: 'webp' } }));
  assert.equal(opt.status, 200);

  const optRequired = new Set(schemas.OptimizeResponse.required);
  const optProps = schemas.OptimizeResponse.properties;
  for (const key of optRequired) {
    assert.equal(Object.hasOwn(opt.json, key), true, `Missing required response field: ${key}`);
  }
  for (const [key, val] of Object.entries(opt.json)) {
    assert.equal(Object.hasOwn(optProps, key), true, `Undocumented response field: ${key}`);
    const expectedType = optProps[key].type;
    if (expectedType === 'integer') assert.equal(Number.isInteger(val), true, key);
    else if (expectedType === 'number') assert.equal(typeof val === 'number' && Number.isFinite(val), true, key);
    else assert.equal(typeof val, expectedType, key);
  }

  const vars = await postRaw(`${srv.url}/v1/variants`, JSON.stringify({ imageBase64, widths: [32], options: { format: 'png' } }));
  assert.equal(vars.status, 200);
  const variantItem = vars.json.variants[0];
  const variantKeys = new Set(['requestedWidth', ...Object.keys(optProps)]);
  for (const key of ['requestedWidth', ...optRequired]) {
    assert.equal(Object.hasOwn(variantItem, key), true, `Missing required variant field: ${key}`);
  }
  for (const key of Object.keys(variantItem)) {
    assert.equal(variantKeys.has(key), true, `Undocumented variant field: ${key}`);
  }
});

async function postRawText(url, rawBody, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: rawBody,
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, bytes: Buffer.byteLength(text, 'utf8') };
}

test('error and metadata responses stay within maxResponseBytes including unknown fields and small configs', async (t) => {
  const png = await makeSyntheticPng(16, 16);
  const validB64 = png.toString('base64');

  const srv1024 = await startServer({ host: '127.0.0.1', port: 0, maxResponseBytes: 1024 });
  t.after(() => srv1024.close());

  const hugeFieldRes = await postRawText(
    `${srv1024.url}/v1/optimize`,
    JSON.stringify({ imageBase64: validB64, ['x'.repeat(2048)]: 1 })
  );
  assert.equal(hugeFieldRes.status, 400);
  assert.equal(hugeFieldRes.bytes <= 1024, true);
  assert.equal(JSON.parse(hugeFieldRes.text).error.code, 'INVALID_INPUT');

  const hugeOptRes = await postRawText(
    `${srv1024.url}/v1/optimize`,
    JSON.stringify({ imageBase64: validB64, options: { ['y'.repeat(2048)]: 1 } })
  );
  assert.equal(hugeOptRes.status, 400);
  assert.equal(hugeOptRes.bytes <= 1024, true);
  assert.equal(JSON.parse(hugeOptRes.text).error.code, 'INVALID_OPTIONS');

  const srvSmall = await startServer({ host: '127.0.0.1', port: 0, maxResponseBytes: 64 });
  t.after(() => srvSmall.close());

  const smallErrRes = await postRawText(
    `${srvSmall.url}/v1/optimize`,
    JSON.stringify({ imageBase64: validB64, ['z'.repeat(2048)]: 1 })
  );
  assert.equal(smallErrRes.status, 400);
  assert.equal(smallErrRes.bytes <= 64, true);
  assert.equal(JSON.parse(smallErrRes.text).error.code, 'INVALID_INPUT');

  const utf8ErrRes = await postRawText(
    `${srvSmall.url}/v1/optimize`,
    JSON.stringify({ imageBase64: validB64, ['\u{1F680}'.repeat(50)]: 1 })
  );
  assert.equal(utf8ErrRes.status, 400);
  assert.equal(utf8ErrRes.bytes <= 64, true);
  assert.equal(JSON.parse(utf8ErrRes.text).error.code, 'INVALID_INPUT');

  const verRes = await fetch(`${srvSmall.url}/version`);
  const verText = await verRes.text();
  assert.equal(verRes.status, 413);
  assert.equal(Buffer.byteLength(verText, 'utf8') <= 64, true);
  assert.equal(JSON.parse(verText).error.code, 'LIMIT_EXCEEDED');

  const srvTiny = await startServer({ host: '127.0.0.1', port: 0, maxResponseBytes: 40 });
  t.after(() => srvTiny.close());

  const tinyErrRes = await postRawText(
    `${srvTiny.url}/v1/optimize`,
    JSON.stringify({ imageBase64: validB64, ['t'.repeat(256)]: 1 })
  );
  assert.equal(tinyErrRes.status, 400);
  assert.equal(tinyErrRes.bytes <= 40, true);
  assert.equal(JSON.parse(tinyErrRes.text).error.code, 'INVALID_INPUT');
});

test('slow-reader pending writes hold slot until finish, deadline, or disconnect and recover once', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgopt-slowwrite-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const LARGE_B64_BYTES = 8 * 1024 * 1024;
  const pidFile = path.join(tmpDir, 'worker.pid');
  const stubWorker = path.join(tmpDir, 'stub-worker.cjs');
  fs.writeFileSync(
    stubWorker,
    `const fs = require('node:fs');
    const pidFile = ${JSON.stringify(pidFile)};
    process.once('message', () => {
      const first = !fs.existsSync(pidFile);
      if (first) fs.writeFileSync(pidFile, String(process.pid));
      process.send({
        ok: true,
        result: {
          dataBase64: first ? 'A'.repeat(${LARGE_B64_BYTES}) : '',
          format: 'webp', width: 1, height: 1, quality: 80, lossless: false,
          ssim: 1, actualSsim: 1, measurementWidth: 1, measurementHeight: 1,
          targetSsim: 0.98, thresholdMet: true, sizeTargetMet: true,
          originalSize: 1, optimizedSize: 1, bytesSaved: 0, compressionPercentage: 0,
          compressionRatio: 1, inputFormat: 'png', durationMs: 1, evaluations: 1,
        },
      }, () => process.exit(0));
    });`
  );

  function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
      promise.then(
        (val) => { clearTimeout(timer); resolve(val); },
        (err) => { clearTimeout(timer); reject(err); }
      );
    });
  }

  async function waitForWorkerExit(srv, timeoutMs = 3000) {
    const pid = Number(await waitForFile(pidFile, timeoutMs));
    await waitForExit(pid, timeoutMs);
    await waitForCondition(() => srv.getActiveJobCount() === 0, timeoutMs, 'active job count 0');
  }

  async function waitForCondition(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
  }

  function openPausedPost(port, body) {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.pause();
    sock.on('error', () => {});

    const connected = new Promise((resolve, reject) => {
      sock.once('error', reject);
      sock.once('connect', () => {
        sock.off('error', reject);
        sock.pause();
        const header =
          `POST /v1/optimize HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          `Content-Type: application/json\r\n` +
          `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n` +
          `Connection: close\r\n\r\n`;
        sock.write(header + body);
        resolve();
      });
    });

    function drainResponse() {
      if (sock.destroyed) return Promise.reject(new Error('Client socket already destroyed'));
      return new Promise((resolve, reject) => {
        const chunks = [];
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        sock.on('data', (c) => chunks.push(c));
        sock.once('error', fail);
        sock.once('end', () => {
          if (settled) return;
          settled = true;
          try {
            const rawBuf = Buffer.concat(chunks);
            const sepIdx = rawBuf.indexOf('\r\n\r\n');
            if (sepIdx === -1) throw new Error('Malformed HTTP response');
            const headStr = rawBuf.subarray(0, sepIdx).toString('latin1');
            const firstLineEnd = headStr.indexOf('\r\n');
            const statusLine = firstLineEnd === -1 ? headStr : headStr.slice(0, firstLineEnd);
            const statusMatch = /^HTTP\/1\.\d (\d{3})\b/.exec(statusLine);
            if (!statusMatch) throw new Error(`Invalid HTTP status line: ${statusLine}`);
            const bodyStr = rawBuf.subarray(sepIdx + 4).toString('utf8');
            resolve({ status: Number(statusMatch[1]), json: bodyStr ? JSON.parse(bodyStr) : null });
          } catch (err) {
            reject(err);
          }
        });
        sock.once('close', () => {
          if (!settled) fail(new Error('Socket closed before HTTP response ended'));
        });
        sock.resume();
      });
    }

    return {
      connected,
      drainResponse,
      destroy: () => { if (!sock.destroyed) sock.destroy(); },
    };
  }

  const png = await makeSyntheticPng(16, 16);
  const body = JSON.stringify({ imageBase64: png.toString('base64') });

  async function runSlowReaderCase(label, responseTimeoutMs, onPending) {
    fs.rmSync(pidFile, { force: true });
    const srv = await startServer({
      host: '127.0.0.1',
      port: 0,
      maxConcurrentJobs: 1,
      responseTimeoutMs,
      workerPath: stubWorker,
    });
    let resolveFirstRes;
    const firstResPromise = new Promise((r) => { resolveFirstRes = r; });
    srv.server.once('request', (_req, res) => resolveFirstRes(res));

    const client1 = openPausedPost(srv.port, body);
    try {
      await withTimeout(client1.connected, 5000, `${label} connect`);
      const firstRes = await withTimeout(firstResPromise, 5000, `${label} request observer`);
      const firstResClosed = new Promise((r) => {
        if (firstRes.closed || firstRes.destroyed) r();
        else firstRes.once('close', r);
      });

      await waitForWorkerExit(srv, 3000);
      await waitForCondition(
        () => firstRes.headersSent && !firstRes.writableFinished && Boolean(firstRes.socket && firstRes.socket.writableLength > 0),
        3000,
        `${label} pending write`
      );
      assert.equal(srv.getActiveJobCount(), 0);
      assert.equal(firstRes.writableFinished, false);
      assert.equal(firstRes.socket.writableLength > 0, true);

      const r2 = await withTimeout(postRaw(`${srv.url}/v1/optimize`, body), 5000, `${label} saturation`);
      assert.equal(r2.status, 503);
      assert.equal(r2.json.error.code, 'SERVICE_UNAVAILABLE');

      await onPending({ client1, firstRes, firstResClosed });

      const r3 = await withTimeout(postRaw(`${srv.url}/v1/optimize`, body), 5000, `${label} recovery`);
      assert.equal(r3.status, 200);
    } finally {
      client1.destroy();
      await srv.close();
    }
  }

  await runSlowReaderCase('finish', 10_000, async ({ client1 }) => {
    const r1 = await withTimeout(client1.drainResponse(), 5000, 'finish r1 drain');
    assert.equal(r1.status, 200);
    assert.equal(r1.json.dataBase64.length, LARGE_B64_BYTES);
  });

  await runSlowReaderCase('deadline', 500, async ({ client1, firstRes, firstResClosed }) => {
    await withTimeout(firstResClosed, 5000, 'deadline res close');
    assert.equal(firstRes.destroyed, true);
    client1.destroy();
  });

  await runSlowReaderCase('disconnect', 10_000, async ({ client1, firstResClosed }) => {
    client1.destroy();
    await withTimeout(firstResClosed, 5000, 'disconnect res close');
  });
});

test('png lossless defaults to true when omitted and rejects explicit lossless false with 400', async (t) => {
  const srv = await startServer({ host: '127.0.0.1', port: 0 });
  t.after(() => srv.close());

  const png = await makeSyntheticPng(16, 16);
  const imageBase64 = png.toString('base64');

  const optDefault = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64, options: { format: 'png' } }));
  assert.equal(optDefault.status, 200);
  assert.equal(optDefault.json.format, 'png');
  assert.equal(optDefault.json.lossless, true);
  await assertEncodedFormat(Buffer.from(optDefault.json.dataBase64, 'base64'), 'png');

  const optFalse = await postRaw(`${srv.url}/v1/optimize`, JSON.stringify({ imageBase64, options: { format: 'png', lossless: false } }));
  assert.equal(optFalse.status, 400);
  assert.equal(optFalse.json.error.code, 'INVALID_OPTIONS');

  const varsDefault = await postRaw(`${srv.url}/v1/variants`, JSON.stringify({ imageBase64, widths: [16], options: { format: 'png' } }));
  assert.equal(varsDefault.status, 200);
  assert.equal(varsDefault.json.variants[0].format, 'png');
  assert.equal(varsDefault.json.variants[0].lossless, true);
  await assertEncodedFormat(Buffer.from(varsDefault.json.variants[0].dataBase64, 'base64'), 'png');

  const varsFalse = await postRaw(`${srv.url}/v1/variants`, JSON.stringify({ imageBase64, widths: [16], options: { format: 'png', lossless: false } }));
  assert.equal(varsFalse.status, 400);
  assert.equal(varsFalse.json.error.code, 'INVALID_OPTIONS');
});
