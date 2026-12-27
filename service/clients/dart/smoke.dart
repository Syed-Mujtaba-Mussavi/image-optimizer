import 'dart:io';
import 'dart:typed_data';

import 'client.dart';

void _assert(bool condition, String message) {
  if (!condition) {
    throw AssertionError(message);
  }
}

Future<void> _testInvalidOrigins() async {
  const invalidOrigins = [
    'https://127.0.0.1:8080',
    'http://example.com:8080',
    'http://user:pass@127.0.0.1:8080',
    'http://127.0.0.1:8080/v1',
    'http://127.0.0.1:8080?x=1',
    'http://127.0.0.1:8080#frag',
  ];
  for (final origin in invalidOrigins) {
    var threw = false;
    try {
      ImageOptimizerClient(origin);
    } on ArgumentError {
      threw = true;
    }
    _assert(threw, 'Expected ArgumentError for invalid origin: $origin');
  }
}

Future<void> _testRedirectRejection(Uint8List fixtureBytes) async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  var requestCount = 0;
  var followedRedirect = false;

  server.listen((req) async {
    requestCount++;
    if (req.uri.path == '/redirected') {
      followedRedirect = true;
      req.response.statusCode = HttpStatus.ok;
      await req.response.close();
      return;
    }
    req.response.statusCode = HttpStatus.found;
    req.response.headers.set(
      HttpHeaders.locationHeader,
      'http://127.0.0.1:${server.port}/redirected',
    );
    await req.response.close();
  });

  try {
    final client = ImageOptimizerClient('http://127.0.0.1:${server.port}');
    var rejected = false;
    try {
      await client.optimize(
        fixtureBytes,
        options: const OptimizeOptions(format: 'webp', width: 64),
      );
    } on ImageOptimizerException catch (e) {
      rejected = e.code == 'redirect_rejected' && e.statusCode == HttpStatus.found;
    }
    _assert(rejected, 'Expected redirect_rejected exception on 302 response');
    _assert(requestCount == 1, 'Expected exactly 1 request, got $requestCount');
    _assert(!followedRedirect, 'Client must not follow redirects');
  } finally {
    await server.close(force: true);
  }
}

Future<void> main(List<String> args) async {
  if (args.length != 1) {
    stderr.writeln('Usage: dart run smoke.dart <fixture-image-path>');
    exit(2);
  }

  final fixtureFile = File(args[0]);
  if (!await fixtureFile.exists()) {
    stderr.writeln('Fixture file not found: ${args[0]}');
    exit(2);
  }
  final fixtureBytes = await fixtureFile.readAsBytes();

  await _testInvalidOrigins();
  await _testRedirectRejection(fixtureBytes);

  final origin = Platform.environment['SERVICE_ORIGIN'] ?? 'http://127.0.0.1:8080';
  final token = Platform.environment['BEARER_TOKEN'];
  final client = ImageOptimizerClient(origin, bearerToken: token);

  final opt = await client.optimize(
    fixtureBytes,
    options: const OptimizeOptions(
      format: 'webp',
      width: 64,
      minSsim: 0.95,
      onThresholdFailure: 'throw',
    ),
  );
  _assert(opt.format == 'webp', 'Expected webp format, got ${opt.format}');
  _assert(opt.width == 64, 'Expected width == 64, got ${opt.width}');
  _assert(opt.height > 0, 'Expected height > 0');
  _assert(opt.bytes.isNotEmpty, 'Expected non-empty optimized bytes');
  _assert(opt.thresholdMet, 'Expected thresholdMet == true');
  _assert(opt.actualSsim >= opt.targetSsim, 'Expected actualSsim >= targetSsim');

  final variants = await client.variants(
    fixtureBytes,
    widths: const [32, 64],
    options: const VariantsOptions(
      format: 'webp',
      minSsim: 0.95,
      onThresholdFailure: 'throw',
    ),
  );
  _assert(variants.length == 2, 'Expected 2 variants, got ${variants.length}');
  _assert(variants[0].requestedWidth == 32, 'Expected first requestedWidth == 32');
  _assert(variants[0].width == 32, 'Expected first width == 32, got ${variants[0].width}');
  _assert(variants[0].format == 'webp', 'Expected first variant webp');
  _assert(variants[0].bytes.isNotEmpty, 'Expected first variant non-empty bytes');
  _assert(variants[0].thresholdMet, 'Expected first variant thresholdMet == true');

  _assert(variants[1].requestedWidth == 64, 'Expected second requestedWidth == 64');
  _assert(variants[1].width == 64, 'Expected second width == 64, got ${variants[1].width}');
  _assert(variants[1].format == 'webp', 'Expected second variant webp');
  _assert(variants[1].bytes.isNotEmpty, 'Expected second variant non-empty bytes');
  _assert(variants[1].thresholdMet, 'Expected second variant thresholdMet == true');

  stdout.writeln(
    'PASS optimize(${opt.width}x${opt.height}, ssim=${opt.actualSsim.toStringAsFixed(4)}) '
    'variants([32, 64]) invalidOrigin redirectRejected',
  );
}
