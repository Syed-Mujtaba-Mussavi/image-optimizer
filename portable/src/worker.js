import { EngineError } from './contract.js';
import { optimizeImage } from './engine.js';

function serializeError(err) {
  if (err instanceof EngineError) {
    return {
      code: err.code,
      message: err.message,
      details: err.details ?? null,
    };
  }
  return {
    code: 'ENGINE_ERROR',
    message: err instanceof Error ? err.message : String(err),
    details: null,
  };
}

self.addEventListener('message', async (event) => {
  const { id, buffer, options } = event.data ?? {};
  try {
    const result = await optimizeImage(buffer, options);
    const outputBuffer = result.bytes.buffer.slice(
      result.bytes.byteOffset,
      result.bytes.byteOffset + result.bytes.byteLength
    );
    self.postMessage(
      {
        id,
        ok: true,
        result: {
          format: result.format,
          buffer: outputBuffer,
          byteLength: result.byteLength,
          quality: result.quality,
          width: result.width,
          height: result.height,
          sourceWidth: result.sourceWidth,
          sourceHeight: result.sourceHeight,
          actualSsim: result.actualSsim,
          thresholdMet: result.thresholdMet,
          sizeTargetMet: result.sizeTargetMet,
          selectionMode: result.selectionMode,
          candidatesEvaluated: result.candidatesEvaluated,
        },
      },
      [outputBuffer]
    );
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: serializeError(err),
    });
  }
});
