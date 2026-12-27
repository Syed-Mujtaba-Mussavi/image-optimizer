import { constants as fsConstants } from 'node:fs';
import { open, writeFile, mkdir } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

export const DEFAULT_ORIGIN = 'http://127.0.0.1:8080';
export const MAX_INPUT_BYTES = 16 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 30_000;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const FORMAT_RE = /^[a-z0-9]{1,16}$/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const REMOTE_URI_RE = /^\s*(?:[a-z][a-z0-9+.-]*:\/\/|(?:data|blob|file):)/i;

export function parseLocalOrigin(origin = DEFAULT_ORIGIN) {
  if (typeof origin !== 'string' || origin.length === 0 || /\s/.test(origin)) {
    throw new Error('Invalid origin URL');
  }
  const url = new URL(origin);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported scheme: ${url.protocol}`);
  }
  if (url.username || url.password || origin.includes('@')) {
    throw new Error('Origin must not contain credentials');
  }
  if (url.search || url.hash || origin.includes('?') || origin.includes('#') || (url.pathname !== '' && url.pathname !== '/')) {
    throw new Error('Origin must not contain path, query, or fragment');
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error(`Non-loopback origin rejected: ${url.hostname}`);
  }
  return url.origin;
}

function getBearerToken() {
  const token = process.env.BEARER_TOKEN;
  if (!token) return null;
  if (/\s/.test(token)) {
    throw new Error('BEARER_TOKEN must not contain whitespace');
  }
  return token;
}

function normalizeFormat(fmt) {
  const low = fmt.trim().toLowerCase();
  return low === 'jpg' ? 'jpeg' : low;
}

function validateOutputItem(item, options = {}) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('Invalid response item');
  }
  if (
    typeof item.dataBase64 !== 'string' ||
    item.dataBase64.length === 0 ||
    item.dataBase64.length > MAX_RESPONSE_BYTES ||
    item.dataBase64.length % 4 !== 0 ||
    !BASE64_RE.test(item.dataBase64)
  ) {
    throw new Error('Missing or invalid dataBase64');
  }
  const data = Buffer.from(item.dataBase64, 'base64');
  if (data.length === 0 || data.length > MAX_RESPONSE_BYTES || data.toString('base64') !== item.dataBase64) {
    throw new Error('Invalid dataBase64 encoding or size');
  }
  if (!Number.isInteger(item.width) || item.width <= 0 || !Number.isInteger(item.height) || item.height <= 0) {
    throw new Error('Invalid image dimensions in response');
  }
  if (item.requestedWidth !== undefined && item.requestedWidth !== null && (!Number.isInteger(item.requestedWidth) || item.requestedWidth <= 0)) {
    throw new Error('Invalid requestedWidth in response');
  }
  if (typeof item.format !== 'string' || !FORMAT_RE.test(item.format)) {
    throw new Error('Missing or invalid format in response');
  }
  const optedFormat = typeof options?.format === 'string' ? options.format.trim() : '';
  if (optedFormat && optedFormat.toLowerCase() !== 'auto' && normalizeFormat(item.format) !== normalizeFormat(optedFormat)) {
    throw new Error(`Response format ${item.format} does not match requested format ${optedFormat}`);
  }
  const actualSsim = item.actualSsim !== undefined ? item.actualSsim : item.ssim;
  if (typeof actualSsim !== 'number' || !Number.isFinite(actualSsim) || actualSsim < 0 || actualSsim > 1) {
    throw new Error('Invalid actualSsim metadata in response');
  }
  if (item.targetSsim !== undefined && item.targetSsim !== null) {
    if (typeof item.targetSsim !== 'number' || !Number.isFinite(item.targetSsim) || item.targetSsim < 0 || item.targetSsim > 1) {
      throw new Error('Invalid targetSsim metadata in response');
    }
  }
  if (item.thresholdMet !== undefined && item.thresholdMet !== null && typeof item.thresholdMet !== 'boolean') {
    throw new Error('Invalid thresholdMet metadata in response');
  }
  if (item.sizeTargetMet !== undefined && item.sizeTargetMet !== null && typeof item.sizeTargetMet !== 'boolean') {
    throw new Error('Invalid sizeTargetMet metadata in response');
  }
  if (options?.strict === true) {
    if (item.thresholdMet === false) {
      throw new Error(`Strict SSIM target missed (actualSsim=${actualSsim})`);
    }
    if (item.sizeTargetMet === false) {
      throw new Error('Strict size target missed');
    }
    if (typeof options.minSsim === 'number' && actualSsim < options.minSsim) {
      throw new Error(`Strict actualSsim ${actualSsim} below requested minSsim ${options.minSsim}`);
    }
    if (typeof item.targetSsim === 'number' && actualSsim < item.targetSsim) {
      throw new Error(`Strict actualSsim ${actualSsim} below targetSsim ${item.targetSsim}`);
    }
  }
  return { ...item, actualSsim, data };
}

function readBoundedResponse(res, req) {
  return new Promise((resolve, reject) => {
    const lenHeader = res.headers['content-length'];
    const rawLen = Array.isArray(lenHeader) ? lenHeader[0] : lenHeader;
    if (rawLen !== undefined && Number(rawLen) > MAX_RESPONSE_BYTES) {
      const err = new Error(`Response exceeds MAX_RESPONSE_BYTES (${MAX_RESPONSE_BYTES})`);
      res.destroy();
      req.destroy();
      reject(err);
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    res.on('error', fail);
    res.on('aborted', () => fail(new Error('Response aborted')));
    res.on('close', () => {
      if (!settled && !res.complete) {
        fail(new Error('Response closed prematurely'));
      }
    });
    res.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_RESPONSE_BYTES) {
        settled = true;
        const err = new Error(`Response exceeds MAX_RESPONSE_BYTES (${MAX_RESPONSE_BYTES})`);
        res.destroy();
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    res.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
  });
}

async function postJson(origin, route, bodyObj, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('timeoutMs must be a finite positive number');
  }
  const base = parseLocalOrigin(origin);
  const url = new URL(`${base}${route}`);
  const transport = url.protocol === 'https:' ? https : http;
  const token = getBearerToken();
  const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
  const headers = {
    'content-type': 'application/json',
    'content-length': String(payload.length),
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  const { status, raw } = await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = transport.request(
      url,
      {
        method: 'POST',
        headers,
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          res.destroy();
          req.destroy();
          fail(new Error(`Redirects are disabled (HTTP ${statusCode})`));
          return;
        }
        readBoundedResponse(res, req).then(
          (buf) => {
            if (settled) return;
            settled = true;
            resolve({ status: statusCode, raw: buf });
          },
          fail,
        );
      },
    );
    req.on('error', fail);
    req.end(payload);
  });
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Error(`HTTP ${status}: invalid JSON response`);
  }
  if (status < 200 || status >= 300) {
    const msg = parsed?.error?.message || `HTTP ${status}`;
    const code = parsed?.error?.code ? `${parsed.error.code}: ` : '';
    throw new Error(`${code}${msg}`);
  }
  return parsed;
}

export async function readLocalImageBytes(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0') || REMOTE_URI_RE.test(filePath)) {
    throw new Error('Only local file paths are allowed');
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  const fh = await open(filePath, flags);
  try {
    const info = await fh.stat();
    if (!info.isFile()) {
      throw new Error('Input path is not a regular file');
    }
    if (info.size === 0 || info.size > MAX_INPUT_BYTES) {
      throw new Error(`Input file size ${info.size} out of bounds (1..${MAX_INPUT_BYTES})`);
    }
    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(info.size, 1), 65536);
    while (true) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await fh.read(buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_INPUT_BYTES) {
        throw new Error(`Input file size exceeds MAX_INPUT_BYTES (${MAX_INPUT_BYTES})`);
      }
      chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
    }
    if (total === 0) {
      throw new Error(`Input file size 0 out of bounds (1..${MAX_INPUT_BYTES})`);
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
  } finally {
    await fh.close();
  }
}

function snapshotOptions(options) {
  const opts = options ?? {};
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new Error('options must be an object');
  }
  return { ...opts };
}

function wireOptions(opts) {
  if (!Object.hasOwn(opts, 'strict')) return opts;
  const { strict: _strict, ...rest } = opts;
  return rest;
}

export async function optimize(inputBytes, options = {}, { origin = DEFAULT_ORIGIN, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const opts = snapshotOptions(options);
  const buf = Buffer.isBuffer(inputBytes) ? inputBytes : Buffer.from(inputBytes);
  if (buf.length === 0 || buf.length > MAX_INPUT_BYTES) {
    throw new Error(`Input size ${buf.length} out of bounds (1..${MAX_INPUT_BYTES})`);
  }
  const res = await postJson(origin, '/v1/optimize', { imageBase64: buf.toString('base64'), options: wireOptions(opts) }, timeoutMs);
  return validateOutputItem(res, opts);
}

export async function variants(inputBytes, widths, options = {}, { origin = DEFAULT_ORIGIN, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const opts = snapshotOptions(options);
  const buf = Buffer.isBuffer(inputBytes) ? inputBytes : Buffer.from(inputBytes);
  if (buf.length === 0 || buf.length > MAX_INPUT_BYTES) {
    throw new Error(`Input size ${buf.length} out of bounds (1..${MAX_INPUT_BYTES})`);
  }
  if (!Array.isArray(widths) || widths.length === 0 || !widths.every((w) => Number.isInteger(w) && w > 0)) {
    throw new Error('widths must be a non-empty array of positive integers');
  }
  const res = await postJson(origin, '/v1/variants', { imageBase64: buf.toString('base64'), widths, options: wireOptions(opts) }, timeoutMs);
  if (!res || !Array.isArray(res.variants)) {
    throw new Error('Missing variants array in response');
  }
  return res.variants.map((v) => validateOutputItem(v, opts));
}

function summarizeItem(item) {
  return {
    width: item.width,
    height: item.height,
    format: item.format,
    actualSsim: item.actualSsim,
    targetSsim: item.targetSsim,
    thresholdMet: item.thresholdMet,
    sizeTargetMet: item.sizeTargetMet,
  };
}

async function runCli() {
  const [cmd, inputPath, arg2, arg3, arg4] = process.argv.slice(2);
  if (cmd === 'optimize' && inputPath && arg2) {
    const options = arg3 ? JSON.parse(arg3) : {};
    const bytes = await readLocalImageBytes(inputPath);
    const result = await optimize(bytes, options, { origin: process.env.SERVICE_ORIGIN || DEFAULT_ORIGIN });
    await writeFile(arg2, result.data, { flag: 'wx' });
    console.log(JSON.stringify(summarizeItem(result)));
    return;
  }
  if (cmd === 'variants' && inputPath && arg2 && arg3) {
    const widths = JSON.parse(arg2);
    if (!Array.isArray(widths) || widths.length === 0 || !widths.every((w) => Number.isInteger(w) && w > 0)) {
      throw new Error('widths must be a non-empty array of positive integers');
    }
    if (new Set(widths).size !== widths.length) {
      throw new Error('Duplicate widths are not allowed in CLI variants');
    }
    const options = arg4 ? JSON.parse(arg4) : {};
    const bytes = await readLocalImageBytes(inputPath);
    const items = await variants(bytes, widths, options, { origin: process.env.SERVICE_ORIGIN || DEFAULT_ORIGIN });
    const outFiles = items.map((item) => path.join(arg3, `${item.requestedWidth ?? item.width}.${item.format}`));
    if (new Set(outFiles).size !== outFiles.length) {
      throw new Error('Duplicate output filenames in CLI variants');
    }
    await mkdir(arg3, { recursive: true });
    for (let i = 0; i < items.length; i += 1) {
      await writeFile(outFiles[i], items[i].data, { flag: 'wx' });
    }
    console.log(JSON.stringify(items.map(summarizeItem)));
    return;
  }
  console.error('Usage: client.mjs <optimize input out [optionsJson] | variants input widthsJson outDir [optionsJson]>');
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
