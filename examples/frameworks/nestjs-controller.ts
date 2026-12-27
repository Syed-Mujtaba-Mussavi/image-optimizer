// Isolated dependencies: npm install @nestjs/common @nestjs/core @nestjs/platform-express reflect-metadata rxjs image-optimizer-ssim@0.4.0 sharp@0.35.6
import 'reflect-metadata';
import type { IncomingMessage } from 'node:http';
import { Controller, Module, Post, Req, Res } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { optimize, OptimizerError, type OptimizerErrorCode } from 'image-optimizer-ssim';

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const ERROR_STATUS: Record<OptimizerErrorCode, number> = {
  INVALID_INPUT: 400,
  INVALID_OPTIONS: 400,
  UNSUPPORTED_FORMAT: 415,
  LIMIT_EXCEEDED: 413,
  THRESHOLD_NOT_MET: 422,
  PROCESSING_FAILED: 500,
};

function readLimitedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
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
    req.on('end', () => !aborted && resolve(Buffer.concat(chunks, total)));
    req.on('error', (err) => !aborted && reject(err));
  });
}

function sendJsonError(res: any, status: number, code: string, error: string, close = false): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  if (close) res.setHeader('Connection', 'close');
  res.status(status).json({ code, error });
}

@Controller('optimize')
export class OptimizeController {
  @Post()
  async handle(@Req() req: IncomingMessage, @Res() res: any) {
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > MAX_INPUT_BYTES) {
      req.destroy();
      sendJsonError(res, 413, 'LIMIT_EXCEEDED', 'Payload too large', true);
      return;
    }

    try {
      const input = await readLimitedBody(req, MAX_INPUT_BYTES);
      const result = await optimize(input, {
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
      const status = err instanceof OptimizerError ? (ERROR_STATUS[err.code] ?? 500) : 500;
      const code = err instanceof OptimizerError ? err.code : 'INTERNAL_ERROR';
      const message = err instanceof OptimizerError ? err.message : 'Unexpected server error';
      sendJsonError(res, status, code, message, status === 413);
    }
  }
}

@Module({ controllers: [OptimizeController] })
class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  const port = Number(process.env.PORT || 3003);
  await app.listen(port, '127.0.0.1');
  console.log(`NestJS example listening on http://127.0.0.1:${port}/optimize`);
}

void bootstrap();
