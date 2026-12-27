'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MINIMAL_FILES = [
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'service/Dockerfile',
  'service/server.cjs',
  'service/worker.cjs',
  'service/package.json',
  'service/package-lock.json',
];

const MINIMAL_DIRS = ['src'];

function copyMinimalContext(repoRoot, ctxDir) {
  for (const rel of MINIMAL_FILES) {
    const src = path.join(repoRoot, rel);
    assert.ok(fs.existsSync(src), `Missing required file: ${rel}`);
    const dest = path.join(ctxDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  for (const rel of MINIMAL_DIRS) {
    const src = path.join(repoRoot, rel);
    assert.ok(fs.existsSync(src), `Missing required directory: ${rel}`);
    const dest = path.join(ctxDir, rel);
    fs.cpSync(src, dest, { recursive: true });
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getContainerLogs(cid) {
  try {
    return execFileSync('docker', ['logs', cid], { encoding: 'utf8' });
  } catch (err) {
    return err && err.message ? err.message : String(err);
  }
}

async function waitForHealthz(cid) {
  const maxAttempts = 40;
  for (let i = 0; i < maxAttempts; i++) {
    const running = execFileSync(
      'docker',
      ['inspect', '--format', '{{.State.Running}}', cid],
      { encoding: 'utf8' }
    ).trim();
    if (running !== 'true') {
      throw new Error(`Container exited prematurely.\nLogs:\n${getContainerLogs(cid)}`);
    }
    const res = spawnSync(
      'docker',
      [
        'exec',
        cid,
        'node',
        '-e',
        "fetch('http://127.0.0.1:8080/healthz', { signal: AbortSignal.timeout(2000) }).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))",
      ],
      { stdio: 'ignore' }
    );
    if (res.status === 0) {
      return;
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for /healthz inside container.\nLogs:\n${getContainerLogs(cid)}`);
}

const IN_CONTAINER_SMOKE_SCRIPT = `
'use strict';
const assert = require('node:assert/strict');
const sharp = require('/app/node_modules/sharp');

async function buildSyntheticPng() {
  const width = 128;
  const height = 128;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      raw[i] = (x * 2) & 255;
      raw[i + 1] = (y * 2) & 255;
      raw[i + 2] = ((x + y) * 2) & 255;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

async function main() {
  const token = process.env.BEARER_TOKEN || '';
  assert.ok(token.length > 0, 'Missing BEARER_TOKEN in container test script');
  const pngBuf = await buildSyntheticPng();
  const imageBase64 = pngBuf.toString('base64');
  const formats = ['webp', 'jpeg', 'png', 'avif'];

  for (const fmt of formats) {
    const res = await fetch('http://127.0.0.1:8080/v1/optimize', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ imageBase64, options: { format: fmt, width: 32 } }),
      signal: AbortSignal.timeout(30000),
    });

    assert.equal(res.status, 200, 'Expected HTTP 200 for format ' + fmt + ', got ' + res.status);
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    assert.ok(ct.includes('application/json'), 'Expected application/json content-type for ' + fmt + ', got ' + ct);

    const payload = await res.json();
    assert.equal(typeof payload, 'object', 'Expected JSON object response for ' + fmt);
    assert.notEqual(payload, null, 'Expected non-null JSON response for ' + fmt);
    assert.equal(typeof payload.dataBase64, 'string', 'Missing dataBase64 string for ' + fmt);
    assert.ok(payload.dataBase64.length > 0, 'Empty dataBase64 string for ' + fmt);
    assert.equal(payload.format, fmt, 'Expected response format ' + fmt + ', got ' + payload.format);
    assert.equal(payload.width, 32, 'Expected response width 32 for ' + fmt + ', got ' + payload.width);
    assert.equal(typeof payload.actualSsim, 'number', 'Missing actualSsim number for ' + fmt);
    assert.ok(
      Number.isFinite(payload.actualSsim) && payload.actualSsim > 0 && payload.actualSsim <= 1,
      'Expected measured actualSsim in (0, 1] for ' + fmt + ', got ' + payload.actualSsim
    );

    const outBuf = Buffer.from(payload.dataBase64, 'base64');
    assert.ok(outBuf.length > 0, 'Empty decoded buffer for ' + fmt);
    const meta = await sharp(outBuf).metadata();
    assert.equal(meta.width, 32, 'Expected decoded metadata width 32 for ' + fmt + ', got ' + meta.width);
    assert.ok((meta.height || 0) > 0, 'Invalid decoded height for ' + fmt);
    if (fmt === 'avif') {
      assert.ok(meta.format === 'avif' || meta.format === 'heif', 'Expected avif/heif metadata format, got ' + meta.format);
    } else {
      assert.equal(meta.format, fmt, 'Expected metadata format ' + fmt + ', got ' + meta.format);
    }
    console.log(JSON.stringify({ format: fmt, sharpFormat: meta.format, bytes: outBuf.length, width: meta.width, height: meta.height, actualSsim: payload.actualSsim }));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;

async function main() {
  const repoRoot = path.resolve(__dirname, '..');
  const ctxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgopt-docker-ctx-'));
  const imageTag = `imgopt-local-service:test-${process.pid}-${Date.now()}`;
  const token = crypto.randomBytes(24).toString('hex');
  let cid = '';

  try {
    copyMinimalContext(repoRoot, ctxDir);
    execFileSync(
      'docker',
      ['build', '-f', path.join(ctxDir, 'service', 'Dockerfile'), '-t', imageTag, ctxDir],
      { stdio: 'inherit' }
    );

    cid = execFileSync(
      'docker',
      ['run', '-d', '--network', 'none', '-e', `BEARER_TOKEN=${token}`, imageTag],
      { encoding: 'utf8' }
    ).trim();
    assert.ok(cid.length > 0, 'docker run did not return a container ID');

    const netMode = execFileSync(
      'docker',
      ['inspect', '--format', '{{.HostConfig.NetworkMode}}', cid],
      { encoding: 'utf8' }
    ).trim();
    assert.equal(netMode, 'none', `Expected NetworkMode=none, got ${netMode}`);

    const uid = execFileSync('docker', ['exec', cid, 'id', '-u'], { encoding: 'utf8' }).trim();
    assert.equal(uid, '1000', `Expected container UID 1000, got ${uid}`);

    await waitForHealthz(cid);

    const smoke = spawnSync(
      'docker',
      ['exec', '-i', '-e', `BEARER_TOKEN=${token}`, cid, 'node', '-'],
      {
        input: IN_CONTAINER_SMOKE_SCRIPT,
        encoding: 'utf8',
        stdio: ['pipe', 'inherit', 'inherit'],
      }
    );
    if (smoke.status !== 0) {
      throw new Error(`In-container 4-format smoke failed with exit code ${smoke.status}.\nLogs:\n${getContainerLogs(cid)}`);
    }
  } finally {
    if (cid) {
      spawnSync('docker', ['rm', '-f', cid], { stdio: 'ignore' });
    }
    spawnSync('docker', ['rmi', '-f', imageTag], { stdio: 'ignore' });
    fs.rmSync(ctxDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
