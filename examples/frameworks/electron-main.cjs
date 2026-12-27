// Isolated dependency: npm install electron image-optimizer-ssim@0.4.0 sharp@0.35.6
// Note: Electron is currently unverified in docs/ecosystem-compatibility.md.
// Handler-only main-process IPC sample (no BrowserWindow created here).
// Run Sharp/image-optimizer-ssim only in the Node.js main process, never in a renderer.
const { ipcMain } = require('electron');
const { optimize, OptimizerError } = require('image-optimizer-ssim');

const MAX_INPUT_BYTES = 16 * 1024 * 1024;

ipcMain.handle('image:optimize', async (_event, payload) => {
  if (!(payload instanceof Uint8Array)) {
    return { ok: false, code: 'INVALID_INPUT', error: 'Expected Uint8Array or Buffer payload' };
  }
  if (payload.byteLength === 0 || payload.byteLength > MAX_INPUT_BYTES) {
    return { ok: false, code: 'LIMIT_EXCEEDED', error: `Input must be 1..${MAX_INPUT_BYTES} bytes` };
  }

  try {
    const input = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
    const result = await optimize(input, {
      onThresholdFailure: 'throw',
      maxInputBytes: MAX_INPUT_BYTES,
    });
    return {
      ok: true,
      buffer: result.buffer,
      width: result.width,
      height: result.height,
      quality: result.quality,
      ssim: result.actualSsim,
    };
  } catch (err) {
    if (err instanceof OptimizerError) {
      return { ok: false, code: err.code, error: err.message };
    }
    return { ok: false, code: 'INTERNAL_ERROR', error: 'Unexpected optimization error' };
  }
});
