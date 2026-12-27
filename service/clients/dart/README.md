# Dart Client (Desktop / Server Sample)

Sample Dart client for the Image Optimizer HTTP service using `dart:io` (`HttpClient`).

> **Scope:** Intended for desktop and server Dart (`dart:io`), not browser Dart or a native mobile optimizer.

## Usage

Start the local-only service using the [service instructions](../../README.md).

The client takes a positional `origin` (default service port `8080`) and an optional `bearerToken`. Input image bytes are passed positionally as `Uint8List`; callers read image files themselves (for example, `File(...).readAsBytes()`).

```dart
import 'dart:io';

import 'client.dart';

Future<void> main() async {
  final inputBytes = await File('fixture.png').readAsBytes();

  final origin = Platform.environment['SERVICE_ORIGIN'] ?? 'http://127.0.0.1:8080';
  final token = Platform.environment['BEARER_TOKEN'];
  final client = ImageOptimizerClient(origin, bearerToken: token);

  final opt = await client.optimize(
    inputBytes,
    options: const OptimizeOptions(
      format: 'webp',
      width: 64,
      minSsim: 0.95,
      onThresholdFailure: 'throw',
    ),
  );
  print('Optimized: ${opt.width}x${opt.height}, bytes=${opt.bytes.length}, ssim=${opt.actualSsim}');

  final variants = await client.variants(
    inputBytes,
    widths: const [32, 64],
    options: const VariantsOptions(
      format: 'webp',
      minSsim: 0.95,
      onThresholdFailure: 'throw',
    ),
  );
  for (final v in variants) {
    print('Variant ${v.requestedWidth} -> ${v.width} (${v.format}): ${v.bytes.length} bytes');
  }
}
```

## Origin & Redirect Validation

- Invalid origins (such as non-loopback `http://` hosts, `https://`, credentials, paths, queries, or fragments) throw `ArgumentError`.
- HTTP redirects are not followed and throw `ImageOptimizerException` with `code == 'redirect_rejected'`.

## Verification

Run from the repository root:

```bash
dart analyze service/clients/dart/client.dart service/clients/dart/smoke.dart
bash service/clients/smoke-dart.sh
```

## Status

- **Local (`Dart 3.11.4` x64):** `dart analyze` passed with no issues; `smoke-dart.sh` passed against a 128x128 gradient fixture (`optimize(64x64, ssim=0.9749)`, `variants([32, 64])`, invalid origin rejection, and redirect rejection).
- **Hosted:** Pending.
