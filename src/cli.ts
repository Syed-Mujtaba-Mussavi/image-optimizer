#!/usr/bin/env node
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import type { OptimizeOptions, OptimizerErrorCode, OutputFormat } from './index';

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const FAILURE_MODES = new Set(['best-effort', 'lossless', 'throw']);
const FORMAT_EXTENSIONS: Record<OutputFormat, readonly string[]> = {
  webp: ['.webp'],
  avif: ['.avif'],
  jpeg: ['.jpg', '.jpeg'],
  png: ['.png'],
};

const USAGE = [
  'Usage: image-optimizer-ssim <input> --output <path> [options]',
  '',
  'Options:',
  '  --output <path>                  Required destination matching format (no overwrite)',
  '  --format <fmt>                   webp (default) | avif | jpeg | png',
  '  --width <1..max>                 Optional max width after orientation',
  '  --min-ssim <0..1>                Optional SSIM target (default 0.98)',
  '  --on-threshold-failure <mode>    best-effort | lossless | throw',
  '  --max-output-bytes <bytes>       Output byte target (writes unless --on-threshold-failure throw)',
  '  --min-quality <1..100>           Minimum codec quality (default 70)',
  '  --max-quality <1..100>           Maximum codec quality (default 90)',
  '  --step <int>                     Quality search step >= 1 (default 5)',
  '  --lossless                       Encode lossless directly (default for png)',
  '  --json                           Emit JSON output (default)',
  '  --version                        Show package version',
  '  --help                           Show this help message',
].join('\n');

class CliError extends Error {
  constructor(
    public readonly code: OptimizerErrorCode,
    message: string,
    public readonly exitCode: 1 | 2,
  ) {
    super(message);
  }
}

interface ParsedCli {
  help: boolean;
  version: boolean;
  json?: boolean;
  input: string;
  output: string;
  options: OptimizeOptions<OutputFormat>;
}

function maxDimensionForFormat(format: OutputFormat): number {
  if (format === 'webp') return 16383;
  if (format === 'jpeg' || format === 'avif') return 65535;
  return Number.MAX_SAFE_INTEGER;
}

function parseBoundedInt(flag: string, raw: string, max = Number.MAX_SAFE_INTEGER): number {
  if (!/^\d+$/.test(raw)) {
    throw new CliError('INVALID_OPTIONS', `${flag} must be an integer between 1 and ${max}`, 2);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new CliError('INVALID_OPTIONS', `${flag} must be an integer between 1 and ${max}`, 2);
  }
  return value;
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(__dirname, '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function parseCliArgs(argv: string[]): ParsedCli {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        output: { type: 'string' },
        format: { type: 'string' },
        width: { type: 'string' },
        'min-ssim': { type: 'string' },
        'on-threshold-failure': { type: 'string' },
        'max-output-bytes': { type: 'string' },
        'min-quality': { type: 'string' },
        'max-quality': { type: 'string' },
        step: { type: 'string' },
        lossless: { type: 'boolean' },
        json: { type: 'boolean' },
        version: { type: 'boolean' },
        help: { type: 'boolean' },
      },
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Invalid CLI arguments';
    throw new CliError('INVALID_OPTIONS', msg, 2);
  }

  const seen = new Set<string>();
  for (const token of parsed.tokens ?? []) {
    if (token.kind === 'option') {
      if (seen.has(token.name)) {
        throw new CliError('INVALID_OPTIONS', `Duplicate option: --${token.name}`, 2);
      }
      seen.add(token.name);
    }
  }

  const json = parsed.values.json === true;
  if (parsed.values.help === true) {
    return { help: true, version: false, json, input: '', output: '', options: {} };
  }
  if (parsed.values.version === true) {
    return { help: false, version: true, json, input: '', output: '', options: {} };
  }

  if (parsed.positionals.length !== 1 || parsed.positionals[0].length === 0) {
    throw new CliError('INVALID_OPTIONS', 'Exactly one input file path is required', 2);
  }
  const input = parsed.positionals[0];

  let format: OutputFormat = 'webp';
  if (typeof parsed.values.format === 'string') {
    if (!Object.prototype.hasOwnProperty.call(FORMAT_EXTENSIONS, parsed.values.format)) {
      throw new CliError('INVALID_OPTIONS', '--format must be webp, avif, jpeg, or png', 2);
    }
    format = parsed.values.format as OutputFormat;
  }

  const rawOutput = parsed.values.output;
  if (typeof rawOutput !== 'string' || rawOutput.length === 0) {
    throw new CliError('INVALID_OPTIONS', '--output <path> is required', 2);
  }
  const allowedExts = FORMAT_EXTENSIONS[format];
  const ext = path.extname(rawOutput).toLowerCase();
  const base = path.basename(rawOutput).toLowerCase();
  if (!allowedExts.includes(ext) || base === ext) {
    throw new CliError(
      'INVALID_OPTIONS',
      `--output must name a ${allowedExts.join(' or ')} file for format ${format}`,
      2,
    );
  }

  const options: OptimizeOptions<OutputFormat> = {};
  if (typeof parsed.values.format === 'string') {
    options.format = format;
  }

  if (typeof parsed.values.width === 'string') {
    options.width = parseBoundedInt('--width', parsed.values.width, maxDimensionForFormat(format));
  }

  if (typeof parsed.values['min-ssim'] === 'string') {
    const raw = parsed.values['min-ssim'];
    const minSsim = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(minSsim) || minSsim < 0 || minSsim > 1) {
      throw new CliError('INVALID_OPTIONS', '--min-ssim must be a finite number between 0 and 1', 2);
    }
    options.minSsim = minSsim;
  }

  if (typeof parsed.values['on-threshold-failure'] === 'string') {
    const mode = parsed.values['on-threshold-failure'];
    if (!FAILURE_MODES.has(mode)) {
      throw new CliError('INVALID_OPTIONS', '--on-threshold-failure must be best-effort, lossless, or throw', 2);
    }
    options.onThresholdFailure = mode as OptimizeOptions<OutputFormat>['onThresholdFailure'];
  }

  if (typeof parsed.values['max-output-bytes'] === 'string') {
    options.maxOutputBytes = parseBoundedInt('--max-output-bytes', parsed.values['max-output-bytes']);
  }
  if (typeof parsed.values['min-quality'] === 'string') {
    options.minQuality = parseBoundedInt('--min-quality', parsed.values['min-quality'], 100);
  }
  if (typeof parsed.values['max-quality'] === 'string') {
    options.maxQuality = parseBoundedInt('--max-quality', parsed.values['max-quality'], 100);
  }
  if (typeof parsed.values.step === 'string') {
    options.step = parseBoundedInt('--step', parsed.values.step);
  }
  if (parsed.values.lossless === true) {
    options.lossless = true;
  }

  if ((options.minQuality ?? 70) > (options.maxQuality ?? 90)) {
    throw new CliError('INVALID_OPTIONS', '--min-quality must not exceed --max-quality', 2);
  }
  const effectiveLossless = options.lossless === true || format === 'png';
  if (format === 'jpeg' && (effectiveLossless || options.onThresholdFailure === 'lossless')) {
    throw new CliError('INVALID_OPTIONS', 'JPEG does not support lossless mode', 2);
  }
  if (
    effectiveLossless &&
    (options.minQuality !== undefined ||
      options.maxQuality !== undefined ||
      options.step !== undefined ||
      options.onThresholdFailure === 'lossless')
  ) {
    throw new CliError(
      'INVALID_OPTIONS',
      'Direct lossless mode cannot use quality search options or lossless fallback',
      2,
    );
  }

  return { help: false, version: false, input, output: rawOutput, options };
}

function errnoCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code: unknown }).code === 'string'
    ? (err as { code: string }).code
    : undefined;
}

async function readRegularInputBounded(inputPath: string): Promise<Buffer> {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(inputPath, flags);
  } catch (err: unknown) {
    throw new CliError('INVALID_INPUT', `Cannot open input file (${errnoCode(err) ?? 'error'})`, 1);
  }

  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw new CliError('INVALID_INPUT', 'Input path must be a regular file', 1);
    }
    if (stat.size > MAX_INPUT_BYTES) {
      throw new CliError('LIMIT_EXCEEDED', 'Input file exceeds 16 MiB limit', 1);
    }

    const maxRead = MAX_INPUT_BYTES + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < maxRead) {
      const toRead = Math.min(READ_CHUNK_BYTES, maxRead - total);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > MAX_INPUT_BYTES) {
      throw new CliError('LIMIT_EXCEEDED', 'Input file exceeds 16 MiB limit', 1);
    }
    return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
  } finally {
    await fh.close().catch(() => {});
  }
}

async function ensureDestinationAvailable(inputPath: string, outputPath: string): Promise<void> {
  if (path.resolve(inputPath) === path.resolve(outputPath)) {
    throw new CliError('INVALID_INPUT', 'Input and output paths must differ', 1);
  }
  try {
    await fsp.lstat(outputPath);
    throw new CliError('INVALID_INPUT', 'Output path already exists', 1);
  } catch (err: unknown) {
    if (err instanceof CliError) throw err;
    if (errnoCode(err) !== 'ENOENT') {
      throw new CliError('INVALID_INPUT', 'Output path is not accessible', 1);
    }
  }
}

async function writeOutputExclusive(outputPath: string, data: Buffer): Promise<void> {
  const tempDir = await fsp.mkdtemp(path.join(path.dirname(outputPath), '.image-optimizer-'));
  const tempFile = path.join(tempDir, `out${path.extname(outputPath).toLowerCase() || '.tmp'}`);
  try {
    const outHandle = await fsp.open(tempFile, 'wx', 0o600);
    try {
      await outHandle.writeFile(data);
    } finally {
      await outHandle.close();
    }
    try {
      await fsp.link(tempFile, outputPath);
    } catch (err: unknown) {
      if (errnoCode(err) === 'EEXIST') {
        throw new CliError('INVALID_INPUT', 'Output path already exists', 1);
      }
      throw new CliError('PROCESSING_FAILED', 'Failed to publish output file via hard-link', 1);
    }
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

let OptimizerError: typeof import('./index').OptimizerError | undefined;

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(
      parsed.json
        ? `${JSON.stringify({ schemaVersion: 1, ok: true, help: USAGE })}\n`
        : `${USAGE}\n`,
    );
    return;
  }
  if (parsed.version) {
    const version = readPackageVersion();
    process.stdout.write(
      parsed.json
        ? `${JSON.stringify({ schemaVersion: 1, ok: true, version })}\n`
        : `${version}\n`,
    );
    return;
  }

  let canonicalParent: string;
  try {
    canonicalParent = await fsp.realpath(path.dirname(parsed.output));
  } catch {
    throw new CliError('INVALID_INPUT', 'Output directory is not accessible', 1);
  }
  const outputPath = path.join(canonicalParent, path.basename(parsed.output));

  await ensureDestinationAvailable(parsed.input, outputPath);
  const inputBuffer = await readRegularInputBounded(parsed.input);
  let optimizer: typeof import('./index');
  try {
    optimizer = require('./index') as typeof import('./index');
  } catch (err: unknown) {
    if (
      errnoCode(err) === 'MODULE_NOT_FOUND' &&
      err instanceof Error &&
      err.message.split('\n', 1)[0] === "Cannot find module 'sharp'"
    ) {
      throw new CliError(
        'PROCESSING_FAILED',
        'Missing Sharp peer dependency. Install sharp alongside image-optimizer-ssim.',
        1,
      );
    }
    throw err;
  }
  OptimizerError = optimizer.OptimizerError;
  const { optimize } = optimizer;
  const result = await optimize(inputBuffer, parsed.options);

  await writeOutputExclusive(outputPath, result.buffer);

  const { buffer: _buffer, ...metadata } = result;
  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      ok: true,
      output: parsed.output,
      ...metadata,
      durationMs: result.durationMs,
      evaluations: result.evaluations,
    })}\n`,
  );
}

main().catch((err: unknown) => {
  let code: OptimizerErrorCode = 'PROCESSING_FAILED';
  let message = 'Unexpected error';
  let exitCode: 1 | 2 = 1;

  if (err instanceof CliError) {
    code = err.code;
    message = err.message;
    exitCode = err.exitCode;
  } else if (OptimizerError && err instanceof OptimizerError) {
    code = err.code;
    message = err.message;
    if (code === 'INVALID_OPTIONS') exitCode = 2;
  }

  process.stderr.write(`${JSON.stringify({ schemaVersion: 1, ok: false, error: { code, message } })}\n`);
  process.exitCode = exitCode;
});
