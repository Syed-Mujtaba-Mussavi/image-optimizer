import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright-core';

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.mjs', 'application/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
]);

const distDir = path.resolve(import.meta.dirname, '..', 'dist');
const chromePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';

function isAllowedLoopbackUrl(rawUrl, expectedPort) {
  if (rawUrl.startsWith('blob:') || rawUrl.startsWith('data:')) {
    return true;
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'http:' &&
    parsed.hostname === '127.0.0.1' &&
    parsed.port === String(expectedPort)
  );
}

async function startStaticServer(rootDir) {
  const indexStat = await fs.stat(path.join(rootDir, 'index.html')).catch(() => null);
  if (!indexStat?.isFile()) {
    throw new Error(`Missing built bundle at ${rootDir}; run "npm run build" first`);
  }

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }

    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = path.resolve(rootDir, relPath);
    if (!filePath.startsWith(rootDir + path.sep)) {
      res.writeHead(403).end();
      return;
    }

    try {
      const body = await fs.readFile(filePath);
      const mime = MIME_TYPES.get(path.extname(filePath).toLowerCase()) ?? 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': body.byteLength,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (err) {
      res.writeHead(err?.code === 'ENOENT' || err?.code === 'EISDIR' ? 404 : 500).end();
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind loopback static server');
  }
  return { server, port: address.port, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function run() {
  const { server, port, baseUrl } = await startStaticServer(distDir);
  let browser;
  let context;

  try {
    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      chromiumSandbox: true,
    });
    context = await browser.newContext();

    const blockedRequests = [];
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (isAllowedLoopbackUrl(url, port)) {
        return route.continue();
      }
      blockedRequests.push(url);
      return route.abort('blockedbyclient');
    });

    const page = await context.newPage();
    const pageErrors = [];
    const failedRequests = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('requestfailed', (req) => {
      failedRequests.push(`${req.url()} (${req.failure()?.errorText || 'failed'})`);
    });

    try {
      await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#smoke-output[data-smoke-ready="true"]', {
        state: 'attached',
        timeout: 30_000,
      });
    } catch (err) {
      const details = [
        blockedRequests.length > 0 ? `blocked: ${blockedRequests.join(', ')}` : null,
        failedRequests.length > 0 ? `failedRequests: ${failedRequests.join(', ')}` : null,
        pageErrors.length > 0 ? `pageErrors: ${pageErrors.join('; ')}` : null,
      ].filter(Boolean);
      if (details.length > 0) {
        throw new Error(`${err.message} [${details.join(' | ')}]`);
      }
      throw err;
    }

    const status = await page.getAttribute('[data-smoke-status]', 'data-smoke-status');
    const rawOutput = await page.textContent('#smoke-output');
    if (!rawOutput) {
      throw new Error('Missing #smoke-output payload');
    }

    const report = JSON.parse(rawOutput);
    if (blockedRequests.length > 0) {
      throw new Error(`Blocked non-loopback requests: ${blockedRequests.join(', ')}`);
    }
    if (failedRequests.length > 0) {
      throw new Error(`Failed requests: ${failedRequests.join(', ')}`);
    }
    if (pageErrors.length > 0) {
      throw new Error(`Page errors: ${pageErrors.join('; ')}`);
    }
    if (
      status !== 'passed' ||
      report.passed !== true ||
      report.total !== 7 ||
      report.passedCount !== 7 ||
      !Array.isArray(report.checks) ||
      report.checks.length !== 7 ||
      !report.checks.every((check) => check?.ok === true)
    ) {
      throw new Error(`Smoke test failed (status=${status}): ${rawOutput}`);
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await context?.close();
    await browser?.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
