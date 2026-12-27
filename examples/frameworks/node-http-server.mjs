import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { optimize, OptimizerError } from 'image-optimizer-ssim';

export const MAX_INPUT_BYTES = 16 * 1024 * 1024;

const ERROR_STATUS = {
  INVALID_INPUT: 400,
  INVALID_OPTIONS: 400,
  UNSUPPORTED_FORMAT: 415,
  LIMIT_EXCEEDED: 413,
  THRESHOLD_NOT_MET: 422,
  PROCESSING_FAILED: 500,
};

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        req.destroy();
        reject(new OptimizerError('LIMIT_EXCEEDED', `Request exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks, total));
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

export function createOptimizeServer() {
  return http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/optimize') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    const sendJson = (status, body, close = false) => {
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      const headers = { 'Content-Type': 'application/json' };
      if (close) headers.Connection = 'close';
      res.writeHead(status, headers);
      res.end(JSON.stringify(body));
    };

    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > MAX_INPUT_BYTES) {
      req.destroy();
      sendJson(413, { code: 'LIMIT_EXCEEDED', error: 'Payload too large' }, true);
      return;
    }

    try {
      const input = await readBody(req, MAX_INPUT_BYTES);
      const result = await optimize(input, {
        onThresholdFailure: 'throw',
        maxInputBytes: MAX_INPUT_BYTES,
      });

      res.writeHead(200, {
        'Content-Type': 'image/webp',
        'Content-Length': String(result.buffer.length),
        'X-Optimized-Quality': String(result.quality),
        'X-Optimized-Ssim': String(result.actualSsim),
      });
      res.end(result.buffer);
    } catch (err) {
      const status = err instanceof OptimizerError ? (ERROR_STATUS[err.code] ?? 500) : 500;
      const code = err instanceof OptimizerError ? err.code : 'INTERNAL_ERROR';
      const message = err instanceof OptimizerError ? err.message : 'Unexpected server error';
      sendJson(status, { code, error: message }, status === 413);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  createOptimizeServer().listen(port, '127.0.0.1', () => {
    console.log(`Node HTTP example listening on http://127.0.0.1:${port}/optimize`);
  });
}
