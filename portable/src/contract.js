export const LIMITS = Object.freeze({
  maxSourceBytes: 4 * 1024 * 1024,
  maxPixels: 1_000_000,
  maxDimension: 4096,
  measureMaxEdge: 256,
  maxQualities: 5,
  defaultQualities: Object.freeze([50, 62, 74, 84, 92]),
  defaultTargetSsim: 0.95,
  defaultTimeoutMs: 15_000,
});

const UNSUPPORTED_SOF_MARKERS = new Set([
  0xc1,
  0xc2,
  0xc3,
  0xc5,
  0xc6,
  0xc7,
  0xc9,
  0xca,
  0xcb,
  0xcd,
  0xce,
  0xcf,
]);

export class EngineError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.details = details;
  }
}

export function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  throw new EngineError('INVALID_INPUT', 'Expected Uint8Array or ArrayBuffer input');
}

export function toExactArrayBuffer(bytes) {
  const view = toUint8Array(bytes);
  if (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength) {
    return view.buffer;
  }
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
}

function parsePositiveInt(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new EngineError('INVALID_OPTION', `${name} must be a positive integer`);
  }
  return value;
}

export function normalizeOptions(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineError('INVALID_OPTION', 'Options must be an object');
  }

  const outputFormat = raw.outputFormat ?? 'webp';
  if (outputFormat !== 'webp') {
    throw new EngineError('UNSUPPORTED_OUTPUT_FORMAT', `Only webp output is supported, got ${String(outputFormat)}`);
  }

  const mode = raw.mode ?? 'strict';
  if (mode !== 'strict' && mode !== 'best-effort') {
    throw new EngineError('INVALID_OPTION', 'mode must be "strict" or "best-effort"');
  }

  const targetSsim = raw.targetSsim ?? LIMITS.defaultTargetSsim;
  if (typeof targetSsim !== 'number' || !Number.isFinite(targetSsim) || targetSsim <= 0 || targetSsim > 1) {
    throw new EngineError('INVALID_OPTION', 'targetSsim must be a finite number in (0, 1]');
  }

  const targetMaxBytes = raw.targetMaxBytes == null
    ? null
    : parsePositiveInt(raw.targetMaxBytes, 'targetMaxBytes');

  const maxWidth = raw.maxWidth == null
    ? null
    : parsePositiveInt(raw.maxWidth, 'maxWidth');

  const maxSourceBytes = raw.maxSourceBytes == null
    ? LIMITS.maxSourceBytes
    : parsePositiveInt(raw.maxSourceBytes, 'maxSourceBytes');

  const maxPixels = raw.maxPixels == null
    ? LIMITS.maxPixels
    : parsePositiveInt(raw.maxPixels, 'maxPixels');

  const maxDimension = raw.maxDimension == null
    ? LIMITS.maxDimension
    : parsePositiveInt(raw.maxDimension, 'maxDimension');

  const measureMaxEdge = raw.measureMaxEdge == null
    ? LIMITS.measureMaxEdge
    : parsePositiveInt(raw.measureMaxEdge, 'measureMaxEdge');

  const timeoutMs = raw.timeoutMs == null
    ? LIMITS.defaultTimeoutMs
    : parsePositiveInt(raw.timeoutMs, 'timeoutMs');
  if (timeoutMs > 2_147_483_647) {
    throw new EngineError('INVALID_OPTION', 'timeoutMs must be <= 2147483647');
  }

  const rawQualities = raw.qualities ?? LIMITS.defaultQualities;
  if (!Array.isArray(rawQualities) || rawQualities.length === 0 || rawQualities.length > LIMITS.maxQualities) {
    throw new EngineError('INVALID_OPTION', `qualities must be an array of 1 to ${LIMITS.maxQualities} integers`);
  }
  const deduped = new Set();
  for (const q of rawQualities) {
    if (!Number.isInteger(q) || q < 1 || q > 100) {
      throw new EngineError('INVALID_OPTION', 'Each quality must be an integer in [1, 100]');
    }
    deduped.add(q);
  }
  const qualities = Array.from(deduped).sort((a, b) => a - b);

  return {
    outputFormat,
    mode,
    targetSsim,
    targetMaxBytes,
    maxWidth,
    maxSourceBytes,
    maxPixels,
    maxDimension,
    measureMaxEdge,
    timeoutMs,
    qualities,
  };
}

function scanEntropyCodedData(bytes, scanStart) {
  let offset = scanStart;
  let hasEntropyData = false;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      hasEntropyData = true;
      offset += 1;
      continue;
    }

    let markerPos = offset + 1;
    while (markerPos < bytes.length && bytes[markerPos] === 0xff) {
      markerPos += 1;
    }
    if (markerPos >= bytes.length) {
      throw new EngineError('MALFORMED_JPEG', 'Truncated marker in JPEG scan data');
    }

    const scanMarker = bytes[markerPos];
    if (scanMarker === 0x00) {
      if (markerPos !== offset + 1) {
        throw new EngineError('MALFORMED_JPEG', 'Invalid 0xFF fill before 0x00 in JPEG scan data');
      }
      hasEntropyData = true;
      offset += 2;
      continue;
    }
    if (scanMarker >= 0xd0 && scanMarker <= 0xd7) {
      offset = markerPos + 1;
      continue;
    }
    if (!hasEntropyData) {
      throw new EngineError('MALFORMED_JPEG', 'Empty JPEG scan data');
    }
    return offset;
  }

  throw new EngineError('MALFORMED_JPEG', 'Truncated JPEG scan data before EOI');
}

export function inspectJpegHeader(input, options = normalizeOptions()) {
  const bytes = toUint8Array(input);
  if (bytes.byteLength < 4) {
    throw new EngineError('MALFORMED_JPEG', 'Input is too short to be a JPEG');
  }
  if (bytes.byteLength > options.maxSourceBytes) {
    throw new EngineError(
      'OVERSIZED_SOURCE',
      `Source size ${bytes.byteLength} exceeds cap ${options.maxSourceBytes}`,
      { byteLength: bytes.byteLength, maxSourceBytes: options.maxSourceBytes }
    );
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new EngineError('MALFORMED_JPEG', 'Missing JPEG SOI marker');
  }

  let offset = 2;
  let sof = null;
  const coveredComponents = new Set();

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw new EngineError('MALFORMED_JPEG', `Expected marker prefix 0xFF at offset ${offset}`);
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) {
      throw new EngineError('MALFORMED_JPEG', 'Truncated JPEG marker');
    }

    const marker = bytes[offset++];
    if (marker === 0x00) {
      throw new EngineError('MALFORMED_JPEG', 'Unexpected 0xFF00 byte-stuffing in marker stream');
    }
    if (marker === 0x01) {
      continue;
    }
    if (marker === 0xd9) {
      if (sof === null || coveredComponents.size === 0) {
        throw new EngineError('MALFORMED_JPEG', 'Unexpected EOI marker before scan');
      }
      if (coveredComponents.size !== sof.components) {
        throw new EngineError('MALFORMED_JPEG', 'Incomplete component coverage in JPEG scans');
      }
      if (offset < bytes.length) {
        throw new EngineError('MALFORMED_JPEG', 'Trailing bytes after JPEG EOI marker');
      }
      return {
        width: sof.width,
        height: sof.height,
        precision: sof.precision,
        components: sof.components,
        byteLength: bytes.byteLength,
      };
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      throw new EngineError('MALFORMED_JPEG', `Unexpected standalone marker 0x${marker.toString(16)} outside scan`);
    }

    if (offset + 2 > bytes.length) {
      throw new EngineError('MALFORMED_JPEG', 'Truncated JPEG marker segment length');
    }
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) {
      throw new EngineError('MALFORMED_JPEG', `Invalid marker length ${segLen} at offset ${offset}`);
    }

    const payloadStart = offset + 2;
    const nextOffset = offset + segLen;

    if (marker === 0xe1) {
      throw new EngineError('UNSUPPORTED_JPEG_METADATA', 'APP1/EXIF metadata is rejected in this PoC');
    }
    if (marker === 0xe2) {
      throw new EngineError('UNSUPPORTED_JPEG_METADATA', 'APP2/ICC profile metadata is rejected in this PoC');
    }
    if (UNSUPPORTED_SOF_MARKERS.has(marker)) {
      throw new EngineError(
        'UNSUPPORTED_JPEG_ENCODING',
        `Unsupported JPEG SOF marker 0x${marker.toString(16)} (only baseline SOF0 is supported)`
      );
    }

    if (marker === 0xc0) {
      if (sof !== null) {
        throw new EngineError('MALFORMED_JPEG', 'Duplicate SOF0 marker');
      }
      if (segLen < 8) {
        throw new EngineError('MALFORMED_JPEG', 'SOF0 marker too short');
      }
      const precision = bytes[payloadStart];
      const height = (bytes[payloadStart + 1] << 8) | bytes[payloadStart + 2];
      const width = (bytes[payloadStart + 3] << 8) | bytes[payloadStart + 4];
      const components = bytes[payloadStart + 5];

      if (segLen !== 8 + components * 3) {
        throw new EngineError('MALFORMED_JPEG', 'SOF0 segment length does not match component count');
      }
      if (precision !== 8) {
        throw new EngineError('UNSUPPORTED_JPEG_ENCODING', `Unsupported bit precision ${precision} (expected 8)`);
      }
      if (components !== 3) {
        throw new EngineError(
          'UNSUPPORTED_JPEG_COLOR',
          `Unsupported component count ${components} (expected 3-component JPEG, CMYK/grayscale rejected)`
        );
      }
      if (width === 0 || height === 0) {
        throw new EngineError('MALFORMED_JPEG', 'JPEG SOF0 width and height must be non-zero');
      }
      const pixels = width * height;
      if (pixels > options.maxPixels || width > options.maxDimension || height > options.maxDimension) {
        throw new EngineError(
          'OVERSIZED_JPEG',
          `JPEG dimensions ${width}x${height} (${pixels} px) exceed cap`,
          { width, height, pixels, maxPixels: options.maxPixels, maxDimension: options.maxDimension }
        );
      }
      const componentIds = new Set();
      for (let i = 0; i < components; i += 1) {
        const compId = bytes[payloadStart + 6 + i * 3];
        if (componentIds.has(compId)) {
          throw new EngineError('MALFORMED_JPEG', `Duplicate component ID ${compId} in SOF0`);
        }
        componentIds.add(compId);
      }
      sof = { width, height, precision, components, componentIds };
    } else if (marker === 0xda) {
      if (sof === null) {
        throw new EngineError('MALFORMED_JPEG', 'SOS marker encountered before SOF0');
      }
      if (segLen < 8) {
        throw new EngineError('MALFORMED_JPEG', 'SOS marker too short');
      }
      const ns = bytes[payloadStart];
      if (ns < 1 || ns > sof.components || segLen !== 6 + ns * 2) {
        throw new EngineError('MALFORMED_JPEG', 'Invalid SOS component count or segment length');
      }
      for (let i = 0; i < ns; i += 1) {
        const compId = bytes[payloadStart + 1 + i * 2];
        if (!sof.componentIds.has(compId)) {
          throw new EngineError('MALFORMED_JPEG', `Unknown SOS component selector ${compId}`);
        }
        if (coveredComponents.has(compId)) {
          throw new EngineError('MALFORMED_JPEG', `Duplicate scan coverage for component ${compId}`);
        }
        coveredComponents.add(compId);
      }
      const ss = bytes[payloadStart + 1 + ns * 2];
      const se = bytes[payloadStart + 1 + ns * 2 + 1];
      const ahAl = bytes[payloadStart + 1 + ns * 2 + 2];
      if (ss !== 0 || se !== 63 || ahAl !== 0) {
        throw new EngineError('MALFORMED_JPEG', 'Invalid SOS parameters for baseline JPEG');
      }
      offset = scanEntropyCodedData(bytes, nextOffset);
      continue;
    }

    offset = nextOffset;
  }

  throw new EngineError('MALFORMED_JPEG', 'JPEG ended without EOI marker');
}

export function hasWebpSignature(input) {
  const bytes = toUint8Array(input);
  if (bytes.byteLength < 12) {
    return false;
  }
  return (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

export function selectBestCandidate(candidates, options) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new EngineError('NO_CANDIDATES', 'No encoded candidates produced');
  }

  const qualified = candidates.filter((c) => c.qualified);
  if (qualified.length > 0) {
    return qualified.reduce((best, cur) => {
      if (cur.byteLength !== best.byteLength) {
        return cur.byteLength < best.byteLength ? cur : best;
      }
      if (cur.actualSsim !== best.actualSsim) {
        return cur.actualSsim > best.actualSsim ? cur : best;
      }
      return cur.quality < best.quality ? cur : best;
    });
  }

  const bestEffort = candidates.reduce((best, cur) => {
    if (cur.thresholdMet !== best.thresholdMet) {
      return cur.thresholdMet ? cur : best;
    }
    if (cur.actualSsim !== best.actualSsim) {
      return cur.actualSsim > best.actualSsim ? cur : best;
    }
    return cur.byteLength < best.byteLength ? cur : best;
  });

  if (options.mode === 'strict') {
    throw new EngineError(
      'THRESHOLD_MISS',
      `No candidate met targets (best SSIM=${bestEffort.actualSsim.toFixed(5)} vs ${options.targetSsim}, bytes=${bestEffort.byteLength})`,
      {
        targetSsim: options.targetSsim,
        targetMaxBytes: options.targetMaxBytes,
        bestCandidate: {
          quality: bestEffort.quality,
          byteLength: bestEffort.byteLength,
          actualSsim: bestEffort.actualSsim,
          thresholdMet: bestEffort.thresholdMet,
          sizeTargetMet: bestEffort.sizeTargetMet,
        },
      }
    );
  }

  return bestEffort;
}
