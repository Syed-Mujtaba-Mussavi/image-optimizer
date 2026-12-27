import { EngineError, inspectJpegHeader, normalizeOptions, toUint8Array } from './contract.js';

let nextRequestId = 1;

export function optimizeInWorker(input, rawOptions = {}) {
  const options = normalizeOptions(rawOptions);
  const sourceBytes = toUint8Array(input);
  inspectJpegHeader(sourceBytes, options);

  const transferCopy = sourceBytes.slice();
  const requestId = nextRequestId++;
  const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });

  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      worker.terminate();
      reject(
        new EngineError('TIMEOUT', `Worker timed out after ${options.timeoutMs}ms`, {
          timeoutMs: options.timeoutMs,
        })
      );
    }, options.timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      worker.terminate();
    };

    worker.addEventListener('message', (event) => {
      if (settled) {
        return;
      }
      const payload = event.data;
      if (!payload || payload.id !== requestId) {
        return;
      }
      settled = true;
      cleanup();
      if (payload.ok) {
        const { buffer, ...rest } = payload.result;
        resolve({
          ...rest,
          bytes: new Uint8Array(buffer),
        });
      } else {
        reject(
          new EngineError(
            payload.error?.code ?? 'WORKER_FAILURE',
            payload.error?.message ?? 'Worker optimization failed',
            payload.error?.details ?? undefined
          )
        );
      }
    });

    worker.addEventListener('error', (event) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new EngineError('WORKER_ERROR', event?.message || 'Worker execution error'));
    });

    worker.addEventListener('messageerror', () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new EngineError('WORKER_MESSAGE_ERROR', 'Worker message deserialization failed'));
    });

    worker.postMessage(
      { id: requestId, buffer: transferCopy.buffer, options },
      [transferCopy.buffer]
    );
  });
}
