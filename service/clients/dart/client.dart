import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

const int maxInputBytes = 16 * 1024 * 1024;
const int maxResponseBytes = 32 * 1024 * 1024;
const Set<String> _loopbackHosts = {'127.0.0.1', 'localhost', '::1'};
const Set<String> _allowedFormats = {'webp', 'jpeg', 'png', 'avif'};
const Set<String> _allowedThresholdPolicies = {
  'best-effort',
  'lossless',
  'throw',
};

class ImageOptimizerException implements Exception {
  final String code;
  final String message;
  final int? statusCode;

  const ImageOptimizerException(this.code, this.message, {this.statusCode});

  @override
  String toString() => statusCode == null
      ? 'ImageOptimizerException($code): $message'
      : 'ImageOptimizerException($code, HTTP $statusCode): $message';
}

class OptimizeOptions {
  final String? format;
  final int? width;
  final double? minSsim;
  final int? maxSsimDimension;
  final int? maxQuality;
  final int? minQuality;
  final int? step;
  final bool? lossless;
  final String? onThresholdFailure;
  final int? maxOutputBytes;

  const OptimizeOptions({
    this.format,
    this.width,
    this.minSsim,
    this.maxSsimDimension,
    this.maxQuality,
    this.minQuality,
    this.step,
    this.lossless,
    this.onThresholdFailure,
    this.maxOutputBytes,
  });

  Map<String, Object?> toJson() => _buildOptionsJson(
        format: format,
        width: width,
        minSsim: minSsim,
        maxSsimDimension: maxSsimDimension,
        maxQuality: maxQuality,
        minQuality: minQuality,
        step: step,
        lossless: lossless,
        onThresholdFailure: onThresholdFailure,
        maxOutputBytes: maxOutputBytes,
      );
}

class VariantsOptions {
  final String? format;
  final double? minSsim;
  final int? maxSsimDimension;
  final int? maxQuality;
  final int? minQuality;
  final int? step;
  final bool? lossless;
  final String? onThresholdFailure;
  final int? maxOutputBytes;

  const VariantsOptions({
    this.format,
    this.minSsim,
    this.maxSsimDimension,
    this.maxQuality,
    this.minQuality,
    this.step,
    this.lossless,
    this.onThresholdFailure,
    this.maxOutputBytes,
  });

  Map<String, Object?> toJson() => _buildOptionsJson(
        format: format,
        minSsim: minSsim,
        maxSsimDimension: maxSsimDimension,
        maxQuality: maxQuality,
        minQuality: minQuality,
        step: step,
        lossless: lossless,
        onThresholdFailure: onThresholdFailure,
        maxOutputBytes: maxOutputBytes,
      );
}

Map<String, Object?> _buildOptionsJson({
  String? format,
  int? width,
  double? minSsim,
  int? maxSsimDimension,
  int? maxQuality,
  int? minQuality,
  int? step,
  bool? lossless,
  String? onThresholdFailure,
  int? maxOutputBytes,
}) {
  if (format != null && !_allowedFormats.contains(format)) {
    throw ArgumentError.value(format, 'format', 'Unsupported output format');
  }
  if (width != null && (width < 1 || width > 16383)) {
    throw RangeError.range(width, 1, 16383, 'width');
  }
  if (minSsim != null && (minSsim.isNaN || minSsim < 0 || minSsim > 1)) {
    throw ArgumentError.value(minSsim, 'minSsim', 'Must be between 0 and 1');
  }
  if (maxSsimDimension != null &&
      (maxSsimDimension < 1 || maxSsimDimension > 1024)) {
    throw RangeError.range(maxSsimDimension, 1, 1024, 'maxSsimDimension');
  }
  if (maxQuality != null && (maxQuality < 1 || maxQuality > 100)) {
    throw RangeError.range(maxQuality, 1, 100, 'maxQuality');
  }
  if (minQuality != null && (minQuality < 1 || minQuality > 100)) {
    throw RangeError.range(minQuality, 1, 100, 'minQuality');
  }
  if (step != null && step < 1) {
    throw ArgumentError.value(step, 'step', 'Must be >= 1');
  }
  if (onThresholdFailure != null &&
      !_allowedThresholdPolicies.contains(onThresholdFailure)) {
    throw ArgumentError.value(
      onThresholdFailure,
      'onThresholdFailure',
      'Unsupported threshold policy',
    );
  }
  if (maxOutputBytes != null && maxOutputBytes < 1) {
    throw ArgumentError.value(maxOutputBytes, 'maxOutputBytes', 'Must be >= 1');
  }

  return <String, Object?>{
    if (format != null) 'format': format,
    if (width != null) 'width': width,
    if (minSsim != null) 'minSsim': minSsim,
    if (maxSsimDimension != null) 'maxSsimDimension': maxSsimDimension,
    if (maxQuality != null) 'maxQuality': maxQuality,
    if (minQuality != null) 'minQuality': minQuality,
    if (step != null) 'step': step,
    if (lossless != null) 'lossless': lossless,
    if (onThresholdFailure != null) 'onThresholdFailure': onThresholdFailure,
    if (maxOutputBytes != null) 'maxOutputBytes': maxOutputBytes,
  };
}

class OptimizeResult {
  final Uint8List bytes;
  final String dataBase64;
  final String format;
  final int width;
  final int height;
  final int quality;
  final bool lossless;
  final double ssim;
  final double actualSsim;
  final int measurementWidth;
  final int measurementHeight;
  final double targetSsim;
  final bool thresholdMet;
  final bool sizeTargetMet;
  final int originalSize;
  final int optimizedSize;
  final int bytesSaved;
  final double compressionPercentage;
  final double compressionRatio;
  final String inputFormat;
  final double durationMs;
  final int evaluations;

  const OptimizeResult({
    required this.bytes,
    required this.dataBase64,
    required this.format,
    required this.width,
    required this.height,
    required this.quality,
    required this.lossless,
    required this.ssim,
    required this.actualSsim,
    required this.measurementWidth,
    required this.measurementHeight,
    required this.targetSsim,
    required this.thresholdMet,
    required this.sizeTargetMet,
    required this.originalSize,
    required this.optimizedSize,
    required this.bytesSaved,
    required this.compressionPercentage,
    required this.compressionRatio,
    required this.inputFormat,
    required this.durationMs,
    required this.evaluations,
  });

  factory OptimizeResult.fromJson(Map<String, dynamic> json) {
    final dataBase64 = _requireString(json, 'dataBase64');
    final Uint8List decoded;
    try {
      decoded = base64Decode(dataBase64);
    } on FormatException {
      throw const ImageOptimizerException(
        'invalid_response',
        'Response dataBase64 is not valid base64',
      );
    }
    if (decoded.isEmpty) {
      throw const ImageOptimizerException(
        'invalid_response',
        'Response dataBase64 decoded to empty bytes',
      );
    }

    final format = _requireString(json, 'format');
    if (!_allowedFormats.contains(format)) {
      throw ImageOptimizerException(
        'invalid_response',
        'Unexpected output format: $format',
      );
    }

    final width = _requireInt(json, 'width', min: 1);
    final height = _requireInt(json, 'height', min: 1);
    final ssim = _requireUnitInterval(json, 'ssim');
    final actualSsim = _requireUnitInterval(json, 'actualSsim');
    final targetSsim = _requireUnitInterval(json, 'targetSsim');

    return OptimizeResult(
      bytes: decoded,
      dataBase64: dataBase64,
      format: format,
      width: width,
      height: height,
      quality: _requireInt(json, 'quality', min: 0),
      lossless: _requireBool(json, 'lossless'),
      ssim: ssim,
      actualSsim: actualSsim,
      measurementWidth: _requireInt(json, 'measurementWidth', min: 1),
      measurementHeight: _requireInt(json, 'measurementHeight', min: 1),
      targetSsim: targetSsim,
      thresholdMet: _requireBool(json, 'thresholdMet'),
      sizeTargetMet: _requireBool(json, 'sizeTargetMet'),
      originalSize: _requireInt(json, 'originalSize', min: 0),
      optimizedSize: _requireInt(json, 'optimizedSize', min: 1),
      bytesSaved: _requireInt(json, 'bytesSaved'),
      compressionPercentage: _requireDouble(json, 'compressionPercentage'),
      compressionRatio: _requireDouble(json, 'compressionRatio'),
      inputFormat: _requireString(json, 'inputFormat'),
      durationMs: _requireDouble(json, 'durationMs', min: 0),
      evaluations: _requireInt(json, 'evaluations', min: 0),
    );
  }
}

class VariantResult extends OptimizeResult {
  final int requestedWidth;

  const VariantResult({
    required this.requestedWidth,
    required super.bytes,
    required super.dataBase64,
    required super.format,
    required super.width,
    required super.height,
    required super.quality,
    required super.lossless,
    required super.ssim,
    required super.actualSsim,
    required super.measurementWidth,
    required super.measurementHeight,
    required super.targetSsim,
    required super.thresholdMet,
    required super.sizeTargetMet,
    required super.originalSize,
    required super.optimizedSize,
    required super.bytesSaved,
    required super.compressionPercentage,
    required super.compressionRatio,
    required super.inputFormat,
    required super.durationMs,
    required super.evaluations,
  });

  factory VariantResult.fromJson(Map<String, dynamic> json) {
    final base = OptimizeResult.fromJson(json);
    return VariantResult(
      requestedWidth: _requireInt(json, 'requestedWidth', min: 1),
      bytes: base.bytes,
      dataBase64: base.dataBase64,
      format: base.format,
      width: base.width,
      height: base.height,
      quality: base.quality,
      lossless: base.lossless,
      ssim: base.ssim,
      actualSsim: base.actualSsim,
      measurementWidth: base.measurementWidth,
      measurementHeight: base.measurementHeight,
      targetSsim: base.targetSsim,
      thresholdMet: base.thresholdMet,
      sizeTargetMet: base.sizeTargetMet,
      originalSize: base.originalSize,
      optimizedSize: base.optimizedSize,
      bytesSaved: base.bytesSaved,
      compressionPercentage: base.compressionPercentage,
      compressionRatio: base.compressionRatio,
      inputFormat: base.inputFormat,
      durationMs: base.durationMs,
      evaluations: base.evaluations,
    );
  }
}

class ImageOptimizerClient {
  final Uri origin;
  final String? _bearerToken;
  final Duration timeout;

  ImageOptimizerClient(String origin, {
    String? bearerToken,
    this.timeout = const Duration(seconds: 30),
  })  : origin = _validateOrigin(origin),
        _bearerToken = (bearerToken == null || bearerToken.isEmpty)
            ? null
            : bearerToken {
    if (timeout <= Duration.zero) {
      throw ArgumentError.value(timeout, 'timeout', 'Must be > Duration.zero');
    }
  }

  Future<OptimizeResult> optimize(
    Uint8List imageBytes, {
    OptimizeOptions? options,
  }) async {
    _validateInputBytes(imageBytes);
    final opts = options?.toJson();
    final payload = <String, Object?>{
      'imageBase64': base64Encode(imageBytes),
      if (opts != null && opts.isNotEmpty) 'options': opts,
    };
    final json = await _postJson('/v1/optimize', payload);
    return OptimizeResult.fromJson(json);
  }

  Future<List<VariantResult>> variants(
    Uint8List imageBytes, {
    required List<int> widths,
    VariantsOptions? options,
  }) async {
    _validateInputBytes(imageBytes);
    if (widths.isEmpty || widths.length > 8) {
      throw ArgumentError.value(widths, 'widths', 'Must contain 1..8 widths');
    }
    for (final w in widths) {
      if (w < 1 || w > 16383) {
        throw RangeError.range(w, 1, 16383, 'widths');
      }
    }
    final opts = options?.toJson();
    final payload = <String, Object?>{
      'imageBase64': base64Encode(imageBytes),
      'widths': widths,
      if (opts != null && opts.isNotEmpty) 'options': opts,
    };
    final json = await _postJson('/v1/variants', payload);
    final rawVariants = json['variants'];
    if (rawVariants is! List) {
      throw const ImageOptimizerException(
        'invalid_response',
        'Missing variants array',
      );
    }
    final results = <VariantResult>[];
    for (final item in rawVariants) {
      if (item is! Map<String, dynamic>) {
        throw const ImageOptimizerException(
          'invalid_response',
          'Variant entry must be an object',
        );
      }
      results.add(VariantResult.fromJson(item));
    }
    return results;
  }

  Future<Map<String, dynamic>> _postJson(
    String path,
    Map<String, Object?> body,
  ) async {
    final client = HttpClient()
      ..findProxy = ((_) => 'DIRECT')
      ..connectionTimeout = timeout;
    var timedOut = false;
    final timer = Timer(timeout, () {
      timedOut = true;
      client.close(force: true);
    });

    try {
      final uri = origin.replace(path: path);
      final request = await client.postUrl(uri);
      request.followRedirects = false;
      request.maxRedirects = 0;
      request.headers.contentType = ContentType.json;
      if (_bearerToken != null) {
        request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $_bearerToken');
      }
      request.add(utf8.encode(jsonEncode(body)));

      final response = await request.close();
      if (response.statusCode >= 300 && response.statusCode < 400) {
        throw ImageOptimizerException(
          'redirect_rejected',
          'HTTP redirects are disabled',
          statusCode: response.statusCode,
        );
      }

      final bytes = await _readBoundedResponse(response, client);
      final decoded = _decodeJsonObject(bytes, response.statusCode);

      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw _parseErrorResponse(decoded, response.statusCode);
      }
      return decoded;
    } on ImageOptimizerException {
      rethrow;
    } catch (e) {
      if (timedOut) {
        throw ImageOptimizerException(
          'timeout',
          'Request exceeded ${timeout.inMilliseconds}ms deadline',
        );
      }
      throw ImageOptimizerException('transport_error', e.runtimeType.toString());
    } finally {
      timer.cancel();
      client.close(force: true);
    }
  }
}

Uri _validateOrigin(String raw) {
  if (raw.contains('?') || raw.contains('#')) {
    throw ArgumentError.value(raw, 'origin', 'Query and fragment are not allowed');
  }
  final uri = Uri.tryParse(raw);
  if (uri == null || uri.scheme != 'http') {
    throw ArgumentError.value(raw, 'origin', 'Only http:// loopback origins are allowed');
  }
  if (uri.userInfo.isNotEmpty) {
    throw ArgumentError.value(raw, 'origin', 'Credentials are not allowed in origin');
  }
  if (uri.path.isNotEmpty) {
    throw ArgumentError.value(raw, 'origin', 'Origin must not contain a path');
  }
  if (!_loopbackHosts.contains(uri.host.toLowerCase())) {
    throw ArgumentError.value(raw, 'origin', 'Host must be 127.0.0.1, localhost, or [::1]');
  }
  if (uri.hasPort && (uri.port < 1 || uri.port > 65535)) {
    throw ArgumentError.value(raw, 'origin', 'Invalid port');
  }
  return uri;
}

void _validateInputBytes(Uint8List bytes) {
  if (bytes.isEmpty) {
    throw ArgumentError.value(bytes.length, 'imageBytes', 'Input bytes cannot be empty');
  }
  if (bytes.length > maxInputBytes) {
    throw ArgumentError.value(
      bytes.length,
      'imageBytes',
      'Input exceeds 16 MiB limit',
    );
  }
}

Future<Uint8List> _readBoundedResponse(
  HttpClientResponse response,
  HttpClient client,
) async {
  if (response.contentLength > maxResponseBytes) {
    client.close(force: true);
    throw const ImageOptimizerException(
      'response_too_large',
      'Response Content-Length exceeds 32 MiB limit',
    );
  }

  final builder = BytesBuilder(copy: false);
  var total = 0;
  await for (final chunk in response) {
    total += chunk.length;
    if (total > maxResponseBytes) {
      client.close(force: true);
      throw const ImageOptimizerException(
        'response_too_large',
        'Response body exceeds 32 MiB limit',
      );
    }
    builder.add(chunk);
  }
  return builder.takeBytes();
}

Map<String, dynamic> _decodeJsonObject(Uint8List bytes, int statusCode) {
  try {
    final parsed = jsonDecode(utf8.decode(bytes));
    if (parsed is Map<String, dynamic>) return parsed;
  } catch (_) {
    if (statusCode < 200 || statusCode >= 300) {
      throw ImageOptimizerException(
        'http_error',
        'Request failed with HTTP $statusCode',
        statusCode: statusCode,
      );
    }
  }
  throw ImageOptimizerException(
    'invalid_response',
    'Expected JSON object response (HTTP $statusCode)',
    statusCode: statusCode,
  );
}

ImageOptimizerException _parseErrorResponse(
  Map<String, dynamic> json,
  int statusCode,
) {
  final err = json['error'];
  if (err is Map<String, dynamic>) {
    final code = err['code'];
    final message = err['message'];
    if (code is String && code.isNotEmpty && message is String && message.isNotEmpty) {
      return ImageOptimizerException(code, message, statusCode: statusCode);
    }
  }
  return ImageOptimizerException(
    'http_error',
    'Request failed with HTTP $statusCode',
    statusCode: statusCode,
  );
}

String _requireString(Map<String, dynamic> json, String key) {
  final v = json[key];
  if (v is String && v.isNotEmpty) return v;
  throw ImageOptimizerException('invalid_response', 'Missing or invalid $key');
}

bool _requireBool(Map<String, dynamic> json, String key) {
  final v = json[key];
  if (v is bool) return v;
  throw ImageOptimizerException('invalid_response', 'Missing or invalid $key');
}

int _requireInt(Map<String, dynamic> json, String key, {int? min}) {
  final v = json[key];
  if (v is int && (min == null || v >= min)) return v;
  throw ImageOptimizerException('invalid_response', 'Missing or invalid $key');
}

double _requireDouble(Map<String, dynamic> json, String key, {double? min}) {
  final v = json[key];
  if (v is num) {
    final d = v.toDouble();
    if (d.isFinite && (min == null || d >= min)) return d;
  }
  throw ImageOptimizerException('invalid_response', 'Missing or invalid $key');
}

double _requireUnitInterval(Map<String, dynamic> json, String key) {
  final d = _requireDouble(json, key, min: 0);
  if (d <= 1) return d;
  throw ImageOptimizerException('invalid_response', '$key out of 0..1 range');
}
