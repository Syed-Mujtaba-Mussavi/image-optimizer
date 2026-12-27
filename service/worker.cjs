'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function loadEngine() {
  const distPath = path.resolve(__dirname, '..', 'dist', 'index.js');
  try {
    return require(distPath);
  } catch (err) {
    if (err && err.code === 'ERR_REQUIRE_ESM') {
      const mod = await import(pathToFileURL(distPath).href);
      return mod.optimize ? mod : mod.default;
    }
    throw err;
  }
}

function serializeResult(item) {
  const { buffer, ...rest } = item;
  return {
    ...rest,
    dataBase64: Buffer.from(buffer).toString('base64'),
    thresholdMet: item.thresholdMet,
    sizeTargetMet: item.sizeTargetMet,
    compressionRatio: item.compressionRatio,
    inputFormat: item.inputFormat,
    durationMs: item.durationMs,
    evaluations: item.evaluations,
  };
}

function sendAndExit(payload, code) {
  if (typeof process.send === 'function' && process.connected) {
    try {
      process.send(payload, () => {
        process.exit(code);
      });
      return;
    } catch {
      // Fall through if IPC channel already closed.
    }
  }
  process.exit(code);
}

process.on('disconnect', () => {
  process.exit(1);
});

process.once('message', async (msg) => {
  try {
    if (!msg || typeof msg !== 'object') {
      sendAndExit({ ok: false, error: { code: 'INVALID_INPUT', message: 'Invalid IPC message' } }, 1);
      return;
    }

    const engine = await loadEngine();
    const inputBuffer = Buffer.from(msg.imageBase64, 'base64');
    const options = msg.options && typeof msg.options === 'object' ? msg.options : {};

    if (msg.type === 'optimize') {
      const result = await engine.optimize(inputBuffer, options);
      sendAndExit({ ok: true, result: serializeResult(result) }, 0);
      return;
    }

    if (msg.type === 'variants') {
      const result = await engine.variants(inputBuffer, msg.widths, options);
      sendAndExit({ ok: true, result: { variants: result.map(serializeResult) } }, 0);
      return;
    }

    sendAndExit({ ok: false, error: { code: 'INVALID_INPUT', message: 'Unsupported job type' } }, 1);
  } catch (err) {
    if (err && typeof err === 'object' && err.name === 'OptimizerError' && typeof err.code === 'string') {
      sendAndExit({ ok: false, error: { code: err.code, message: err.message } }, 0);
      return;
    }
    sendAndExit({ ok: false, error: { code: 'PROCESSING_FAILED', message: 'Image processing failed' } }, 1);
  }
});
