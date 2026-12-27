'use strict';

const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');

const pkg = require('../package.json');

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_VARIANTS = 8;
const MAX_WIDTH = 16383;
const MAX_JSON_DEPTH = 32;
const DEFAULT_MAX_BODY_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const DEFAULT_BODY_TIMEOUT_MS = 30_000;
const DEFAULT_JOB_TIMEOUT_MS = 30_000;
const DEFAULT_RESPONSE_TIMEOUT_MS = 30_000;
const DEFAULT_KILL_GRACE_MS = 250;
const DEFAULT_MAX_CONCURRENT_JOBS = 2;
const DEFAULT_PORT = 8080;
const DEFAULT_HOST = '127.0.0.1';

const ALLOWED_FORMATS = new Set(['webp', 'jpeg', 'png', 'avif']);

const ALLOWED_OPTIMIZE_OPTIONS = new Set([
  'format',
  'width',
  'minSsim',
  'maxSsimDimension',
  'minQuality',
  'maxQuality',
  'step',
  'lossless',
  'onThresholdFailure',
  'maxOutputBytes',
]);

const ALLOWED_VARIANTS_OPTIONS = new Set([
  'format',
  'minSsim',
  'maxSsimDimension',
  'minQuality',
  'maxQuality',
  'step',
  'lossless',
  'onThresholdFailure',
  'maxOutputBytes',
]);

const LIMIT_OVERRIDE_KEYS = new Set([
  'maxInputBytes',
  'maxInputPixels',
  'maxVariants',
  'maxEvaluations',
]);

const ALLOWED_OPTIMIZE_TOP_KEYS = new Set(['imageBase64', 'options']);
const ALLOWED_VARIANTS_TOP_KEYS = new Set(['imageBase64', 'widths', 'options']);

const NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const HEX4_RE = /^[0-9a-fA-F]{4}$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.closeConnection = Boolean(extra.closeConnection);
    this.headers = extra.headers || null;
  }
}

function isLoopbackHost(host) {
  if (typeof host !== 'string' || !host) return false;
  if (host === '127.0.0.1' || host === '::1' || host === 'localhost') return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  return Number(match[1]) <= 255 && Number(match[2]) <= 255 && Number(match[3]) <= 255;
}

function validateBearerToken(token) {
  if (token === undefined || token === null || token === '') return null;
  if (typeof token !== 'string' || token.trim() !== token || /\s/.test(token) || !token.length) {
    throw new Error('BEARER_TOKEN must be a non-empty string without whitespace');
  }
  return token;
}

function sha256Digest(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function isAuthorized(req, expectedDigest) {
  if (!expectedDigest) return true;
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  if (!match) return false;
  return crypto.timingSafeEqual(sha256Digest(match[1]), expectedDigest);
}

/** Strict RFC 8259 JSON parser that rejects duplicate object keys at any depth. */
function parseStrictJson(text) {
  let pos = 0;
  const len = text.length;

  function skipWs() {
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) pos++;
      else break;
    }
  }

  function parseString() {
    const start = pos;
    pos++;
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x22) {
        pos++;
        return JSON.parse(text.slice(start, pos));
      }
      if (ch < 0x20) {
        throw new SyntaxError('Unescaped control character in JSON string');
      }
      if (ch === 0x5c) {
        pos++;
        if (pos >= len) throw new SyntaxError('Unterminated escape in JSON string');
        const esc = text[pos];
        if (esc === 'u') {
          const hex = text.slice(pos + 1, pos + 5);
          if (!HEX4_RE.test(hex)) throw new SyntaxError('Invalid unicode escape in JSON string');
          pos += 5;
        } else if ('"\\/bfnrt'.includes(esc)) {
          pos++;
        } else {
          throw new SyntaxError('Invalid escape sequence in JSON string');
        }
      } else {
        pos++;
      }
    }
    throw new SyntaxError('Unterminated JSON string');
  }

  function parseNumber() {
    NUMBER_RE.lastIndex = pos;
    const match = NUMBER_RE.exec(text);
    if (!match) throw new SyntaxError('Invalid JSON number');
    pos += match[0].length;
    const num = Number(match[0]);
    if (!Number.isFinite(num)) throw new SyntaxError('Non-finite JSON number');
    return num;
  }

  function parseArray(depth) {
    pos++;
    skipWs();
    const arr = [];
    if (pos < len && text[pos] === ']') {
      pos++;
      return arr;
    }
    while (true) {
      arr.push(parseValue(depth));
      skipWs();
      if (pos >= len) throw new SyntaxError('Unterminated JSON array');
      if (text[pos] === ']') {
        pos++;
        return arr;
      }
      if (text[pos] !== ',') throw new SyntaxError('Expected comma in JSON array');
      pos++;
    }
  }

  function parseObject(depth) {
    pos++;
    skipWs();
    const obj = {};
    if (pos < len && text[pos] === '}') {
      pos++;
      return obj;
    }
    while (true) {
      skipWs();
      if (pos >= len || text[pos] !== '"') throw new SyntaxError('Expected JSON object key');
      const key = parseString();
      if (Object.hasOwn(obj, key)) {
        throw new SyntaxError(`Duplicate JSON key: ${key}`);
      }
      skipWs();
      if (pos >= len || text[pos] !== ':') throw new SyntaxError('Expected colon after JSON key');
      pos++;
      const value = parseValue(depth);
      Object.defineProperty(obj, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      skipWs();
      if (pos >= len) throw new SyntaxError('Unterminated JSON object');
      if (text[pos] === '}') {
        pos++;
        return obj;
      }
      if (text[pos] !== ',') throw new SyntaxError('Expected comma in JSON object');
      pos++;
    }
  }

  function parseValue(depth) {
    if (depth > MAX_JSON_DEPTH) throw new SyntaxError('JSON nesting depth exceeded');
    skipWs();
    if (pos >= len) throw new SyntaxError('Unexpected end of JSON');
    const ch = text[pos];
    if (ch === '{') return parseObject(depth + 1);
    if (ch === '[') return parseArray(depth + 1);
    if (ch === '"') return parseString();
    if (ch === 't' && text.startsWith('true', pos)) {
      pos += 4;
      return true;
    }
    if (ch === 'f' && text.startsWith('false', pos)) {
      pos += 5;
      return false;
    }
    if (ch === 'n' && text.startsWith('null', pos)) {
      pos += 4;
      return null;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    throw new SyntaxError('Unexpected token in JSON');
  }

  const result = parseValue(0);
  skipWs();
  if (pos !== len) throw new SyntaxError('Unexpected trailing content after JSON');
  return result;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateStrictBase64(value) {
  if (typeof value !== 'string' || !value.length) {
    throw new HttpError(400, 'INVALID_INPUT', 'imageBase64 must be a non-empty string');
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || (value.startsWith('//') && !STRICT_BASE64_RE.test(value))) {
    throw new HttpError(400, 'INVALID_INPUT', 'URLs and data URIs are not allowed; provide raw base64');
  }
  if (value.length % 4 !== 0 || !STRICT_BASE64_RE.test(value)) {
    throw new HttpError(400, 'INVALID_INPUT', 'imageBase64 must be strict padded Base64 without whitespace');
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const decodedLength = (value.length / 4) * 3 - padding;
  if (decodedLength <= 0) {
    throw new HttpError(400, 'INVALID_INPUT', 'imageBase64 must decode to a non-empty payload');
  }
  if (decodedLength > MAX_INPUT_BYTES) {
    throw new HttpError(413, 'LIMIT_EXCEEDED', 'Input exceeds maxInputBytes');
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length !== decodedLength || decoded.toString('base64') !== value) {
    throw new HttpError(400, 'INVALID_INPUT', 'imageBase64 contains non-canonical Base64 encoding');
  }
}

function validateOptions(rawOptions, allowedSet) {
  if (!isPlainObject(rawOptions)) {
    throw new HttpError(400, 'INVALID_OPTIONS', 'Expected options to be an object');
  }
  const sanitized = {};
  for (const key of Object.keys(rawOptions)) {
    if (LIMIT_OVERRIDE_KEYS.has(key)) {
      throw new HttpError(400, 'INVALID_OPTIONS', `Caller limit overrides are not allowed: ${key}`);
    }
    if (!allowedSet.has(key)) {
      throw new HttpError(400, 'INVALID_OPTIONS', `Unknown or disallowed option: ${key}`);
    }
    sanitized[key] = rawOptions[key];
  }
  if (Object.hasOwn(sanitized, 'format')) {
    if (typeof sanitized.format !== 'string' || !ALLOWED_FORMATS.has(sanitized.format)) {
      throw new HttpError(400, 'INVALID_OPTIONS', 'format must be one of: webp, jpeg, png, avif');
    }
  }
  if (Object.hasOwn(sanitized, 'width')) {
    if (!Number.isSafeInteger(sanitized.width) || sanitized.width < 1 || sanitized.width > MAX_WIDTH) {
      throw new HttpError(400, 'INVALID_OPTIONS', `width must be an integer in 1..${MAX_WIDTH}`);
    }
  }
  if (Object.hasOwn(sanitized, 'maxOutputBytes')) {
    if (!Number.isSafeInteger(sanitized.maxOutputBytes) || sanitized.maxOutputBytes < 1) {
      throw new HttpError(400, 'INVALID_OPTIONS', 'maxOutputBytes must be a positive integer');
    }
  }
  return sanitized;
}

function validatePayload(jobType, payload) {
  if (!isPlainObject(payload)) {
    throw new HttpError(400, 'INVALID_INPUT', 'Request body must be a JSON object');
  }
  const allowedTop = jobType === 'optimize' ? ALLOWED_OPTIMIZE_TOP_KEYS : ALLOWED_VARIANTS_TOP_KEYS;
  for (const key of Object.keys(payload)) {
    if (!allowedTop.has(key)) {
      throw new HttpError(400, 'INVALID_INPUT', `Unknown field: ${key}`);
    }
  }
  validateStrictBase64(payload.imageBase64);

  const allowedOptions = jobType === 'optimize' ? ALLOWED_OPTIMIZE_OPTIONS : ALLOWED_VARIANTS_OPTIONS;
  const options = Object.hasOwn(payload, 'options') ? validateOptions(payload.options, allowedOptions) : {};

  if (jobType === 'optimize') {
    return { type: 'optimize', imageBase64: payload.imageBase64, options };
  }

  if (!Array.isArray(payload.widths) || !payload.widths.length) {
    throw new HttpError(400, 'INVALID_OPTIONS', 'Expected a non-empty array of widths');
  }
  if (payload.widths.length > MAX_VARIANTS) {
    throw new HttpError(413, 'LIMIT_EXCEEDED', 'Too many variants');
  }
  for (const w of payload.widths) {
    if (!Number.isSafeInteger(w) || w < 1 || w > MAX_WIDTH) {
      throw new HttpError(400, 'INVALID_OPTIONS', `width must be an integer in 1..${MAX_WIDTH}`);
    }
  }
  return { type: 'variants', imageBase64: payload.imageBase64, widths: payload.widths, options };
}

function mapEngineError(code, message) {
  switch (code) {
    case 'INVALID_INPUT':
    case 'INVALID_OPTIONS':
      return new HttpError(400, code, message);
    case 'LIMIT_EXCEEDED':
      return new HttpError(413, code, message);
    case 'UNSUPPORTED_FORMAT':
      return new HttpError(415, code, message);
    case 'THRESHOLD_NOT_MET':
      return new HttpError(422, code, message);
    case 'PROCESSING_FAILED':
    default:
      return new HttpError(500, 'PROCESSING_FAILED', message || 'Image processing failed');
  }
}

function readBoundedBody(req, maxBodyBytes, bodyTimeoutMs = DEFAULT_BODY_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const rawLength = req.headers['content-length'];
    if (rawLength !== undefined) {
      if (Array.isArray(rawLength) || !/^\d+$/.test(rawLength)) {
        reject(new HttpError(400, 'INVALID_INPUT', 'Invalid Content-Length header'));
        return;
      }
      const declaredLength = Number(rawLength);
      if (!Number.isSafeInteger(declaredLength)) {
        reject(new HttpError(400, 'INVALID_INPUT', 'Invalid Content-Length header'));
        return;
      }
      if (declaredLength > maxBodyBytes) {
        req.pause();
        reject(new HttpError(413, 'LIMIT_EXCEEDED', 'Request body exceeds limit', { closeConnection: true }));
        return;
      }
    }

    const chunks = [];
    let received = 0;
    let settled = false;
    let timer = null;

    function cleanup() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    }

    function onData(chunk) {
      if (settled) return;
      received += chunk.length;
      if (received > maxBodyBytes) {
        settled = true;
        chunks.length = 0;
        req.pause();
        cleanup();
        reject(new HttpError(413, 'LIMIT_EXCEEDED', 'Request body exceeds limit', { closeConnection: true }));
        return;
      }
      chunks.push(chunk);
    }

    function onEnd() {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, received));
    }

    function onError(err) {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(new HttpError(400, 'INVALID_INPUT', 'Failed to read request body'));
    }

    function onAborted() {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(new HttpError(400, 'INVALID_INPUT', 'Request aborted'));
    }

    function onClose() {
      if (!req.complete) onAborted();
    }

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      req.pause();
      cleanup();
      reject(new HttpError(408, 'REQUEST_TIMEOUT', 'Request body timed out', { closeConnection: true }));
    }, bodyTimeoutMs);

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

function parsePositiveInt(value, name) {
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return num;
}

function parsePort(value) {
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 0 || num > 65535) {
    throw new Error('PORT must be an integer in 0..65535');
  }
  return num;
}

function formatBoundedErrorBody(code, message, maxResponseBytes) {
  const safeCode = typeof code === 'string' && code ? code : 'INTERNAL_ERROR';
  const safeMessage = typeof message === 'string' ? message : String(message ?? '');
  const full = JSON.stringify({ error: { code: safeCode, message: safeMessage } });
  if (Buffer.byteLength(full, 'utf8') <= maxResponseBytes) {
    return full;
  }

  const emptyMessageBody = JSON.stringify({ error: { code: safeCode, message: '' } });
  if (Buffer.byteLength(emptyMessageBody, 'utf8') <= maxResponseBytes) {
    let lo = 0;
    let hi = Math.min(safeMessage.length, maxResponseBytes);
    let best = emptyMessageBody;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      let end = mid;
      if (end > 0 && end < safeMessage.length) {
        const prev = safeMessage.charCodeAt(end - 1);
        const curr = safeMessage.charCodeAt(end);
        if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
          end--;
        }
      }
      const candidateMsg = end < safeMessage.length ? `${safeMessage.slice(0, end)}...` : safeMessage.slice(0, end);
      const candidate = JSON.stringify({ error: { code: safeCode, message: candidateMsg } });
      if (Buffer.byteLength(candidate, 'utf8') <= maxResponseBytes) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  const codeOnlyBody = JSON.stringify({ error: { code: safeCode } });
  if (Buffer.byteLength(codeOnlyBody, 'utf8') <= maxResponseBytes) {
    return codeOnlyBody;
  }

  if (maxResponseBytes >= 12) {
    return '{"error":{}}';
  }
  if (maxResponseBytes >= 2) {
    return '{}';
  }
  return '';
}

function buildWorkerEnv() {
  const env = {};
  const allowList = ['PATH', 'LANG', 'LC_ALL', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'VIPS_CONCURRENCY'];
  for (const key of allowList) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function createServiceServer(options = {}) {
  const host = options.host ?? process.env.HOST ?? DEFAULT_HOST;
  const port = parsePort(options.port ?? process.env.PORT ?? DEFAULT_PORT);
  const rawToken = options.bearerToken !== undefined ? options.bearerToken : process.env.BEARER_TOKEN;
  const bearerToken = validateBearerToken(rawToken);
  if (!isLoopbackHost(host) && !bearerToken) {
    throw new Error('Non-loopback bind host requires an explicit BEARER_TOKEN');
  }
  const expectedDigest = bearerToken ? sha256Digest(bearerToken) : null;

  const maxBodyBytes = parsePositiveInt(options.maxBodyBytes ?? process.env.MAX_BODY_BYTES ?? DEFAULT_MAX_BODY_BYTES, 'MAX_BODY_BYTES');
  const maxResponseBytes = parsePositiveInt(options.maxResponseBytes ?? process.env.MAX_RESPONSE_BYTES ?? DEFAULT_MAX_RESPONSE_BYTES, 'MAX_RESPONSE_BYTES');
  const bodyTimeoutMs = parsePositiveInt(options.bodyTimeoutMs ?? process.env.BODY_TIMEOUT_MS ?? DEFAULT_BODY_TIMEOUT_MS, 'BODY_TIMEOUT_MS');
  const jobTimeoutMs = parsePositiveInt(options.jobTimeoutMs ?? process.env.JOB_TIMEOUT_MS ?? DEFAULT_JOB_TIMEOUT_MS, 'JOB_TIMEOUT_MS');
  const responseTimeoutMs = parsePositiveInt(options.responseTimeoutMs ?? process.env.RESPONSE_TIMEOUT_MS ?? DEFAULT_RESPONSE_TIMEOUT_MS, 'RESPONSE_TIMEOUT_MS');
  const killGraceMs = parsePositiveInt(options.killGraceMs ?? DEFAULT_KILL_GRACE_MS, 'killGraceMs');
  const maxConcurrentJobs = parsePositiveInt(options.maxConcurrentJobs ?? process.env.MAX_CONCURRENT_JOBS ?? DEFAULT_MAX_CONCURRENT_JOBS, 'MAX_CONCURRENT_JOBS');
  const workerPath = options.workerPath ?? path.join(__dirname, 'worker.cjs');

  function sendJson(req, res, status, payload, extra = {}) {
    if (res.writableEnded || res.destroyed || res.headersSent) return;
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    if (!extra.isBoundedError && Buffer.byteLength(body, 'utf8') > maxResponseBytes) {
      sendError(req, res, new HttpError(413, 'LIMIT_EXCEEDED', 'Response exceeds maxResponseBytes limit'));
      return;
    }
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body, 'utf8'),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extra.headers || {}),
    };
    if (extra.closeConnection) {
      headers.Connection = 'close';
    }
    res.writeHead(status, headers);
    res.end(body, () => {
      if (extra.closeConnection && !req.destroyed) {
        req.destroy();
      }
    });
  }

  function sendError(req, res, err) {
    const httpErr = err instanceof HttpError
      ? err
      : new HttpError(500, 'INTERNAL_ERROR', 'Internal server error');
    const body = formatBoundedErrorBody(httpErr.code, httpErr.message, maxResponseBytes);
    sendJson(req, res, httpErr.status, body, {
      closeConnection: httpErr.closeConnection,
      headers: httpErr.headers,
      isBoundedError: true,
    });
  }

  const activeJobs = new Set();
  let inFlightRequests = 0;
  let closing = false;
  let closePromise = null;

  function runWorkerJob(jobPayload, req, res) {
    if (closing) {
      return Promise.reject(new HttpError(503, 'SERVER_SHUTTING_DOWN', 'Server is shutting down'));
    }
    if (activeJobs.size >= maxConcurrentJobs) {
      return Promise.reject(new HttpError(503, 'SERVICE_UNAVAILABLE', 'Server is saturated; try again later', {
        headers: { 'Retry-After': '1' },
      }));
    }

    return new Promise((resolve, reject) => {
      const child = fork(workerPath, [], {
        execArgv: [],
        env: buildWorkerEnv(),
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });

      let settled = false;
      let jobCleaned = false;
      let deadlineTimer = null;
      let killTimer = null;

      function terminateChild() {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
        try {
          child.kill('SIGTERM');
        } catch {
          return;
        }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            killTimer = null;
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill('SIGKILL');
              } catch {
                // Child already exited.
              }
            }
          }, killGraceMs);
          killTimer.unref();
        }
      }

      let resolveExit;
      const exitPromise = new Promise((resExit) => {
        resolveExit = resExit;
      });

      const job = { kill: terminateChild, exitPromise };
      activeJobs.add(job);

      function cleanupJob() {
        if (jobCleaned) return;
        jobCleaned = true;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        activeJobs.delete(job);
        child.off('exit', onExit);
        resolveExit();
      }

      function settle(err, result) {
        if (settled) return;
        settled = true;
        if (deadlineTimer) {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
        }
        res.off('close', onResClose);
        req.off('aborted', onReqAborted);
        child.off('message', onMessage);
        if (err) {
          terminateChild();
          if (!child.pid) {
            cleanupJob();
          }
          reject(err);
        } else {
          resolve(result);
        }
      }

      function onResClose() {
        if (!res.writableEnded) {
          settle(new HttpError(499, 'CLIENT_CLOSED', 'Client disconnected'));
        }
      }

      function onReqAborted() {
        settle(new HttpError(499, 'CLIENT_CLOSED', 'Client aborted request'));
      }

      function onMessage(msg) {
        if (!msg || typeof msg !== 'object') {
          settle(new HttpError(500, 'PROCESSING_FAILED', 'Invalid worker response'));
          return;
        }
        if (msg.ok) {
          settle(null, msg.result);
        } else {
          const errInfo = msg.error && typeof msg.error === 'object' ? msg.error : {};
          settle(mapEngineError(errInfo.code, errInfo.message));
        }
      }

      function onChildError() {
        settle(new HttpError(500, 'PROCESSING_FAILED', 'Worker process failed'));
        if (!child.pid) {
          cleanupJob();
        }
      }

      function onExit() {
        child.off('error', onChildError);
        cleanupJob();
        settle(new HttpError(500, 'PROCESSING_FAILED', 'Worker exited unexpectedly'));
      }

      child.once('exit', onExit);

      child.on('message', onMessage);
      child.on('error', onChildError);
      res.on('close', onResClose);
      req.on('aborted', onReqAborted);

      deadlineTimer = setTimeout(() => {
        settle(new HttpError(504, 'TIMEOUT', 'Image optimization timed out'));
      }, jobTimeoutMs);

      try {
        child.send(jobPayload, (sendErr) => {
          if (sendErr) {
            settle(new HttpError(500, 'PROCESSING_FAILED', 'Failed to dispatch job to worker'));
          }
        });
      } catch {
        settle(new HttpError(500, 'PROCESSING_FAILED', 'Failed to dispatch job to worker'));
      }
    });
  }

  async function handleRequest(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      sendError(req, res, new HttpError(400, 'INVALID_INPUT', 'Malformed request URL'));
      return;
    }

    if (pathname === '/healthz') {
      if (req.method !== 'GET') {
        sendError(req, res, new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { headers: { Allow: 'GET' } }));
        return;
      }
      sendJson(req, res, 200, { status: 'ok' });
      return;
    }

    if (pathname === '/version') {
      if (req.method !== 'GET') {
        sendError(req, res, new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { headers: { Allow: 'GET' } }));
        return;
      }
      sendJson(req, res, 200, {
        name: pkg.name,
        version: pkg.version,
        apiVersion: 'v1',
      });
      return;
    }

    if (pathname !== '/v1/optimize' && pathname !== '/v1/variants') {
      sendError(req, res, new HttpError(404, 'NOT_FOUND', 'Not found'));
      return;
    }

    if (req.method !== 'POST') {
      sendError(req, res, new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { headers: { Allow: 'POST' } }));
      return;
    }

    if (!isAuthorized(req, expectedDigest)) {
      sendError(req, res, new HttpError(401, 'UNAUTHORIZED', 'Missing or invalid bearer token', {
        headers: { 'WWW-Authenticate': 'Bearer' },
      }));
      return;
    }

    const contentType = req.headers['content-type'];
    const mediaType = typeof contentType === 'string' ? contentType.split(';', 1)[0].trim().toLowerCase() : '';
    if (mediaType !== 'application/json') {
      sendError(req, res, new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json'));
      return;
    }

    if (closing) {
      sendError(req, res, new HttpError(503, 'SERVER_SHUTTING_DOWN', 'Server is shutting down'));
      return;
    }
    if (inFlightRequests >= maxConcurrentJobs) {
      sendError(req, res, new HttpError(503, 'SERVICE_UNAVAILABLE', 'Server is saturated; try again later', {
        closeConnection: true,
        headers: { 'Retry-After': '1' },
      }));
      return;
    }

    inFlightRequests++;
    let processingDone = false;
    let responseDone = Boolean(res.writableFinished || res.destroyed || res.closed);
    let slotReleased = false;
    let responseTimer = null;

    function clearResponseTracking() {
      if (responseTimer) {
        clearTimeout(responseTimer);
        responseTimer = null;
      }
      res.off('finish', onResponseDone);
      res.off('close', onResponseDone);
    }

    function tryReleaseSlot() {
      if (slotReleased || !processingDone || !responseDone) return;
      slotReleased = true;
      clearResponseTracking();
      inFlightRequests--;
    }

    function onResponseDone() {
      if (responseDone) return;
      responseDone = true;
      clearResponseTracking();
      tryReleaseSlot();
    }

    if (!responseDone) {
      res.once('finish', onResponseDone);
      res.once('close', onResponseDone);
    }

    try {
      let bodyBuffer;
      try {
        bodyBuffer = await readBoundedBody(req, maxBodyBytes, bodyTimeoutMs);
      } catch (err) {
        sendError(req, res, err);
        return;
      }

      let payload;
      try {
        const bodyText = new TextDecoder('utf-8', { fatal: true }).decode(bodyBuffer);
        payload = parseStrictJson(bodyText);
      } catch {
        sendError(req, res, new HttpError(400, 'INVALID_INPUT', 'Malformed or duplicate-key JSON body'));
        return;
      }

      let jobPayload;
      try {
        const jobType = pathname === '/v1/optimize' ? 'optimize' : 'variants';
        jobPayload = validatePayload(jobType, payload);
      } catch (err) {
        sendError(req, res, err);
        return;
      }

      try {
        const result = await runWorkerJob(jobPayload, req, res);
        const serialized = JSON.stringify(result);
        if (Buffer.byteLength(serialized, 'utf8') > maxResponseBytes) {
          sendError(req, res, new HttpError(413, 'LIMIT_EXCEEDED', 'Response exceeds maxResponseBytes limit'));
          return;
        }
        sendJson(req, res, 200, serialized);
      } catch (err) {
        if (err instanceof HttpError && err.status === 499) {
          if (!res.writableEnded && !res.destroyed) {
            res.destroy();
          }
          return;
        }
        sendError(req, res, err);
      }
    } finally {
      processingDone = true;
      if (res.writableFinished || res.destroyed || res.closed) {
        responseDone = true;
      }
      if (responseDone) {
        tryReleaseSlot();
      } else {
        responseTimer = setTimeout(() => {
          responseTimer = null;
          if (!res.destroyed) res.destroy();
          if (!req.destroyed) req.destroy();
          onResponseDone();
        }, responseTimeoutMs);
        if (typeof responseTimer.unref === 'function') responseTimer.unref();
      }
    }
  }

  const httpServer = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      sendError(req, res, err);
    });
  });
  httpServer.headersTimeout = Math.min(10_000, bodyTimeoutMs);
  httpServer.requestTimeout = bodyTimeoutMs;
  httpServer.keepAliveTimeout = 5_000;

  async function listen() {
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.off('error', onError);
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(port, host);
    });
    const addr = httpServer.address();
    const formattedHost = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address;
    return {
      host: addr.address,
      port: addr.port,
      url: `http://${formattedHost}:${addr.port}`,
    };
  }

  function close() {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      const serverClosed = new Promise((resolve) => {
        httpServer.close(() => resolve());
      });
      if (typeof httpServer.closeIdleConnections === 'function') {
        httpServer.closeIdleConnections();
      }
      const pendingExits = Array.from(activeJobs, (job) => {
        job.kill();
        return job.exitPromise;
      });
      await Promise.all(pendingExits);
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
      await serverClosed;
    })();
    return closePromise;
  }

  return {
    server: httpServer,
    listen,
    close,
    getActiveJobCount: () => activeJobs.size,
  };
}

async function startServer(options = {}) {
  const service = createServiceServer(options);
  const address = await service.listen();
  return { ...service, ...address };
}

if (require.main === module) {
  (async () => {
    const service = await startServer();
    process.stdout.write(`image-optimizer listening on ${service.url}\n`);

    let shuttingDown = false;
    async function shutdown(signal) {
      if (shuttingDown) return;
      shuttingDown = true;
      process.stdout.write(`Shutting down on ${signal}\n`);
      await service.close();
      process.exit(0);
    }

    process.on('SIGINT', () => { void shutdown('SIGINT'); });
    process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  })().catch((err) => {
    process.stderr.write(`${err && err.message ? err.message : 'Failed to start server'}\n`);
    process.exit(1);
  });
}

module.exports = {
  createServiceServer,
  startServer,
  parseStrictJson,
  validateStrictBase64,
  isLoopbackHost,
  MAX_INPUT_BYTES,
  MAX_VARIANTS,
};
