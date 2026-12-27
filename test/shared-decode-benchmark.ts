import sharp from 'sharp';
import { variants } from '../src/index.js';

async function makeSyntheticJpeg(width = 1200, height = 800): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const n = (Math.sin(x * 0.05) + Math.cos(y * 0.07)) * 40 + ((x * 7919 + y * 104729) % 37);
      raw[i] = (x / width) * 200 + n;
      raw[i + 1] = (y / height) * 200 + n / 2;
      raw[i + 2] = 120 + n;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
}

async function makeSyntheticPng(width = 1200, height = 800): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const n = (Math.sin(x * 0.04) + Math.cos(y * 0.06)) * 35 + ((x * 6133 + y * 97213) % 31);
      raw[i] = (x / width) * 200 + n;
      raw[i + 1] = (y / height) * 200 + n / 2;
      raw[i + 2] = 110 + n;
      raw[i + 3] = 255;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

interface RunSample {
  elapsedMs: number;
  rssDeltaBytes: number;
  /** Max of before/after endpoint RSS samples; cannot capture transient mid-run peaks. */
  rssEndpointMaxBytes: number;
}

function summarize(samples: RunSample[]) {
  const times = samples.map((s) => s.elapsedMs).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  const medianMs = times.length % 2 === 0 ? (times[mid - 1] + times[mid]) / 2 : times[mid];
  const meanMs = times.reduce((a, b) => a + b, 0) / times.length;
  const meanRssDeltaBytes = samples.reduce((a, b) => a + b.rssDeltaBytes, 0) / samples.length;
  const maxRssEndpointMaxBytes = Math.max(...samples.map((s) => s.rssEndpointMaxBytes));
  return {
    iterations: samples.length,
    minMs: times[0],
    medianMs,
    meanMs,
    maxMs: times[times.length - 1],
    meanRssDeltaBytes,
    maxRssEndpointMaxBytes,
  };
}

export async function runBenchmark(iterations = 3, warmup = 1) {
  if (!Number.isSafeInteger(iterations) || iterations <= 0) {
    throw new RangeError(`iterations must be a positive safe integer, got: ${iterations}`);
  }
  if (!Number.isSafeInteger(warmup) || warmup < 0) {
    throw new RangeError(`warmup must be a non-negative safe integer, got: ${warmup}`);
  }
  const widths = [800, 480, 240];
  const baseOptions = {
    format: 'webp' as const,
    minSsim: 0.98,
    maxQuality: 90,
    minQuality: 70,
    step: 5,
  };
  const inputs = [
    { name: 'synthetic-jpeg-1200x800', buffer: await makeSyntheticJpeg() },
    { name: 'synthetic-png-1200x800', buffer: await makeSyntheticPng() },
  ];

  const cases = [];
  for (const { name, buffer } of inputs) {
    for (let w = 0; w < warmup; w++) {
      await variants(buffer, widths, { ...baseOptions, reuseDecoded: false });
      await variants(buffer, widths, { ...baseOptions, reuseDecoded: true });
    }

    const baselineSamples: RunSample[] = [];
    const sharedSamples: RunSample[] = [];
    let lastBaseline: Awaited<ReturnType<typeof variants>> | undefined;
    let lastShared: Awaited<ReturnType<typeof variants>> | undefined;

    for (let i = 0; i < iterations; i++) {
      const runFirstShared = i % 2 === 1;
      const order: readonly boolean[] = runFirstShared ? [true, false] : [false, true];
      for (const reuseDecoded of order) {
        const rssBefore = process.memoryUsage().rss;
        const t0 = performance.now();
        const result = await variants(buffer, widths, { ...baseOptions, reuseDecoded });
        const elapsedMs = performance.now() - t0;
        const rssAfter = process.memoryUsage().rss;
        const sample: RunSample = {
          elapsedMs,
          rssDeltaBytes: rssAfter - rssBefore,
          // Endpoint-only sampling (before/after); does not capture transient mid-run peaks.
          rssEndpointMaxBytes: Math.max(rssBefore, rssAfter),
        };
        if (reuseDecoded) {
          sharedSamples.push(sample);
          lastShared = result;
        } else {
          baselineSamples.push(sample);
          lastBaseline = result;
        }
      }
    }

    const parity = widths.map((requestedWidth, idx) => {
      const b = lastBaseline![idx];
      const s = lastShared![idx];
      return {
        requestedWidth,
        bytesEqual: b.buffer.equals(s.buffer),
        baselineSize: b.optimizedSize,
        sharedSize: s.optimizedSize,
        sizeDiffBytes: s.optimizedSize - b.optimizedSize,
        // Pipeline self-scores against each pipeline's own resized reference (distinct references).
        baselineSsim: b.actualSsim,
        sharedSsim: s.actualSsim,
        baselineQuality: b.quality,
        sharedQuality: s.quality,
      };
    });

    cases.push({
      name,
      inputBytes: buffer.length,
      widths,
      baseline: summarize(baselineSamples),
      reuseDecoded: summarize(sharedSamples),
      parity,
    });
  }

  return { iterations, warmup, cases };
}

function parsePositiveSafeInt(raw: string | undefined, name: string, defaultValue: number): number {
  if (raw === undefined) {
    return defaultValue;
  }
  const trimmed = raw.trim();
  const value = trimmed === '' ? NaN : Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer, got: ${JSON.stringify(raw)}`);
  }
  return value;
}

async function main(): Promise<void> {
  const iters = parsePositiveSafeInt(process.env.BENCH_ITERS, 'BENCH_ITERS', 3);
  const report = await runBenchmark(iters, 1);
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv.some((arg) => arg.includes('shared-decode-benchmark'))) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
