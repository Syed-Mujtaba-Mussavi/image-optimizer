// Isolated dependency: npm install fastify image-optimizer-ssim@0.4.0 sharp@0.35.6
import Fastify from 'fastify';
import { optimize, OptimizerError } from 'image-optimizer-ssim';

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const ERROR_STATUS = {
  INVALID_INPUT: 400,
  INVALID_OPTIONS: 400,
  UNSUPPORTED_FORMAT: 415,
  LIMIT_EXCEEDED: 413,
  THRESHOLD_NOT_MET: 422,
  PROCESSING_FAILED: 500,
};

const fastify = Fastify({ bodyLimit: MAX_INPUT_BYTES });

fastify.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
  done(null, body);
});

fastify.post('/optimize', async (request, reply) => {
  try {
    const result = await optimize(request.body, {
      onThresholdFailure: 'throw',
      maxInputBytes: MAX_INPUT_BYTES,
    });
    return reply
      .code(200)
      .header('Content-Type', 'image/webp')
      .header('X-Optimized-Quality', String(result.quality))
      .header('X-Optimized-Ssim', String(result.actualSsim))
      .send(result.buffer);
  } catch (err) {
    if (err instanceof OptimizerError) {
      return reply.code(ERROR_STATUS[err.code] ?? 500).send({ code: err.code, error: err.message });
    }
    return reply.code(500).send({ code: 'INTERNAL_ERROR', error: 'Unexpected server error' });
  }
});

const port = Number(process.env.PORT || 3002);
fastify.listen({ port, host: '127.0.0.1' }, (err) => {
  if (err) {
    console.error(err);
    process.exit(1);
  }
  console.log(`Fastify example listening on http://127.0.0.1:${port}/optimize`);
});
