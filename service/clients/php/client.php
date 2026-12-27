<?php
declare(strict_types=1);

const DEFAULT_ORIGIN = 'http://127.0.0.1:8080';
const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];

function parse_local_origin(string $origin = DEFAULT_ORIGIN): string {
    if ($origin === '' || preg_match('/[\s\x00-\x1f]/', $origin) || str_contains($origin, '@') || str_contains($origin, '?') || str_contains($origin, '#')) {
        throw new InvalidArgumentException('Invalid origin URL');
    }
    $parts = parse_url($origin);
    if ($parts === false || empty($parts['scheme']) || empty($parts['host'])) {
        throw new InvalidArgumentException('Invalid origin URL');
    }
    $scheme = strtolower($parts['scheme']);
    if ($scheme !== 'http' && $scheme !== 'https') {
        throw new InvalidArgumentException("Unsupported scheme: {$scheme}");
    }
    if (isset($parts['user']) || isset($parts['pass'])) {
        throw new InvalidArgumentException('Origin must not contain credentials');
    }
    if (isset($parts['query']) || isset($parts['fragment']) || (isset($parts['path']) && $parts['path'] !== '' && $parts['path'] !== '/')) {
        throw new InvalidArgumentException('Origin must not contain path, query, or fragment');
    }
    $host = strtolower($parts['host']);
    if (!in_array($host, LOOPBACK_HOSTS, true)) {
        throw new InvalidArgumentException("Non-loopback origin rejected: {$host}");
    }
    $port = '';
    if (isset($parts['port'])) {
        if ($parts['port'] < 1 || $parts['port'] > 65535) {
            throw new InvalidArgumentException('Invalid port');
        }
        $port = ':' . $parts['port'];
    }
    return "{$scheme}://{$host}{$port}";
}

function get_bearer_token(): ?string {
    $token = getenv('BEARER_TOKEN');
    if ($token === false || $token === '') {
        return null;
    }
    if (preg_match('/\s/', $token)) {
        throw new InvalidArgumentException('BEARER_TOKEN must not contain whitespace');
    }
    return $token;
}

function normalize_format(string $fmt): string {
    $low = strtolower(trim($fmt));
    return $low === 'jpg' ? 'jpeg' : $low;
}

function is_valid_ssim(mixed $val): bool {
    return (is_int($val) || is_float($val)) && is_finite((float)$val) && $val >= 0 && $val <= 1;
}

function validate_item(array $item, array $options = []): array {
    $b64 = $item['dataBase64'] ?? null;
    if (
        !is_string($b64) ||
        $b64 === '' ||
        strlen($b64) > MAX_RESPONSE_BYTES ||
        strlen($b64) % 4 !== 0 ||
        !preg_match('/^[A-Za-z0-9+\/]+={0,2}$/D', $b64)
    ) {
        throw new RuntimeException('Missing or invalid dataBase64');
    }
    $data = base64_decode($b64, true);
    if ($data === false || $data === '' || strlen($data) > MAX_RESPONSE_BYTES || base64_encode($data) !== $b64) {
        throw new RuntimeException('Invalid dataBase64 encoding or size');
    }
    $w = $item['width'] ?? null;
    $h = $item['height'] ?? null;
    if (!is_int($w) || $w <= 0 || !is_int($h) || $h <= 0) {
        throw new RuntimeException('Invalid image dimensions in response');
    }
    if (array_key_exists('requestedWidth', $item) && $item['requestedWidth'] !== null && (!is_int($item['requestedWidth']) || $item['requestedWidth'] <= 0)) {
        throw new RuntimeException('Invalid requestedWidth in response');
    }
    $fmt = $item['format'] ?? null;
    if (!is_string($fmt) || !preg_match('/^[A-Za-z0-9]{1,16}$/D', $fmt)) {
        throw new RuntimeException('Missing or invalid format in response');
    }
    $opted = isset($options['format']) && is_string($options['format']) ? trim($options['format']) : '';
    if ($opted !== '' && strtolower($opted) !== 'auto' && normalize_format($fmt) !== normalize_format($opted)) {
        throw new RuntimeException("Response format {$fmt} does not match requested format {$opted}");
    }
    $actualSsim = array_key_exists('actualSsim', $item) ? $item['actualSsim'] : ($item['ssim'] ?? null);
    if (!is_valid_ssim($actualSsim)) {
        throw new RuntimeException('Invalid actualSsim metadata in response');
    }
    if (isset($item['targetSsim']) && !is_valid_ssim($item['targetSsim'])) {
        throw new RuntimeException('Invalid targetSsim metadata in response');
    }
    if (isset($item['thresholdMet']) && !is_bool($item['thresholdMet'])) {
        throw new RuntimeException('Invalid thresholdMet metadata in response');
    }
    if (isset($item['sizeTargetMet']) && !is_bool($item['sizeTargetMet'])) {
        throw new RuntimeException('Invalid sizeTargetMet metadata in response');
    }
    if (($options['strict'] ?? false) === true) {
        if (($item['thresholdMet'] ?? null) === false) {
            throw new RuntimeException("Strict SSIM target missed (actualSsim={$actualSsim})");
        }
        if (($item['sizeTargetMet'] ?? null) === false) {
            throw new RuntimeException('Strict size target missed');
        }
        $minSsim = $options['minSsim'] ?? null;
        if ((is_int($minSsim) || is_float($minSsim)) && $actualSsim < (float)$minSsim) {
            throw new RuntimeException("Strict actualSsim {$actualSsim} below requested minSsim {$minSsim}");
        }
        if (isset($item['targetSsim']) && $actualSsim < (float)$item['targetSsim']) {
            throw new RuntimeException("Strict actualSsim {$actualSsim} below targetSsim {$item['targetSsim']}");
        }
    }
    $item['actualSsim'] = $actualSsim;
    $item['data'] = $data;
    return $item;
}

function post_json(string $origin, string $route, array $payload, int $timeoutMs = DEFAULT_TIMEOUT_MS): array {
    if ($timeoutMs <= 0) {
        throw new InvalidArgumentException('timeoutMs must be > 0');
    }
    $base = parse_local_origin($origin);
    $headers = ['Content-Type: application/json'];
    $token = get_bearer_token();
    if ($token !== null) {
        $headers[] = "Authorization: Bearer {$token}";
    }
    $ch = curl_init($base . $route);
    $buf = '';
    $overflow = false;
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => json_encode($payload, JSON_THROW_ON_ERROR),
        CURLOPT_HTTPHEADER => $headers,
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_MAXREDIRS => 0,
        CURLOPT_PROXY => '',
        CURLOPT_NOPROXY => '*',
        CURLOPT_CONNECTTIMEOUT_MS => $timeoutMs,
        CURLOPT_TIMEOUT_MS => $timeoutMs,
        CURLOPT_RETURNTRANSFER => false,
        CURLOPT_WRITEFUNCTION => static function ($ch, string $chunk) use (&$buf, &$overflow): int {
            $len = strlen($chunk);
            if (strlen($buf) + $len > MAX_RESPONSE_BYTES) {
                $overflow = true;
                return 0;
            }
            $buf .= $chunk;
            return $len;
        },
    ]);
    $ok = curl_exec($ch);
    $status = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    $err = curl_error($ch);
    curl_close($ch);
    if ($overflow) {
        throw new RuntimeException('Response exceeds MAX_RESPONSE_BYTES');
    }
    if ($ok === false) {
        throw new RuntimeException("HTTP request failed: {$err}");
    }
    if ($status >= 300 && $status < 400) {
        throw new RuntimeException("Redirects are disabled (HTTP {$status})");
    }
    $parsed = json_decode($buf, true);
    if (!is_array($parsed)) {
        throw new RuntimeException("HTTP {$status}: invalid JSON response");
    }
    if ($status < 200 || $status >= 300) {
        $msg = $parsed['error']['message'] ?? "HTTP {$status}";
        $code = isset($parsed['error']['code']) ? $parsed['error']['code'] . ': ' : '';
        throw new RuntimeException($code . $msg);
    }
    return $parsed;
}

function read_local_image_bytes(string $path): string {
    if ($path === '' || str_contains($path, "\0") || preg_match('/^\s*(?:[a-z][a-z0-9+.-]*:\/\/|(?:data|blob|file|php|phar|glob|expect|zip|zlib):)/i', $path)) {
        throw new InvalidArgumentException('Only local file paths are allowed');
    }
    // Precheck before fopen avoids blocking on existing FIFOs; POSIX uses 'rbn' (O_NONBLOCK in PHP-8.4
    // main/streams/plain_wrapper.c) before fstat/dev+ino checks, falling back to 'rb' on Windows.
    clearstatcache(true, $path);
    $pre = @stat($path);
    if ($pre === false) {
        throw new InvalidArgumentException('Failed to open local input file');
    }
    if (($pre['mode'] & 0170000) !== 0100000) {
        throw new InvalidArgumentException('Input path is not a regular file');
    }
    if ($pre['size'] <= 0 || $pre['size'] > MAX_INPUT_BYTES) {
        throw new InvalidArgumentException('Input file size out of bounds');
    }
    $mode = PHP_OS_FAMILY === 'Windows' ? 'rb' : 'rbn';
    $fh = @fopen($path, $mode);
    if ($fh === false) {
        throw new InvalidArgumentException('Failed to open local input file');
    }
    try {
        $st = fstat($fh);
        if ($st === false || ($st['mode'] & 0170000) !== 0100000) {
            throw new InvalidArgumentException('Input path is not a regular file');
        }
        if (PHP_OS_FAMILY !== 'Windows' && ($pre['dev'] !== $st['dev'] || $pre['ino'] !== $st['ino'])) {
            throw new InvalidArgumentException('Input path changed during open');
        }
        if ($st['size'] <= 0 || $st['size'] > MAX_INPUT_BYTES) {
            throw new InvalidArgumentException('Input file size out of bounds');
        }
        $bytes = stream_get_contents($fh, MAX_INPUT_BYTES + 1);
        if ($bytes === false || $bytes === '' || strlen($bytes) > MAX_INPUT_BYTES) {
            throw new InvalidArgumentException('Input file size out of bounds');
        }
        return $bytes;
    } finally {
        fclose($fh);
    }
}

function write_exclusive(string $path, string $data): void {
    $fh = @fopen($path, 'xb');
    if ($fh === false) {
        throw new RuntimeException("Refusing to overwrite or cannot create: {$path}");
    }
    try {
        if (fwrite($fh, $data) !== strlen($data)) {
            throw new RuntimeException("Failed writing: {$path}");
        }
    } finally {
        fclose($fh);
    }
}

function wire_options(array $options): object {
    unset($options['strict']);
    return (object)$options;
}

function optimize_image(string $bytes, array $options = [], string $origin = DEFAULT_ORIGIN, int $timeoutMs = DEFAULT_TIMEOUT_MS): array {
    if ($bytes === '' || strlen($bytes) > MAX_INPUT_BYTES) {
        throw new InvalidArgumentException('Input size out of bounds');
    }
    $res = post_json($origin, '/v1/optimize', [
        'imageBase64' => base64_encode($bytes),
        'options' => wire_options($options),
    ], $timeoutMs);
    return validate_item($res, $options);
}

function image_variants(string $bytes, array $widths, array $options = [], string $origin = DEFAULT_ORIGIN, int $timeoutMs = DEFAULT_TIMEOUT_MS): array {
    if ($bytes === '' || strlen($bytes) > MAX_INPUT_BYTES) {
        throw new InvalidArgumentException('Input size out of bounds');
    }
    if ($widths === []) {
        throw new InvalidArgumentException('widths must be non-empty');
    }
    foreach ($widths as $w) {
        if (!is_int($w) || $w <= 0) {
            throw new InvalidArgumentException('widths must contain positive integers');
        }
    }
    $res = post_json($origin, '/v1/variants', [
        'imageBase64' => base64_encode($bytes),
        'widths' => array_values($widths),
        'options' => wire_options($options),
    ], $timeoutMs);
    if (!isset($res['variants']) || !is_array($res['variants'])) {
        throw new RuntimeException('Missing variants array in response');
    }
    return array_map(static function (mixed $v) use ($options): array {
        if (!is_array($v)) {
            throw new RuntimeException('Invalid variant item in response');
        }
        return validate_item($v, $options);
    }, $res['variants']);
}

if (PHP_SAPI === 'cli' && realpath($_SERVER['SCRIPT_FILENAME'] ?? '') === __FILE__) {
    try {
        $args = array_slice($argv, 1);
        $origin = getenv('SERVICE_ORIGIN') ?: DEFAULT_ORIGIN;
        if (count($args) >= 3 && $args[0] === 'optimize') {
            $opts = isset($args[3]) ? json_decode($args[3], true, 512, JSON_THROW_ON_ERROR) : [];
            $res = optimize_image(read_local_image_bytes($args[1]), $opts, $origin);
            write_exclusive($args[2], $res['data']);
            $summary = [
                'width' => $res['width'],
                'height' => $res['height'],
                'format' => $res['format'],
                'actualSsim' => $res['actualSsim'],
            ];
            foreach (['targetSsim', 'thresholdMet', 'sizeTargetMet'] as $k) {
                if (array_key_exists($k, $res)) {
                    $summary[$k] = $res[$k];
                }
            }
            echo json_encode($summary) . PHP_EOL;
            exit(0);
        }
        if (count($args) >= 4 && $args[0] === 'variants') {
            $widths = json_decode($args[2], false, 512, JSON_THROW_ON_ERROR);
            if (!is_array($widths)) {
                throw new InvalidArgumentException('widths must be a JSON array');
            }
            $seenWidths = [];
            foreach ($widths as $w) {
                if (!is_int($w) || $w <= 0) {
                    throw new InvalidArgumentException('widths must contain positive integers');
                }
                if (isset($seenWidths[$w])) {
                    throw new InvalidArgumentException("Duplicate CLI width: {$w}");
                }
                $seenWidths[$w] = true;
            }
            $opts = isset($args[4]) ? json_decode($args[4], true, 512, JSON_THROW_ON_ERROR) : [];
            $items = image_variants(read_local_image_bytes($args[1]), $widths, $opts, $origin);
            $seenFiles = [];
            $outFiles = [];
            foreach ($items as $item) {
                $w = $item['requestedWidth'] ?? $item['width'];
                $name = "{$w}.{$item['format']}";
                $key = strtolower($name);
                if (isset($seenFiles[$key])) {
                    throw new RuntimeException("Duplicate CLI output filename: {$name}");
                }
                $seenFiles[$key] = true;
                $outFiles[] = [$args[3] . DIRECTORY_SEPARATOR . $name, $item['data']];
            }
            if (!is_dir($args[3]) && !mkdir($args[3], 0755, true) && !is_dir($args[3])) {
                throw new RuntimeException('Failed to create output directory');
            }
            foreach ($outFiles as [$outPath, $data]) {
                write_exclusive($outPath, $data);
            }
            exit(0);
        }
        fwrite(STDERR, "Usage: client.php <optimize input out [optionsJson] | variants input widthsJson outDir [optionsJson]>\n");
        exit(2);
    } catch (Throwable $e) {
        fwrite(STDERR, $e->getMessage() . PHP_EOL);
        exit(1);
    }
}
