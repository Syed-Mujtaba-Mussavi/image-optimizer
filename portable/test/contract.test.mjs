import test from 'node:test';
import assert from 'node:assert/strict';
import { EngineError, inspectJpegHeader, normalizeOptions } from '../src/contract.js';
import { optimizeImage } from '../src/engine.js';

function buildSof0(width = 16, height = 16, componentIds = [1, 2, 3]) {
  const segLen = 8 + componentIds.length * 3;
  const out = [
    0xff, 0xc0,
    (segLen >> 8) & 0xff, segLen & 0xff,
    8,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    componentIds.length,
  ];
  for (const id of componentIds) {
    out.push(id, 0x11, 0x00);
  }
  return out;
}

function buildSos(componentIds, { ss = 0, se = 63, ahAl = 0 } = {}) {
  const segLen = 6 + componentIds.length * 2;
  const out = [
    0xff, 0xda,
    (segLen >> 8) & 0xff, segLen & 0xff,
    componentIds.length,
  ];
  for (const id of componentIds) {
    out.push(id, 0x00);
  }
  out.push(ss, se, ahAl);
  return out;
}

function buildSegment(marker, payload = [0x00, 0x00]) {
  const segLen = 2 + payload.length;
  return [0xff, marker, (segLen >> 8) & 0xff, segLen & 0xff, ...payload];
}

function expectEngineCode(fn, code) {
  assert.throws(fn, (err) => err instanceof EngineError && err.code === code);
}

test('timeoutMs accepts 1..2147483647 inclusive and rejects out-of-range values', () => {
  assert.equal(normalizeOptions({ timeoutMs: 1 }).timeoutMs, 1);
  assert.equal(normalizeOptions({ timeoutMs: 2_147_483_647 }).timeoutMs, 2_147_483_647);

  for (const bad of [0, -1, 1.5, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
    expectEngineCode(() => normalizeOptions({ timeoutMs: bad }), 'INVALID_OPTION');
  }
});

test('inspectJpegHeader accepts legitimate baseline JPEG through EOI', () => {
  const bytes = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(32, 24),
    ...buildSos([1, 2, 3]),
    0x12, 0x34, 0x56,
    0xff, 0xd9,
  ]);
  const info = inspectJpegHeader(bytes);
  assert.deepEqual(info, {
    width: 32,
    height: 24,
    precision: 8,
    components: 3,
    byteLength: bytes.byteLength,
  });
});

test('inspectJpegHeader handles FF00 stuffing, RST markers, and FF fill bytes in scan', () => {
  const bytes = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1, 2, 3]),
    0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33, 0xff, 0xff, 0xd7, 0x44,
    0xff, 0xff, 0xd9,
  ]);
  const info = inspectJpegHeader(bytes);
  assert.equal(info.width, 16);
  assert.equal(info.height, 16);
});

test('inspectJpegHeader supports multiple baseline scans covering all components', () => {
  const bytes = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1]),
    0xaa, 0xbb,
    ...buildSos([2, 3]),
    0xcc, 0xdd,
    0xff, 0xd9,
  ]);
  const info = inspectJpegHeader(bytes);
  assert.equal(info.components, 3);
});

test('inspectJpegHeader rejects APP1 and APP2 at every marker position', () => {
  const cases = [
    ['before SOF0', (marker) => [0xff, 0xd8, ...buildSegment(marker), ...buildSof0(16, 16), ...buildSos([1, 2, 3]), 0x12, 0xff, 0xd9]],
    ['between SOF0 and SOS', (marker) => [0xff, 0xd8, ...buildSof0(16, 16), ...buildSegment(marker), ...buildSos([1, 2, 3]), 0x12, 0xff, 0xd9]],
    ['between scans', (marker) => [0xff, 0xd8, ...buildSof0(16, 16), ...buildSos([1]), 0x12, ...buildSegment(marker), ...buildSos([2, 3]), 0x34, 0xff, 0xd9]],
    ['before EOI', (marker) => [0xff, 0xd8, ...buildSof0(16, 16), ...buildSos([1, 2, 3]), 0x12, ...buildSegment(marker), 0xff, 0xd9]],
  ];

  for (const [label, marker] of [['APP1', 0xe1], ['APP2', 0xe2]]) {
    for (const [position, buildBytes] of cases) {
      const bytes = new Uint8Array(buildBytes(marker));
      assert.throws(
        () => inspectJpegHeader(bytes),
        (err) => err instanceof EngineError && err.code === 'UNSUPPORTED_JPEG_METADATA',
        `Expected ${label} ${position} to fail with UNSUPPORTED_JPEG_METADATA`
      );
    }
  }
});

test('inspectJpegHeader rejects truncated, empty, duplicate-coverage, incomplete, or trailing JPEGs', () => {
  const truncatedScan = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1, 2, 3]),
    0x12, 0x34,
  ]);
  expectEngineCode(() => inspectJpegHeader(truncatedScan), 'MALFORMED_JPEG');

  const truncatedMarkerInScan = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1, 2, 3]),
    0x12, 0xff,
  ]);
  expectEngineCode(() => inspectJpegHeader(truncatedMarkerInScan), 'MALFORMED_JPEG');

  const emptyScan = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1, 2, 3]),
    0xff, 0xd9,
  ]);
  expectEngineCode(() => inspectJpegHeader(emptyScan), 'MALFORMED_JPEG');

  const duplicateCoverage = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1, 2]),
    0x12,
    ...buildSos([2, 3]),
    0x34,
    0xff, 0xd9,
  ]);
  expectEngineCode(() => inspectJpegHeader(duplicateCoverage), 'MALFORMED_JPEG');

  const incompleteCoverage = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1, 2]),
    0x12,
    0xff, 0xd9,
  ]);
  expectEngineCode(() => inspectJpegHeader(incompleteCoverage), 'MALFORMED_JPEG');

  const invalidBaselineParams = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1, 2, 3], { ss: 1, se: 63, ahAl: 0 }),
    0x12,
    0xff, 0xd9,
  ]);
  expectEngineCode(() => inspectJpegHeader(invalidBaselineParams), 'MALFORMED_JPEG');

  const unknownSelector = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1, 2, 99]),
    0x12,
    0xff, 0xd9,
  ]);
  expectEngineCode(() => inspectJpegHeader(unknownSelector), 'MALFORMED_JPEG');

  const trailingBytes = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1, 2, 3]),
    0x12,
    0xff, 0xd9,
    0x00,
  ]);
  expectEngineCode(() => inspectJpegHeader(trailingBytes), 'MALFORMED_JPEG');
});

test('inspectJpegHeader rejects restart-only scans and accepts FF00-only entropy data', () => {
  const restartOnlyCases = [
    [0xff, 0xd0],
    [0xff, 0xd0, 0xff, 0xd1],
    [0xff, 0xff, 0xd2],
  ];
  for (const scanBytes of restartOnlyCases) {
    const bytes = new Uint8Array([
      0xff, 0xd8,
      ...buildSof0(16, 16),
      ...buildSos([1, 2, 3]),
      ...scanBytes,
      0xff, 0xd9,
    ]);
    expectEngineCode(() => inspectJpegHeader(bytes), 'MALFORMED_JPEG');
  }

  const restartOnlyFirstScan = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1]),
    0xff, 0xd0,
    ...buildSos([2, 3]),
    0x12,
    0xff, 0xd9,
  ]);
  expectEngineCode(() => inspectJpegHeader(restartOnlyFirstScan), 'MALFORMED_JPEG');

  const ff00OnlyScan = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1, 2, 3]),
    0xff, 0x00,
    0xff, 0xd9,
  ]);
  assert.equal(inspectJpegHeader(ff00OnlyScan).width, 16);

  const invalidFfFillBefore00 = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1, 2, 3]),
    0xff, 0xff, 0x00,
    0xff, 0xd9,
  ]);
  expectEngineCode(() => inspectJpegHeader(invalidFfFillBefore00), 'MALFORMED_JPEG');
});

test('inspectJpegHeader rejects premature and out-of-context markers', () => {
  const prematureCases = [
    [0xff, 0xd8, 0xff, 0xd9],
    [0xff, 0xd8, ...buildSof0(16, 16), 0xff, 0xd9],
    [0xff, 0xd8, ...buildSos([1, 2, 3]), 0x12, 0xff, 0xd9],
    [0xff, 0xd8, 0xff, 0xd0, ...buildSof0(16, 16), ...buildSos([1, 2, 3]), 0x12, 0xff, 0xd9],
    [0xff, 0xd8, ...buildSof0(16, 16), 0xff, 0xd0, ...buildSos([1, 2, 3]), 0x12, 0xff, 0xd9],
    [0xff, 0xd8, ...buildSof0(16, 16), ...buildSos([1]), 0x12, 0xff, 0x01, 0xff, 0xd0, ...buildSos([2, 3]), 0x34, 0xff, 0xd9],
    [0xff, 0xd8, 0xff, 0xd8, ...buildSof0(16, 16), ...buildSos([1, 2, 3]), 0x12, 0xff, 0xd9],
    [0xff, 0xd8, ...buildSof0(16, 16), ...buildSos([1, 2, 3]), 0x12, 0xff, 0xd8, 0xff, 0xd9],
    [0xff, 0xd8, 0xff, 0x00, ...buildSof0(16, 16), ...buildSos([1, 2, 3]), 0x12, 0xff, 0xd9],
    [0xff, 0xd8, ...buildSof0(16, 16), ...buildSof0(16, 16), ...buildSos([1, 2, 3]), 0x12, 0xff, 0xd9],
    [0xff, 0xd8, ...buildSof0(16, 16), ...buildSos([1, 2, 3]), 0x12, ...buildSof0(16, 16), 0xff, 0xd9],
    [0xff, 0xd8, 0x00, 0x00, ...buildSof0(16, 16)],
    [0xff, 0xd8, 0xff, 0x01, 0x12, 0xff, 0xd9],
  ];

  for (const raw of prematureCases) {
    expectEngineCode(() => inspectJpegHeader(new Uint8Array(raw)), 'MALFORMED_JPEG');
  }
});

test('inspectJpegHeader rejects truncated headers and malformed segment lengths', () => {
  const truncatedAndBadLenCases = [
    [0xff, 0xd8, 0xff],
    [0xff, 0xd8, 0xff, 0xe0],
    [0xff, 0xd8, 0xff, 0xe0, 0x00],
    [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00],
    [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01],
    [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x00, 0x00],
    [0xff, 0xd8, ...buildSof0(16, 16)],
    [0xff, 0xd8, ...buildSof0(16, 16), 0xff],
    [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x06, 0x08, 0x00, 0x10, 0x00],
    [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x10, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11],
    [0xff, 0xd8, ...buildSof0(16, 16), 0xff, 0xda, 0x00, 0x06, 0x01, 0x01, 0x00, 0x00],
    [0xff, 0xd8, ...buildSof0(16, 16), 0xff, 0xda, 0x00, 0x0a, 0x03, 0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x00],
  ];

  for (const raw of truncatedAndBadLenCases) {
    expectEngineCode(() => inspectJpegHeader(new Uint8Array(raw)), 'MALFORMED_JPEG');
  }
});

test('optimizeImage rejects invalid JPEGs before calling backend.decodeJpeg', async () => {
  let decodeCalls = 0;
  const spyBackend = {
    async decodeJpeg() {
      decodeCalls += 1;
      throw new Error('SPY_DECODE_REACHED');
    },
    async resizeImage() {
      throw new Error('resizeImage should not be called');
    },
    async encodeWebp() {
      throw new Error('encodeWebp should not be called');
    },
    async decodeWebp() {
      throw new Error('decodeWebp should not be called');
    },
  };

  const rejectedCases = [
    ['UNSUPPORTED_JPEG_METADATA', new Uint8Array([0xff, 0xd8, ...buildSegment(0xe1), ...buildSof0(16, 16), ...buildSos([1, 2, 3]), 0x12, 0xff, 0xd9])],
    ['UNSUPPORTED_JPEG_METADATA', new Uint8Array([0xff, 0xd8, ...buildSof0(16, 16), ...buildSos([1, 2, 3]), 0x12, ...buildSegment(0xe2), 0xff, 0xd9])],
    ['MALFORMED_JPEG', new Uint8Array([0xff, 0xd8, ...buildSof0(16, 16), ...buildSos([1, 2, 3]), 0xff, 0xd0, 0xff, 0xd9])],
    ['MALFORMED_JPEG', new Uint8Array([0xff, 0xd8, ...buildSof0(16, 16), ...buildSos([1, 2, 3]), 0x12])],
    ['OVERSIZED_JPEG', new Uint8Array([0xff, 0xd8, ...buildSof0(1200, 1000), ...buildSos([1, 2, 3]), 0x12, 0xff, 0xd9])],
  ];

  for (const [code, bytes] of rejectedCases) {
    await assert.rejects(
      () => optimizeImage(bytes, {}, spyBackend),
      (err) => err instanceof EngineError && err.code === code
    );
    assert.equal(decodeCalls, 0);
  }

  const validBytes = new Uint8Array([
    0xff, 0xd8,
    ...buildSof0(16, 16),
    ...buildSos([1, 2, 3]),
    0x12,
    0xff, 0xd9,
  ]);
  await assert.rejects(
    () => optimizeImage(validBytes, {}, spyBackend),
    (err) => err instanceof Error && err.message === 'SPY_DECODE_REACHED'
  );
  assert.equal(decodeCalls, 1);
});
