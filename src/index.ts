import sharp from 'sharp';
import { ssim } from 'ssim.js';

export type OutputFormat = 'webp' | 'avif' | 'jpeg' | 'png';

export interface OptimizeOptions<F extends OutputFormat = 'webp'> {
  /** Output image format. Default 'webp'. */
  format?: F;
  /** Width cap after EXIF orientation. Never enlarges. */
  width?: number;
  /** Target at the SSIM measurement dimensions. Default 0.98. */
  minSsim?: number;
  /** Longest edge for SSIM measurement only. Integer 1..1024, default 512. */
  maxSsimDimension?: number;
  /** Inclusive quality range, searched high to low. Defaults 90 and 70. */
  maxQuality?: number;
  minQuality?: number;
  /** Positive integer step. Default 5. */
  step?: number;
  /** Encode lossless directly and measure it. */
  lossless?: boolean;
  onThresholdFailure?: 'best-effort' | 'lossless' | 'throw';
  /** Optional byte budget for the output image, tracked via sizeTargetMet. */
  maxOutputBytes?: number;
  maxInputBytes?: number;
  maxInputPixels?: number;
  maxVariants?: number;
  /** Worst-case encodes for the whole call, including any fallback. */
  maxEvaluations?: number;
}

export type VariantOptions<F extends OutputFormat = 'webp'> = Omit<OptimizeOptions<F>, 'width'> & {
  /** Experimental: decode the source once and resize from raw RGBA across widths. */
  reuseDecoded?: boolean;
};

export interface OptimizedImage<F extends OutputFormat = 'webp'> {
  buffer: Buffer;
  format: F;
  width: number;
  height: number;
  /** Chosen codec quality, or 100 for lossless. */
  quality: number;
  lossless: boolean;
  /** Measured luminance SSIM, also available as actualSsim. */
  ssim: number;
  actualSsim: number;
  measurementWidth: number;
  measurementHeight: number;
  targetSsim: number;
  thresholdMet: boolean;
  /** Whether optimizedSize satisfies maxOutputBytes (true when no limit is set). */
  sizeTargetMet: boolean;
  originalSize: number;
  optimizedSize: number;
  bytesSaved: number;
  compressionPercentage: number;
  /** Ratio of optimizedSize to originalSize. */
  compressionRatio: number;
  /** Source format reported by Sharp metadata. */
  inputFormat: string;
  /** Actual encode and measurement duration in milliseconds. */
  durationMs: number;
  /** Number of candidate evaluations performed. */
  evaluations: number;
}

export type OptimizerErrorCode = 'INVALID_INPUT' | 'INVALID_OPTIONS' | 'UNSUPPORTED_FORMAT'
  | 'LIMIT_EXCEEDED' | 'THRESHOLD_NOT_MET' | 'PROCESSING_FAILED';

export class OptimizerError extends Error {
  constructor(public readonly code: OptimizerErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OptimizerError';
  }
}

const FORMATS: readonly OutputFormat[] = ['webp', 'avif', 'jpeg', 'png'];

function integer(name: string, value: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max)
    throw new OptimizerError('INVALID_OPTIONS', `${name} must be an integer in 1..${max}`);
}

function maxDimension(format: OutputFormat): number {
  if (format === 'webp') return 16383;
  if (format === 'jpeg' || format === 'avif') return 65535;
  return Number.MAX_SAFE_INTEGER;
}

function validate<F extends OutputFormat>(
  input: Buffer,
  options: OptimizeOptions<F> | VariantOptions<F>,
  count: number,
  allowReuseDecoded = false,
) {
  if (!Buffer.isBuffer(input) || !input.length)
    throw new OptimizerError('INVALID_INPUT', 'Expected a non-empty input Buffer');
  if (!options || Object.prototype.toString.call(options) !== '[object Object]')
    throw new OptimizerError('INVALID_OPTIONS', 'Expected an options object');
  const keys: (keyof OptimizeOptions | 'reuseDecoded')[] = ['format', 'width', 'minSsim', 'maxSsimDimension',
    'minQuality', 'maxQuality', 'step', 'lossless', 'onThresholdFailure', 'maxOutputBytes', 'maxInputBytes',
    'maxInputPixels', 'maxVariants', 'maxEvaluations', ...(allowReuseDecoded ? ['reuseDecoded' as const] : [])];
  for (const key of Object.keys(options)) {
    if (!keys.includes(key as keyof OptimizeOptions | 'reuseDecoded'))
      throw new OptimizerError('INVALID_OPTIONS', `Unknown option: ${key}`);
  }

  const format = (options.format === undefined ? 'webp' : options.format) as F;
  if (!FORMATS.includes(format))
    throw new OptimizerError('INVALID_OPTIONS', `Unsupported format option: ${String(format)}`);

  const { minSsim = 0.98, maxSsimDimension = 512, maxQuality = 90, minQuality = 70, step = 5,
    lossless = format === 'png', onThresholdFailure = 'best-effort', maxOutputBytes,
    maxInputBytes = 16 * 1024 * 1024, maxInputPixels = 4_194_304, maxVariants = 8, maxEvaluations = 50,
    reuseDecoded = false } = options as VariantOptions<F>;
  if (!Number.isFinite(minSsim) || minSsim < 0 || minSsim > 1)
    throw new OptimizerError('INVALID_OPTIONS', 'minSsim must be in 0..1');
  integer('maxSsimDimension', maxSsimDimension, 1024);
  integer('minQuality', minQuality, 100);
  integer('maxQuality', maxQuality, 100);
  integer('step', step);
  if (minQuality > maxQuality)
    throw new OptimizerError('INVALID_OPTIONS', 'minQuality must not exceed maxQuality');
  if (typeof lossless !== 'boolean' || !['best-effort', 'lossless', 'throw'].includes(onThresholdFailure))
    throw new OptimizerError('INVALID_OPTIONS', 'Invalid lossless or onThresholdFailure value');
  if (typeof reuseDecoded !== 'boolean')
    throw new OptimizerError('INVALID_OPTIONS', 'Invalid reuseDecoded value');
  if (format === 'png' && !lossless)
    throw new OptimizerError('INVALID_OPTIONS', 'PNG output is lossless-only');
  if (format === 'jpeg' && (lossless || onThresholdFailure === 'lossless'))
    throw new OptimizerError('INVALID_OPTIONS', 'JPEG does not support lossless mode');
  if (lossless && (options.minQuality !== undefined || options.maxQuality !== undefined ||
      options.step !== undefined || onThresholdFailure === 'lossless'))
    throw new OptimizerError('INVALID_OPTIONS', 'Direct lossless mode cannot use a quality search or lossless fallback');

  if (maxOutputBytes !== undefined) integer('maxOutputBytes', maxOutputBytes);
  integer('maxInputBytes', maxInputBytes);
  integer('maxInputPixels', maxInputPixels);
  integer('maxVariants', maxVariants);
  integer('maxEvaluations', maxEvaluations);
  if (input.length > maxInputBytes) throw new OptimizerError('LIMIT_EXCEEDED', 'Input exceeds maxInputBytes');
  if (count > maxVariants) throw new OptimizerError('LIMIT_EXCEEDED', 'Too many variants');

  const qualities: number[] = [];
  if (!lossless) {
    for (let q = maxQuality; q > minQuality; q -= step) qualities.push(q);
    qualities.push(minQuality);
  }
  const attempts = qualities.length + Number(lossless || onThresholdFailure === 'lossless');
  if (attempts * count > maxEvaluations)
    throw new OptimizerError('LIMIT_EXCEEDED', 'Search exceeds maxEvaluations');
  return { format, qualities, minSsim, maxSsimDimension, onThresholdFailure, maxOutputBytes, maxInputPixels, reuseDecoded };
}

// Sharp can report an animated PNG as a single frame. acTL must precede IDAT.
function isAnimatedPng(input: Buffer): boolean {
  for (let offset = 8; offset + 12 <= input.length; offset += 12 + input.readUInt32BE(offset)) {
    const type = input.toString('latin1', offset + 4, offset + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT') break;
  }
  return false;
}

function hasNonOpaqueAlpha(rgba: Buffer): boolean {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) return true;
  }
  return false;
}

async function decode(input: Buffer, maxInputPixels: number, width?: number) {
  try {
    const base = sharp(input, { limitInputPixels: maxInputPixels });
    const meta = await base.metadata();
    // HEIF sequence brands can identify animation even when only the primary still is decoded.
    const sequence = meta.format === 'heif' && /avis|msf1/.test(input.toString('latin1', 8, input.readUInt32BE(0)));
    if (!['jpeg', 'png', 'webp', 'gif', 'tiff', 'heif'].includes(meta.format ?? '') ||
        (meta.pages ?? 1) > 1 || sequence || (meta.format === 'png' && isAnimatedPng(input)))
      throw new OptimizerError('UNSUPPORTED_FORMAT', 'Expected a supported single-frame raster image');
    base.rotate();
    if (width !== undefined) base.resize({ width, withoutEnlargement: true });
    const decoded = await base.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { ...decoded, inputFormat: meta.format! };
  } catch (cause) {
    if (cause instanceof OptimizerError) throw cause;
    if (cause instanceof Error && cause.message.includes('exceeds pixel limit'))
      throw new OptimizerError('LIMIT_EXCEEDED', 'Input exceeds maxInputPixels', { cause });
    throw new OptimizerError('INVALID_INPUT', 'Cannot decode input image', { cause });
  }
}

type DecodedImage = Awaited<ReturnType<typeof decode>>;

async function resizeDecoded(decoded: DecodedImage, width: number): Promise<DecodedImage> {
  if (width >= decoded.info.width) return decoded;
  try {
    const resized = await sharp(decoded.data, {
      raw: { width: decoded.info.width, height: decoded.info.height, channels: 4 },
    })
      .resize({ width, withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
    return { ...resized, inputFormat: decoded.inputFormat };
  } catch (cause) {
    throw new OptimizerError('PROCESSING_FAILED', 'Cannot resize decoded input image', { cause });
  }
}

async function encodeBuffer(
  pixels: Buffer,
  raw: { width: number; height: number; channels: 4 },
  format: OutputFormat,
  quality?: number,
): Promise<Buffer> {
  const img = sharp(pixels, { raw });
  switch (format) {
    case 'webp':
      return img.webp(quality === undefined ? { lossless: true } : { quality, effort: 5 }).toBuffer();
    case 'avif':
      return img.avif(quality === undefined ? { lossless: true } : { quality }).toBuffer();
    case 'jpeg':
      return img.removeAlpha().jpeg({ quality: quality! }).toBuffer();
    case 'png':
      return img.png().toBuffer();
  }
}

// Attach runtime metrics as non-enumerable properties so deepEqual on deterministic fields stays stable.
function attachStats<T extends object>(target: T, durationMs: number, evaluations: number): T {
  Object.defineProperties(target, {
    durationMs: { value: durationMs, enumerable: false, configurable: true },
    evaluations: { value: evaluations, enumerable: false, configurable: true },
  });
  return target;
}

async function encodeWidth<F extends OutputFormat>(
  inputBytes: number,
  config: ReturnType<typeof validate<F>>,
  decoded: DecodedImage,
  startedAt: number,
): Promise<OptimizedImage<F>> {
  const { format, qualities, minSsim, maxSsimDimension, onThresholdFailure, maxOutputBytes } = config;
  const { data, info, inputFormat } = decoded;
  const { width, height } = info;
  const maxDim = maxDimension(format);
  if (width > maxDim || height > maxDim)
    throw new OptimizerError('LIMIT_EXCEEDED', `${format.toUpperCase()} dimensions exceed ${maxDim} pixels`);
  if (info.channels !== 4 || data.length !== width * height * 4)
    throw new OptimizerError('PROCESSING_FAILED', 'Expected an RGBA reference');
  if (format === 'jpeg' && hasNonOpaqueAlpha(data))
    throw new OptimizerError('UNSUPPORTED_FORMAT', 'JPEG output does not support non-opaque alpha');

  const raw = { width, height, channels: 4 as const };
  const resizeForSsim = Math.max(width, height) > maxSsimDimension;
  async function prepareSsim(pixels: Buffer) {
    // SSIM.js allocates full-size grayscale arrays before its internal downsampling.
    const prepared = resizeForSsim
      ? await sharp(pixels, { raw }).resize({
          width: maxSsimDimension, height: maxSsimDimension, fit: 'inside', kernel: 'lanczos3',
          withoutEnlargement: true,
        }).raw().toBuffer({ resolveWithObject: true })
      : { data: pixels, info: raw };
    const { buffer, byteOffset, length } = prepared.data;
    return { width: prepared.info.width, height: prepared.info.height,
      data: new Uint8ClampedArray(buffer, byteOffset, length) };
  }
  let reference: Awaited<ReturnType<typeof prepareSsim>> | undefined;
  let evaluations = 0;

  async function candidate(quality?: number): Promise<Omit<OptimizedImage<F>, 'durationMs' | 'evaluations'>> {
    evaluations++;
    try {
      const buffer = await encodeBuffer(data, raw, format, quality);
      const decodedCandidate = await sharp(buffer).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (decodedCandidate.info.width !== width || decodedCandidate.info.height !== height || decodedCandidate.info.channels !== 4)
        throw new Error(`Unexpected ${format} dimensions or channels`);
      reference ??= await prepareSsim(data);
      const { width: measurementWidth, height: measurementHeight } = reference;
      const score = ssim(reference, await prepareSsim(decodedCandidate.data), {
        downsample: false, windowSize: Math.min(11, measurementWidth, measurementHeight),
      }).mssim;
      if (!Number.isFinite(score)) throw new Error('Non-finite SSIM');
      // Floating point roundoff can put an identical comparison just above 1.
      const actualSsim = Math.min(1, score);
      const bytesSaved = inputBytes - buffer.length;
      return { buffer, format, width, height, quality: quality ?? 100, lossless: quality === undefined,
        originalSize: inputBytes, optimizedSize: buffer.length, bytesSaved,
        compressionPercentage: 100 * bytesSaved / inputBytes,
        compressionRatio: buffer.length / inputBytes, inputFormat,
        ssim: actualSsim, actualSsim, measurementWidth, measurementHeight,
        targetSsim: minSsim, thresholdMet: actualSsim >= minSsim,
        sizeTargetMet: maxOutputBytes === undefined || buffer.length <= maxOutputBytes };
    } catch (cause) {
      throw new OptimizerError('PROCESSING_FAILED', `Cannot encode or measure ${format}`, { cause });
    }
  }

  let best: Awaited<ReturnType<typeof candidate>> | undefined;
  let bestSsim: Awaited<ReturnType<typeof candidate>> | undefined;
  let first: Awaited<ReturnType<typeof candidate>> | undefined;
  for (const quality of qualities) {
    const result = await candidate(quality);
    first ??= result;
    if (result.thresholdMet) {
      if (!bestSsim || result.buffer.length < bestSsim.buffer.length) bestSsim = result;
      if (result.sizeTargetMet && (!best || result.buffer.length < best.buffer.length)) best = result;
    }
  }
  const fallback = best ?? (onThresholdFailure === 'lossless' || !first ? await candidate() : bestSsim ?? first);
  if ((!fallback.thresholdMet || !fallback.sizeTargetMet) && onThresholdFailure === 'throw') {
    const reasons: string[] = [];
    if (!fallback.thresholdMet) reasons.push(`Measured SSIM ${fallback.ssim} below target ${minSsim}`);
    if (!fallback.sizeTargetMet) reasons.push(`Output size ${fallback.optimizedSize} exceeds maxOutputBytes ${maxOutputBytes}`);
    throw new OptimizerError('THRESHOLD_NOT_MET', reasons.join('; '));
  }
  return attachStats(fallback as OptimizedImage<F>, Math.max(0, performance.now() - startedAt), evaluations);
}

/** Select the smallest qualifying image on the evaluated grid. Ties prefer higher quality. */
export async function optimize(
  input: Buffer,
  options?: OptimizeOptions<'webp'>,
): Promise<OptimizedImage<'webp'>>;
export async function optimize<F extends OutputFormat>(
  input: Buffer,
  options: OptimizeOptions<F> & { format: F },
): Promise<OptimizedImage<F>>;
export async function optimize(
  input: Buffer,
  options: OptimizeOptions<OutputFormat>,
): Promise<OptimizedImage<OutputFormat>>;
export async function optimize<F extends OutputFormat = 'webp'>(
  input: Buffer,
  options?: OptimizeOptions<F>,
): Promise<OptimizedImage<F>> {
  const opts = options === undefined ? ({} as OptimizeOptions<F>) : options;
  const config = validate(input, opts, 1);
  const { width } = opts;
  if (width !== undefined) integer('width', width, maxDimension(config.format));
  const startedAt = performance.now();
  const decoded = await decode(input, config.maxInputPixels, width);
  return encodeWidth(input.length, config, decoded, startedAt);
}

/** One optimized image per width, sequentially and in input order. */
export async function variants(
  input: Buffer,
  widths: number[],
  options?: VariantOptions<'webp'>,
): Promise<(OptimizedImage<'webp'> & { requestedWidth: number })[]>;
export async function variants<F extends OutputFormat>(
  input: Buffer,
  widths: number[],
  options: VariantOptions<F> & { format: F },
): Promise<(OptimizedImage<F> & { requestedWidth: number })[]>;
export async function variants(
  input: Buffer,
  widths: number[],
  options: VariantOptions<OutputFormat>,
): Promise<(OptimizedImage<OutputFormat> & { requestedWidth: number })[]>;
export async function variants<F extends OutputFormat = 'webp'>(
  input: Buffer,
  widths: number[],
  options?: VariantOptions<F>,
): Promise<(OptimizedImage<F> & { requestedWidth: number })[]> {
  const opts = options === undefined ? ({} as VariantOptions<F>) : options;
  if (!Array.isArray(widths) || !widths.length)
    throw new OptimizerError('INVALID_OPTIONS', 'Expected a non-empty array of widths');
  const config = validate(input, opts, widths.length, true);
  if ('width' in opts) throw new OptimizerError('INVALID_OPTIONS', 'Pass widths separately');
  const requested = [...widths];
  const maxDim = maxDimension(config.format);
  for (const width of requested) integer('width', width, maxDim);
  const out: (OptimizedImage<F> & { requestedWidth: number })[] = [];
  let shared: DecodedImage | undefined;
  for (const requestedWidth of requested) {
    const startedAt = performance.now();
    let decoded: DecodedImage;
    if (config.reuseDecoded) {
      if (!shared) {
        shared = await decode(input, config.maxInputPixels);
        if (shared.info.channels !== 4 || shared.data.length !== shared.info.width * shared.info.height * 4)
          throw new OptimizerError('PROCESSING_FAILED', 'Expected an RGBA reference');
      }
      decoded = await resizeDecoded(shared, requestedWidth);
    } else {
      decoded = await decode(input, config.maxInputPixels, requestedWidth);
    }
    const result = await encodeWidth(input.length, config, decoded, startedAt);
    const item = { requestedWidth, ...result } as OptimizedImage<F> & { requestedWidth: number };
    out.push(attachStats(item, result.durationMs, result.evaluations));
  }
  return out;
}
