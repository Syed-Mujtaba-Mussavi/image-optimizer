import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { optimize, variants, parseLocalOrigin, readLocalImageBytes } from './js/client.mjs';

const require = createRequire(import.meta.url);
const sharp = require('sharp');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '..', 'server.cjs');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForHealth(origin) {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`${origin}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(500) });
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Ephemeral server did not become healthy in time');
}

async function runSyntheticChecks(png) {
  let mode = 'best_effort_honest';
  let redirectedHits = 0;
  let lastRequestOptions = null;
  const pngB64 = png.toString('base64');

  const synth = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (chunks.length > 0) {
        try {
          lastRequestOptions = JSON.parse(Buffer.concat(chunks).toString('utf8')).options ?? null;
        } catch {
          lastRequestOptions = null;
        }
      }
      if (req.url === '/redirected') {
        redirectedHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }
      if (req.url !== '/v1/optimize' && req.url !== '/v1/variants') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (mode === 'redirect') {
        const addr = synth.address();
        res.writeHead(302, { Location: `http://127.0.0.1:${addr.port}/redirected` });
        res.end();
        return;
      }
      if (mode === 'strict_422') {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'STRICT_TARGET_MISSED', message: 'Strict SSIM target missed' } }));
        return;
      }
      if (mode === 'strict_200_size_miss') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          dataBase64: pngB64,
          width: 64,
          height: 64,
          format: 'webp',
          actualSsim: 0.99,
          targetSsim: 0.95,
          thresholdMet: true,
          sizeTargetMet: false,
        }));
        return;
      }
      if (mode === 'format_mismatch') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          dataBase64: pngB64,
          width: 64,
          height: 64,
          format: 'png',
          actualSsim: 0.99,
          targetSsim: 0.9,
          thresholdMet: true,
          sizeTargetMet: true,
        }));
        return;
      }
      const item = {
        dataBase64: pngB64,
        width: 64,
        height: 64,
        format: 'webp',
        actualSsim: 0.85,
        targetSsim: 0.95,
        thresholdMet: false,
        sizeTargetMet: false,
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url === '/v1/variants' ? { variants: [{ requestedWidth: 32, ...item }] } : item));
    });
  });

  await new Promise((resolve) => synth.listen(0, '127.0.0.1', resolve));
  const synthOrigin = `http://127.0.0.1:${synth.address().port}`;
  try {
    mode = 'best_effort_honest';
    const honest = await optimize(png, { format: 'webp', minSsim: 0.95 }, { origin: synthOrigin });
    assert.equal(honest.actualSsim, 0.85);
    assert.equal(honest.targetSsim, 0.95);
    assert.equal(honest.thresholdMet, false);
    assert.equal(honest.sizeTargetMet, false);

    const honestFalse = await optimize(png, { format: 'webp', minSsim: 0.95, strict: false }, { origin: synthOrigin });
    assert.equal(honestFalse.thresholdMet, false);
    assert.equal(Object.hasOwn(lastRequestOptions, 'strict'), false);

    mode = 'strict_422';
    await assert.rejects(
      () => optimize(png, { format: 'webp', minSsim: 0.99, strict: true }, { origin: synthOrigin }),
      /STRICT_TARGET_MISSED/,
    );
    assert.equal(Object.hasOwn(lastRequestOptions, 'strict'), false);

    mode = 'strict_200_size_miss';
    await assert.rejects(
      () => optimize(png, { format: 'webp', minSsim: 0.95, strict: true }, { origin: synthOrigin }),
      /size target missed/i,
    );
    assert.equal(Object.hasOwn(lastRequestOptions, 'strict'), false);

    mode = 'format_mismatch';
    await assert.rejects(
      () => optimize(png, { format: 'webp' }, { origin: synthOrigin }),
      /does not match requested format/i,
    );

    mode = 'best_effort_honest';
    for (const [label, callFn] of [
      ['optimize', (opts) => optimize(png, opts, { origin: synthOrigin })],
      ['variants', (opts) => variants(png, [32], opts, { origin: synthOrigin })],
    ]) {
      const strictOpts = { format: 'webp', minSsim: 0.95, strict: true };
      const strictPending = callFn(strictOpts);
      strictOpts.strict = false;
      strictOpts.minSsim = 0.5;
      strictOpts.format = 'png';
      await assert.rejects(strictPending, /Strict SSIM target missed/i, `${label} should retain strict=true snapshot`);
      assert.equal(Object.hasOwn(lastRequestOptions, 'strict'), false);
      assert.equal(lastRequestOptions.format, 'webp');
      assert.equal(lastRequestOptions.minSsim, 0.95);

      const looseOpts = { format: 'webp', minSsim: 0.8, strict: false };
      const loosePending = callFn(looseOpts);
      looseOpts.strict = true;
      looseOpts.minSsim = 0.99;
      looseOpts.format = 'png';
      const looseRes = await loosePending;
      const item = Array.isArray(looseRes) ? looseRes[0] : looseRes;
      assert.equal(item.actualSsim, 0.85, `${label} should retain strict=false snapshot`);
      assert.equal(item.thresholdMet, false);
    }

    mode = 'redirect';
    await assert.rejects(() => optimize(png, { format: 'webp' }, { origin: synthOrigin }));
    assert.equal(redirectedHits, 0);
  } finally {
    await new Promise((resolve) => synth.close(resolve));
  }
}

async function runProxyBypassCheck(origin, png) {
  let proxyHits = 0;
  const proxySpy = http.createServer((req, res) => {
    proxyHits += 1;
    req.resume();
    res.writeHead(500);
    res.end('proxy should not be hit');
  });
  proxySpy.on('connect', (_req, socket) => {
    proxyHits += 1;
    socket.destroy();
  });

  await new Promise((resolve) => proxySpy.listen(0, '127.0.0.1', resolve));
  const proxyOrigin = `http://127.0.0.1:${proxySpy.address().port}`;
  try {
    const clientUrl = pathToFileURL(path.resolve(__dirname, 'js', 'client.mjs')).href;
    const script = [
      `import assert from 'node:assert/strict';`,
      `import { optimize } from ${JSON.stringify(clientUrl)};`,
      `const png = Buffer.from(process.env.TEST_PNG_B64, 'base64');`,
      `const res = await optimize(png, { format: 'webp', minSsim: 0.9 }, { origin: process.env.TEST_ORIGIN });`,
      `assert.equal(res.width, 64);`,
      `assert.equal(res.height, 64);`,
      `assert.equal(res.format, 'webp');`,
      `assert.ok(res.data.length > 0);`,
    ].join('\n');

    const result = await new Promise((resolve, reject) => {
      const sub = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: {
          ...process.env,
          NODE_USE_ENV_PROXY: '1',
          HTTP_PROXY: proxyOrigin,
          http_proxy: proxyOrigin,
          NO_PROXY: '',
          no_proxy: '',
          TEST_ORIGIN: origin,
          TEST_PNG_B64: png.toString('base64'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      sub.stderr.on('data', (chunk) => { stderr += chunk; });
      sub.once('error', reject);
      sub.once('close', (code, signal) => resolve({ code, signal, stderr }));
    });

    assert.equal(result.code, 0, `proxy-bypass subprocess failed (${result.code}/${result.signal}): ${result.stderr}`);
    assert.equal(proxyHits, 0, `expected 0 proxy hits, got ${proxyHits}`);
  } finally {
    await new Promise((resolve) => proxySpy.close(resolve));
  }
}

function runSubprocessBounded(cmd, args, { env = process.env, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const sub = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      sub.kill('SIGKILL');
    }, timeoutMs);
    sub.stdout.on('data', (chunk) => { stdout += chunk; });
    sub.stderr.on('data', (chunk) => { stderr += chunk; });
    sub.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sub.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

async function runFifoReadCheck() {
  if (process.platform === 'win32') return;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'imgopt-js-fifo-'));
  const fifoPath = path.join(tmpDir, 'input.fifo');
  try {
    const mk = await runSubprocessBounded('mkfifo', [fifoPath]);
    assert.equal(mk.timedOut, false);
    assert.equal(mk.code, 0, `mkfifo failed: ${mk.stderr}`);
    const clientUrl = pathToFileURL(path.resolve(__dirname, 'js', 'client.mjs')).href;
    const script = [
      `import { readLocalImageBytes } from ${JSON.stringify(clientUrl)};`,
      `await readLocalImageBytes(process.env.TEST_FIFO_PATH);`,
    ].join('\n');
    const res = await runSubprocessBounded(
      process.execPath,
      ['--input-type=module', '-e', script],
      { env: { ...process.env, TEST_FIFO_PATH: fifoPath }, timeoutMs: 5000 },
    );
    assert.equal(res.timedOut, false, 'FIFO read hung instead of rejecting');
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /not a regular file/i);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function runCliDuplicateWidthCheck(origin, png) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'imgopt-js-cli-'));
  const inputPath = path.join(tmpDir, 'input.png');
  const outDir = path.join(tmpDir, 'dup-out');
  try {
    await writeFile(inputPath, png);
    const clientPath = path.resolve(__dirname, 'js', 'client.mjs');
    const res = await runSubprocessBounded(
      process.execPath,
      [clientPath, 'variants', inputPath, '[32,32]', outDir, '{"format":"webp"}'],
      { env: { ...process.env, SERVICE_ORIGIN: origin }, timeoutMs: 5000 },
    );
    assert.equal(res.timedOut, false);
    assert.notEqual(res.code, 0);
    assert.equal(existsSync(outDir), false, 'Output directory must not be created on duplicate CLI widths');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  assert.throws(() => parseLocalOrigin('http://example.com:8080'));
  assert.throws(() => parseLocalOrigin('http://user:pass@127.0.0.1:8080'));
  assert.throws(() => parseLocalOrigin('http://127.0.0.1:8080/path'));
  await assert.rejects(() => readLocalImageBytes('https://example.com/test.png'));
  await assert.rejects(() => readLocalImageBytes(__dirname));
  await runFifoReadCheck();

  const png = await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 120, b: 200 } },
  }).png().toBuffer();

  await runSyntheticChecks(png);

  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
    stdio: 'ignore',
  });
  try {
    await waitForHealth(origin);

    for (const strictOpt of [undefined, false, true]) {
      const optOpts = strictOpt === undefined
        ? { format: 'webp', minSsim: 0.9 }
        : { format: 'webp', minSsim: 0.9, strict: strictOpt };
      const opt = await optimize(png, optOpts, { origin });
      assert.equal(opt.width, 64);
      assert.equal(opt.height, 64);
      assert.equal(opt.format, 'webp');
      assert.ok(opt.data.length > 0);
      assert.ok(opt.actualSsim >= 0.9);

      const varOpts = strictOpt === undefined ? { format: 'webp' } : { format: 'webp', strict: strictOpt };
      const vars = await variants(png, [32, 48], varOpts, { origin });
      assert.equal(vars.length, 2);
      assert.deepEqual(vars.map((v) => v.requestedWidth), [32, 48]);
      for (const item of vars) {
        assert.equal(item.format, 'webp');
        assert.ok(item.data.length > 0);
      }
    }

    const dupVars = await variants(png, [32, 32], { format: 'webp' }, { origin });
    assert.equal(dupVars.length, 2);
    assert.deepEqual(dupVars.map((v) => v.requestedWidth), [32, 32]);

    await runCliDuplicateWidthCheck(origin, png);
    await runProxyBypassCheck(origin, png);
    console.log('js-smoke: ok');
  } finally {
    child.kill('SIGTERM');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
