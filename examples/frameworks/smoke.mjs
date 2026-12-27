/**
 * Reproducible isolated consumer smoke check for examples/frameworks.
 *
 * Packs the local repository candidate with `npm pack`, installs it into a
 * temporary ESM consumer directory alongside exact framework dependencies
 * (without modifying root package dependencies), and runs:
 * - Node HTTP (`node-http.test.mjs`): 3/3 loopback tests
 * - Express 5.3.0 (`express-server.mjs`): loopback POST /optimize 200 WebP & 400 INVALID_INPUT
 * - Fastify 5.12.10 (`fastify-server.mjs`): loopback POST /optimize 200 WebP & 400 INVALID_INPUT
 * - NestJS 12.7.6 (`nestjs-controller.ts`): tsc compile + loopback POST /optimize 200 WebP & 400 INVALID_INPUT
 * - Next.js route (`nextjs-route.ts`): tsc compile + direct POST(Request) handler 200/400/413
 *   (Note: direct route handler check only; full Next.js runtime is NOT tested.)
 * - Electron (`electron-main.cjs`): UNTESTED (not executed in this harness or CI)
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const frameworksDir = path.dirname(__filename);
const repoRoot = path.resolve(frameworksDir, '..', '..');
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const MAX_INPUT_BYTES = 16 * 1024 * 1024;

const EXACT_CONSUMER_DEPS = {
  '@nestjs/common': '12.7.6',
  '@nestjs/core': '12.7.6',
  '@nestjs/platform-express': '12.7.6',
  '@types/node': '22.20.8',
  express: '5.3.0',
  fastify: '5.12.10',
  'reflect-metadata': '0.2.2',
  rxjs: '7.8.2',
  sharp: '0.35.6',
  typescript: '5.7.3',
};

function runSync(cmd, args, cwd, label) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw new Error(`${label} failed to spawn: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(
      `${label} failed with exit code ${res.status}\n--- stdout ---\n${res.stdout}\n--- stderr ---\n${res.stderr}`,
    );
  }
  return res;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate ephemeral port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }, 3000);
    forceTimer.unref();
    child.once('exit', () => {
      clearTimeout(forceTimer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function startServerProcess(entryRelPath, consumerDir, port, label) {
  return new Promise((resolve, reject) => {
    const expectedUrl = `http://127.0.0.1:${port}/optimize`;
    const child = spawn(process.execPath, [entryRelPath], {
      cwd: consumerDir,
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      void stopChild(child).finally(() => {
        reject(
          new Error(
            `${label} timed out waiting for ${expectedUrl}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`,
          ),
        );
      });
    }, 15000);

    const onExit = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(
        new Error(
          `${label} exited before ready (code=${code}, signal=${signal})\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`,
        ),
      );
    };

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(new Error(`${label} process error: ${err.message}`));
    });
    child.once('exit', onExit);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (!settled && stdout.includes(expectedUrl)) {
        settled = true;
        clearTimeout(timeout);
        child.removeListener('exit', onExit);
        resolve({ child, url: expectedUrl });
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
  });
}

async function assertWebpResponse(res, label) {
  assert.equal(res.status, 200, `${label}: expected status 200, got ${res.status}`);
  const contentType = res.headers.get('content-type') ?? '';
  assert.ok(
    contentType.startsWith('image/webp'),
    `${label}: expected image/webp Content-Type, got ${contentType}`,
  );
  const qualityHeader = res.headers.get('x-optimized-quality');
  const quality = qualityHeader === null ? NaN : Number(qualityHeader);
  assert.ok(
    Number.isFinite(quality) && quality > 0,
    `${label}: invalid X-Optimized-Quality header`,
  );
  const ssim = Number(res.headers.get('x-optimized-ssim'));
  assert.ok(Number.isFinite(ssim) && ssim >= 0.98, `${label}: expected SSIM >= 0.98, got ${ssim}`);

  const out = Buffer.from(await res.arrayBuffer());
  assert.equal(out.subarray(0, 4).toString('ascii'), 'RIFF', `${label}: missing RIFF header`);
  assert.equal(out.subarray(8, 12).toString('ascii'), 'WEBP', `${label}: missing WEBP header`);
}

async function assertInvalidInputResponse(res, label) {
  assert.equal(res.status, 400, `${label}: expected status 400, got ${res.status}`);
  const body = await res.json();
  assert.equal(body.code, 'INVALID_INPUT', `${label}: expected INVALID_INPUT, got ${body.code}`);
}

async function testLoopbackServer(label, entryRelPath, consumerDir, pngBuffer) {
  const port = await getFreePort();
  const { child, url } = await startServerProcess(entryRelPath, consumerDir, port, label);
  try {
    const okRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: pngBuffer,
      signal: AbortSignal.timeout(15000),
    });
    await assertWebpResponse(okRes, `${label} valid PNG`);

    const badRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('not-an-image'),
      signal: AbortSignal.timeout(15000),
    });
    await assertInvalidInputResponse(badRes, `${label} invalid input`);
  } finally {
    await stopChild(child);
  }
}

function writeTsConfig(consumerDir, filename, outDir, files, extraOptions = {}) {
  fs.writeFileSync(
    path.join(consumerDir, filename),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          outDir,
          strict: true,
          skipLibCheck: true,
          esModuleInterop: true,
          ...extraOptions,
        },
        files,
      },
      null,
      2,
    ),
  );
}

function writeSummary(lines) {
  const block = lines.join('\n');
  console.log(`\n${block}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${block}\n`);
  }
}

async function main() {
  const packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'io6h-ecosystem-pack.'));
  const consumerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'io6h-framework-smoke.'));

  try {
    console.log(`Packing local candidate from ${repoRoot}...`);
    runSync(npmCmd, ['pack', '--pack-destination', packDir], repoRoot, 'npm pack');
    const tgzName = fs.readdirSync(packDir).find((file) => file.endsWith('.tgz'));
    assert.ok(tgzName, 'npm pack did not produce a .tgz archive');
    const tgzPath = path.join(packDir, tgzName);

    const consumerPkg = {
      name: 'framework-smoke',
      version: '1.0.0',
      private: true,
      type: 'module',
      dependencies: {
        ...EXACT_CONSUMER_DEPS,
        'image-optimizer-ssim': `file:${tgzPath}`,
      },
    };
    fs.writeFileSync(path.join(consumerDir, 'package.json'), `${JSON.stringify(consumerPkg, null, 2)}\n`);

    console.log(`Installing isolated consumer dependencies in ${consumerDir}...`);
    runSync(npmCmd, ['install', '--no-audit', '--no-fund'], consumerDir, 'consumer npm install');

    for (const file of [
      'node-http-server.mjs',
      'node-http.test.mjs',
      'express-server.mjs',
      'fastify-server.mjs',
      'nestjs-controller.ts',
      'nextjs-route.ts',
    ]) {
      fs.copyFileSync(path.join(frameworksDir, file), path.join(consumerDir, file));
    }

    const requireFromConsumer = createRequire(path.join(consumerDir, 'package.json'));
    const sharp = requireFromConsumer('sharp');
    const pngBuffer = await sharp({
      create: { width: 128, height: 96, channels: 3, background: { r: 64, g: 128, b: 192 } },
    })
      .png()
      .toBuffer();

    console.log('Running Node HTTP tests (node-http.test.mjs)...');
    const nodeTestRes = runSync(
      process.execPath,
      ['--test', '--test-reporter=tap', 'node-http.test.mjs'],
      consumerDir,
      'Node HTTP tests',
    );
    assert.match(nodeTestRes.stdout, /^# tests 3$/m, 'Expected 3 Node HTTP tests');
    assert.match(nodeTestRes.stdout, /^# pass 3$/m, 'Expected 3/3 Node HTTP tests to pass');
    assert.match(nodeTestRes.stdout, /^# fail 0$/m, 'Expected 0 Node HTTP test failures');

    console.log('Running Express 5.3.0 loopback check...');
    await testLoopbackServer('Express 5.3.0', 'express-server.mjs', consumerDir, pngBuffer);

    console.log('Running Fastify 5.12.10 loopback check...');
    await testLoopbackServer('Fastify 5.12.10', 'fastify-server.mjs', consumerDir, pngBuffer);

    const tscEntry = path.join(consumerDir, 'node_modules', 'typescript', 'bin', 'tsc');

    console.log('Compiling and running NestJS 12.7.6 loopback check...');
    writeTsConfig(consumerDir, 'tsconfig.nestjs.json', './dist-nestjs', ['./nestjs-controller.ts'], {
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
    });
    runSync(process.execPath, [tscEntry, '-p', 'tsconfig.nestjs.json'], consumerDir, 'NestJS tsc');
    await testLoopbackServer('NestJS 12.7.6', path.join('dist-nestjs', 'nestjs-controller.js'), consumerDir, pngBuffer);

    console.log('Compiling and running Next.js route direct handler check (not full Next.js runtime)...');
    writeTsConfig(consumerDir, 'tsconfig.nextjs.json', './dist-nextjs', ['./nextjs-route.ts']);
    runSync(process.execPath, [tscEntry, '-p', 'tsconfig.nextjs.json'], consumerDir, 'Next.js route tsc');
    const { POST, runtime } = await import(
      pathToFileURL(path.join(consumerDir, 'dist-nextjs', 'nextjs-route.js')).href
    );
    assert.equal(runtime, 'nodejs', 'Next.js route must export nodejs runtime');

    const next200 = await POST(
      new Request('http://127.0.0.1/api/optimize', {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: pngBuffer,
      }),
    );
    await assertWebpResponse(next200, 'Next.js route direct 200');

    const next400 = await POST(
      new Request('http://127.0.0.1/api/optimize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: Buffer.from('not-an-image'),
      }),
    );
    await assertInvalidInputResponse(next400, 'Next.js route direct 400');

    const next413 = await POST(
      new Request('http://127.0.0.1/api/optimize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: Buffer.alloc(MAX_INPUT_BYTES + 1, 0x41),
      }),
    );
    assert.equal(next413.status, 413, `Next.js route direct 413: expected 413, got ${next413.status}`);
    const next413Body = await next413.json();
    assert.equal(
      next413Body.code,
      'LIMIT_EXCEEDED',
      `Next.js route direct 413: expected LIMIT_EXCEEDED, got ${next413Body.code}`,
    );

    writeSummary([
      '### Framework Examples Smoke Summary',
      `- Candidate package: \`${tgzName}\``,
      '- Node HTTP (`node-http.test.mjs`): PASS (`3/3`)',
      '- Express (`5.3.0`): PASS (loopback `200` WebP / `400` `INVALID_INPUT`)',
      '- Fastify (`5.12.10`): PASS (loopback `200` WebP / `400` `INVALID_INPUT`)',
      '- NestJS (`12.7.6`): PASS (`tsc` + loopback `200` WebP / `400` `INVALID_INPUT`)',
      '- Next.js route (`nextjs-route.ts`): PASS (`tsc` + direct `POST(Request)` `200`/`400`/`413`; **full Next.js runtime not tested**)',
      '- Electron (`electron-main.cjs`): **UNTESTED** (requires Electron runtime and ABI-matched native `sharp`)',
    ]);
  } finally {
    fs.rmSync(consumerDir, { recursive: true, force: true });
    fs.rmSync(packDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
