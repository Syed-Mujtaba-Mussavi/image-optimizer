// Isolated dependency: npm install express image-optimizer-ssim@0.4.0 sharp@0.35.6
import express from 'express';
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

const app = express();

app.post('/optimize', express.raw({ type: '*/*', limit: MAX_INPUT_BYTES }), async (req, res) => {
  try {
    const result = await optimize(req.body, {
      onThresholdFailure: 'throw',
      maxInputBytes: MAX_INPUT_BYTES,
    });
    res
      .status(200)
      .set({
        'Content-Type': 'image/webp',
        'X-Optimized-Quality': String(result.quality),
        'X-Optimized-Ssim': String(result.actualSsim),
      })
      .send(result.buffer);
  } catch (err) {
    if (err instanceof OptimizerError) {
      res.status(ERROR_STATUS[err.code] ?? 500).json({ code: err.code, error: err.message });
      return;
    }
    res.status(500).json({ code: 'INTERNAL_ERROR', error: 'Unexpected server error' });
  }
});

app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.too.large') {
    res.status(413).json({ code: 'LIMIT_EXCEEDED', error: 'Payload too large' });
    return;
  }
  res.status(400).json({ code: 'INVALID_INPUT', error: 'Invalid request body' });
});

const port = Number(process.env.PORT || 3001);
app.listen(port, '127.0.0.1', () => {
  console.log(`Express example listening on http://127.0.0.1:${port}/optimize`);
});
