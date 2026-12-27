import { decode as decodeJpegWasm } from '@jsquash/jpeg';
import { encode as encodeWebpWasm, decode as decodeWebpWasm } from '@jsquash/webp';
import resizeWasm from '@jsquash/resize';
import * as ssimPkg from 'ssim.js';
import {
  EngineError,
  hasWebpSignature,
  inspectJpegHeader,
  normalizeOptions,
  selectBestCandidate,
  toExactArrayBuffer,
  toUint8Array,
} from './contract.js';

export function createWasmBackend() {
  return {
    async decodeJpeg(bytes) {
      return decodeJpegWasm(toExactArrayBuffer(bytes), { preserveOrientation: false });
    },
    async resizeImage(imageData, { width, height }) {
      return resizeWasm(imageData, { width, height });
    },
    async encodeWebp(imageData, { quality }) {
      const buf = await encodeWebpWasm(imageData, { quality });
      return new Uint8Array(buf);
    },
    async decodeWebp(bytes) {
      return decodeWebpWasm(toExactArrayBuffer(bytes));
    },
  };
}

function assertImageDataDims(imageData, expectedWidth, expectedHeight, label) {
  if (
    !imageData ||
    !Number.isInteger(imageData.width) ||
    !Number.isInteger(imageData.height) ||
    imageData.width <= 0 ||
    imageData.height <= 0 ||
    !(imageData.data instanceof Uint8ClampedArray) ||
    imageData.data.length !== imageData.width * imageData.height * 4
  ) {
    throw new EngineError('INVALID_IMAGE_DATA', `${label} produced malformed ImageData`);
  }
  if (
    expectedWidth != null &&
    expectedHeight != null &&
    (imageData.width !== expectedWidth || imageData.height !== expectedHeight)
  ) {
    throw new EngineError(
      'DIMENSION_MISMATCH',
      `${label} dimensions ${imageData.width}x${imageData.height} != expected ${expectedWidth}x${expectedHeight}`
    );
  }
}

function fitWithinMaxEdge(width, height, maxEdge) {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) {
    return { width, height, scaled: false };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scaled: true,
  };
}

export function computeLuminanceSsim(refImageData, candImageData) {
  assertImageDataDims(refImageData, null, null, 'Reference measurement');
  assertImageDataDims(candImageData, refImageData.width, refImageData.height, 'Candidate measurement');

  const ssimFn =
    typeof ssimPkg.ssim === 'function'
      ? ssimPkg.ssim
      : typeof ssimPkg.default === 'function'
        ? ssimPkg.default
        : ssimPkg.default?.ssim;
  if (typeof ssimFn !== 'function') {
    throw new EngineError('SSIM_UNAVAILABLE', 'ssim.js browser function is not available');
  }

  const minDim = Math.min(refImageData.width, refImageData.height);
  const opts = minDim < 11 ? { windowSize: Math.max(1, minDim) } : undefined;
  const res = ssimFn(
    { data: refImageData.data, width: refImageData.width, height: refImageData.height },
    { data: candImageData.data, width: candImageData.width, height: candImageData.height },
    opts
  );
  const rawScore = typeof res === 'number' ? res : res?.mssim;
  if (typeof rawScore !== 'number' || !Number.isFinite(rawScore)) {
    throw new EngineError('SSIM_FAILED', 'SSIM computation returned a non-finite score');
  }
  return Math.min(1, Math.max(0, rawScore));
}

export async function optimizeImage(input, rawOptions = {}, backend = createWasmBackend()) {
  const options = normalizeOptions(rawOptions);
  const sourceBytes = toUint8Array(input);
  const header = inspectJpegHeader(sourceBytes, options);

  const decoded = await backend.decodeJpeg(sourceBytes);
  assertImageDataDims(decoded, header.width, header.height, 'JPEG decode');

  let working = decoded;
  if (options.maxWidth !== null && decoded.width > options.maxWidth) {
    const targetWidth = options.maxWidth;
    const targetHeight = Math.max(1, Math.round((decoded.height * targetWidth) / decoded.width));
    working = await backend.resizeImage(decoded, { width: targetWidth, height: targetHeight });
    assertImageDataDims(working, targetWidth, targetHeight, 'Resize');
  }

  const measureSpec = fitWithinMaxEdge(working.width, working.height, options.measureMaxEdge);
  const refMeasure = measureSpec.scaled
    ? await backend.resizeImage(working, { width: measureSpec.width, height: measureSpec.height })
    : working;
  assertImageDataDims(refMeasure, measureSpec.width, measureSpec.height, 'Reference downscale');

  const candidates = [];
  for (const quality of options.qualities) {
    const encoded = toUint8Array(await backend.encodeWebp(working, { quality }));
    if (!hasWebpSignature(encoded)) {
      throw new EngineError('INVALID_OUTPUT', `Encoded output at quality ${quality} lacks RIFF/WEBP signature`);
    }
    const decodedCandidate = await backend.decodeWebp(encoded);
    assertImageDataDims(decodedCandidate, working.width, working.height, 'WebP decode verification');

    const candMeasure = measureSpec.scaled
      ? await backend.resizeImage(decodedCandidate, { width: measureSpec.width, height: measureSpec.height })
      : decodedCandidate;
    assertImageDataDims(candMeasure, measureSpec.width, measureSpec.height, 'Candidate downscale');

    const actualSsim = computeLuminanceSsim(refMeasure, candMeasure);
    const thresholdMet = actualSsim >= options.targetSsim;
    const sizeTargetMet = options.targetMaxBytes === null || encoded.byteLength <= options.targetMaxBytes;
    candidates.push({
      quality,
      bytes: encoded,
      byteLength: encoded.byteLength,
      actualSsim,
      thresholdMet,
      sizeTargetMet,
      qualified: thresholdMet && sizeTargetMet,
    });
  }

  const selected = selectBestCandidate(candidates, options);
  return {
    format: 'webp',
    bytes: selected.bytes,
    byteLength: selected.byteLength,
    quality: selected.quality,
    width: working.width,
    height: working.height,
    sourceWidth: header.width,
    sourceHeight: header.height,
    actualSsim: selected.actualSsim,
    thresholdMet: selected.thresholdMet,
    sizeTargetMet: selected.sizeTargetMet,
    selectionMode: options.mode,
    candidatesEvaluated: candidates.length,
  };
}
