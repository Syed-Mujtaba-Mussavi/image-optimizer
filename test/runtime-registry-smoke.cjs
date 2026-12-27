'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode' || arg === '--platform' || arg === '--arch') {
      const value = argv[i + 1];
      assert(value && !value.startsWith('--'), `Missing value for ${arg}`);
      parsed[arg.slice(2)] = value;
      i += 1;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return parsed;
}

function collectNodeFiles(rootDir) {
  const found = [];
  if (!fs.existsSync(rootDir)) {
    return found;
  }
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.node')) {
        found.push(fullPath);
      }
    }
  }
  return found;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = args.mode || process.env.EXPECT_MODE || 'native';
  const expectedPlatform = args.platform || process.env.EXPECT_PLATFORM || process.platform;
  const expectedArch = args.arch || process.env.EXPECT_ARCH || process.arch;

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  assert.strictEqual(nodeMajor, 24, `Expected Node.js major version 24, got ${process.versions.node}`);
  assert(mode === 'native' || mode === 'wasm', `Unsupported mode: ${mode}`);
  assert.strictEqual(process.platform, expectedPlatform, `Expected platform ${expectedPlatform}, got ${process.platform}`);
  assert.strictEqual(process.arch, expectedArch, `Expected arch ${expectedArch}, got ${process.arch}`);

  const cwdPkg = path.join(process.cwd(), 'package.json');
  assert(fs.existsSync(cwdPkg), `Expected disposable package.json in cwd: ${cwdPkg}`);
  const localRequire = createRequire(cwdPkg);

  const sharpPkgPath = path.join(process.cwd(), 'node_modules', 'sharp', 'package.json');
  const optPkgPath = localRequire.resolve('image-optimizer-ssim/package.json');
  const sharpPkg = JSON.parse(fs.readFileSync(sharpPkgPath, 'utf8'));
  const optPkg = JSON.parse(fs.readFileSync(optPkgPath, 'utf8'));

  assert.strictEqual(sharpPkg.version, '0.35.6', `Expected sharp 0.35.6, got ${sharpPkg.version}`);
  assert.strictEqual(optPkg.version, '0.4.0', `Expected image-optimizer-ssim 0.4.0, got ${optPkg.version}`);
  assert(
    !fs.existsSync(path.join(path.dirname(optPkgPath), 'node_modules', 'sharp')),
    'Unexpected nested sharp installation inside image-optimizer-ssim'
  );

  const sharp = localRequire('sharp');
  const opt = localRequire('image-optimizer-ssim');

  const input = await sharp({
    create: {
      width: 128,
      height: 128,
      channels: 3,
      background: { r: 180, g: 70, b: 20 }
    }
  }).png().toBuffer();

  const out = await opt.optimize(input, {
    width: 64,
    minSsim: 0.98,
    onThresholdFailure: 'throw'
  });
  assert(out.width === 64 && out.thresholdMet && out.actualSsim >= 0.98, 'optimize() assertion failed');

  const variants = await opt.variants(input, [32, 64]);
  assert.deepEqual(variants.map((x) => x.width), [32, 64]);

  const nodeModulesDir = path.join(process.cwd(), 'node_modules');
  const installedNodeFiles = collectNodeFiles(nodeModulesDir);
  const loadedNodeModules = Object.keys(require.cache).filter((id) => id.endsWith('.node'));
  const sharedNodeObjects = (
    typeof process.report?.getReport === 'function'
      ? (process.report.getReport().sharedObjects || []).filter((s) => s.endsWith('.node'))
      : []
  );

  if (mode === 'native') {
    const platformArchTag = `${process.platform}-${process.arch}`;
    assert.strictEqual(
      sharp.versions?.emscripten,
      undefined,
      `Did not expect sharp.versions.emscripten in native mode, got ${sharp.versions?.emscripten}`
    );
    assert(installedNodeFiles.length > 0, 'Expected native .node files in node_modules');
    assert(loadedNodeModules.length > 0, 'Expected native .node modules loaded in require.cache');
    assert(
      loadedNodeModules.some((m) => m.includes(platformArchTag)),
      `Expected loaded .node module for ${platformArchTag}, got: ${loadedNodeModules.join(', ')}`
    );
    assert(
      fs.existsSync(path.join(nodeModulesDir, '@img', `sharp-${platformArchTag}`)),
      `Expected @img/sharp-${platformArchTag} in node_modules`
    );
    assert(
      !Object.keys(require.cache).some((m) => m.includes('sharp-wasm32')),
      'Did not expect sharp-wasm32 in native mode'
    );
  } else {
    assert(
      Boolean(sharp.versions && sharp.versions.emscripten),
      'Expected sharp.versions.emscripten to be truthy in wasm mode'
    );
    const imgDir = path.join(nodeModulesDir, '@img');
    const nativeImgModules = fs.existsSync(imgDir)
      ? fs.readdirSync(imgDir).filter((name) => /^sharp-(?:linux|linuxmusl|darwin|win32|libvips)-/.test(name))
      : [];
    assert.strictEqual(
      nativeImgModules.length,
      0,
      `Expected zero native OS @img modules in wasm mode, found: ${nativeImgModules.join(', ')}`
    );
    assert.strictEqual(
      installedNodeFiles.length,
      0,
      `Expected zero .node files in node_modules for wasm mode, found: ${installedNodeFiles.join(', ')}`
    );
    assert.strictEqual(
      loadedNodeModules.length,
      0,
      `Expected zero loaded .node modules for wasm mode, found: ${loadedNodeModules.join(', ')}`
    );
    assert.strictEqual(
      sharedNodeObjects.length,
      0,
      `Expected zero .node sharedObjects for wasm mode, found: ${sharedNodeObjects.join(', ')}`
    );
    const wasmPkgPath = path.join(nodeModulesDir, '@img', 'sharp-wasm32', 'package.json');
    assert(fs.existsSync(wasmPkgPath), 'Expected @img/sharp-wasm32 installed for wasm mode');
    assert(
      Object.keys(require.cache).some((m) => m.includes('sharp-wasm32')),
      'Expected @img/sharp-wasm32 to be loaded in require.cache'
    );
  }

  const binRel = typeof optPkg.bin === 'string'
    ? optPkg.bin
    : (optPkg.bin && (optPkg.bin['image-optimizer-ssim'] || Object.values(optPkg.bin)[0]));
  assert(binRel, 'Missing bin entrypoint in image-optimizer-ssim/package.json');
  const cliEntry = path.resolve(path.dirname(optPkgPath), binRel);
  assert(fs.existsSync(cliEntry), `Missing CLI entrypoint: ${cliEntry}`);

  const cliTmpDir = fs.mkdtempSync(path.join(process.cwd(), 'img-opt-cli-smoke-'));
  let cliErr;
  try {
    const inputPath = path.join(cliTmpDir, 'input.png');
    const outputPath = path.join(cliTmpDir, 'output.webp');
    fs.writeFileSync(inputPath, input);

    const stdout = execFileSync(
      process.execPath,
      [cliEntry, inputPath, '--output', outputPath, '--width', '64', '--min-ssim', '0.98', '--on-threshold-failure', 'throw', '--json'],
      {
        encoding: 'utf8',
        timeout: 60000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );

    const cliJson = JSON.parse(stdout);
    assert(cliJson && typeof cliJson === 'object', 'Expected JSON object from CLI stdout');
    assert.strictEqual(cliJson.schemaVersion, 1, `Expected CLI schemaVersion === 1, got ${cliJson.schemaVersion}`);
    assert.strictEqual(cliJson.ok, true, `Expected CLI ok === true, got ${cliJson.ok}`);
    assert.strictEqual(cliJson.width, 64, `Expected CLI width === 64, got ${cliJson.width}`);
    assert.strictEqual(cliJson.thresholdMet, true, `Expected CLI thresholdMet === true, got ${cliJson.thresholdMet}`);
    assert(
      typeof cliJson.actualSsim === 'number' && cliJson.actualSsim >= 0.98,
      `Expected CLI actualSsim >= 0.98, got ${cliJson.actualSsim}`
    );

    assert(fs.existsSync(outputPath), 'Expected CLI output .webp file to exist');
    assert(fs.statSync(outputPath).size > 0, 'Expected CLI output .webp file to be non-empty');
    const outputMeta = await sharp(fs.readFileSync(outputPath)).metadata();
    assert.strictEqual(outputMeta.format, 'webp');
    assert.strictEqual(outputMeta.width, 64);
  } catch (err) {
    cliErr = err;
    throw err;
  } finally {
    try {
      fs.rmSync(cliTmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (cleanupErr) {
      if (cliErr) {
        console.error('Failed to clean up CLI temp dir after test failure:', cleanupErr);
      } else {
        throw cleanupErr;
      }
    }
  }

  process.stdout.write(
    JSON.stringify({
      ok: true,
      mode,
      platform: process.platform,
      arch: process.arch,
      sharpVersion: sharpPkg.version,
      optimizerVersion: optPkg.version,
      loadedNodeModulesCount: loadedNodeModules.length
    }) + '\n'
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
