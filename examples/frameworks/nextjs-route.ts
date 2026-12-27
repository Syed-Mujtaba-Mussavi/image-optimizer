// Isolated dependency: npm install next image-optimizer-ssim@0.4.0 sharp@0.35.6
// Place at app/api/optimize/route.ts in a Next.js App Router project.
import { optimize, OptimizerError, type OptimizerErrorCode } from 'image-optimizer-ssim';

// Sharp requires the Node.js runtime; Edge runtime is not supported.
export const runtime = 'nodejs';

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const ERROR_STATUS: Record<OptimizerErrorCode, number> = {
  INVALID_INPUT: 400,
  INVALID_OPTIONS: 400,
  UNSUPPORTED_FORMAT: 415,
  LIMIT_EXCEEDED: 413,
  THRESHOLD_NOT_MET: 422,
  PROCESSING_FAILED: 500,
};

async function readBoundedBody(request: Request, maxBytes: number): Promise<Buffer> {
  if (!request.body) {
    throw new OptimizerError('INVALID_INPUT', 'Request body is required');
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new OptimizerError('LIMIT_EXCEEDED', `Request exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request): Promise<Response> {
  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_INPUT_BYTES) {
    return Response.json({ code: 'LIMIT_EXCEEDED', error: 'Payload too large' }, { status: 413 });
  }

  try {
    const input = await readBoundedBody(request, MAX_INPUT_BYTES);
    const result = await optimize(input, {
      onThresholdFailure: 'throw',
      maxInputBytes: MAX_INPUT_BYTES,
    });

    return new Response(new Uint8Array(result.buffer), {
      status: 200,
      headers: {
        'Content-Type': 'image/webp',
        'X-Optimized-Quality': String(result.quality),
        'X-Optimized-Ssim': String(result.actualSsim),
      },
    });
  } catch (err) {
    if (err instanceof OptimizerError) {
      return Response.json({ code: err.code, error: err.message }, { status: ERROR_STATUS[err.code] ?? 500 });
    }
    return Response.json({ code: 'INTERNAL_ERROR', error: 'Unexpected server error' }, { status: 500 });
  }
}
