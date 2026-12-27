#!/usr/bin/env python3
from __future__ import annotations

import base64
import binascii
import json
import math
import os
import re
import stat
import sys
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_ORIGIN = "http://127.0.0.1:8080"
MAX_INPUT_BYTES = 16 * 1024 * 1024
MAX_RESPONSE_BYTES = 32 * 1024 * 1024
DEFAULT_TIMEOUT_S = 30.0
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
FORMAT_RE = re.compile(r"^[A-Za-z0-9]{1,16}$")
BASE64_RE = re.compile(r"^[A-Za-z0-9+/]+={0,2}$")
REMOTE_URI_RE = re.compile(r"^\s*(?:[a-z][a-z0-9+.-]*://|(?:data|blob|file):)", re.IGNORECASE)


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if fp is not None:
            fp.close()
        raise RuntimeError(f"Redirects are disabled (HTTP {code})")


_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())


def parse_local_origin(origin: str = DEFAULT_ORIGIN) -> str:
    if not isinstance(origin, str) or not origin or any(c.isspace() for c in origin):
        raise ValueError("Invalid origin URL")
    parsed = urllib.parse.urlparse(origin)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"Unsupported scheme: {parsed.scheme}")
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        raise ValueError("Origin must not contain credentials")
    if parsed.params or parsed.query or parsed.fragment or "?" in origin or "#" in origin or parsed.path not in ("", "/"):
        raise ValueError("Origin must not contain path, query, or fragment")
    host = (parsed.hostname or "").lower()
    if host not in LOOPBACK_HOSTS:
        raise ValueError(f"Non-loopback origin rejected: {host}")
    port = parsed.port
    if port is not None and not (1 <= port <= 65535):
        raise ValueError(f"Invalid port: {port}")
    host_out = f"[{host}]" if ":" in host else host
    port_out = f":{port}" if port is not None else ""
    return f"{parsed.scheme}://{host_out}{port_out}"


def _get_bearer_token() -> str | None:
    token = os.environ.get("BEARER_TOKEN")
    if not token:
        return None
    if re.search(r"\s", token):
        raise ValueError("BEARER_TOKEN must not contain whitespace")
    return token


def _normalize_format(fmt: str) -> str:
    low = fmt.strip().lower()
    return "jpeg" if low == "jpg" else low


def _is_valid_ssim(val: object) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val) and 0 <= val <= 1


def _validate_item(item: dict, options: dict | None = None) -> dict:
    if not isinstance(item, dict):
        raise ValueError("Invalid response item")
    b64 = item.get("dataBase64")
    if (
        not isinstance(b64, str)
        or not b64
        or len(b64) > MAX_RESPONSE_BYTES
        or len(b64) % 4 != 0
        or not BASE64_RE.fullmatch(b64)
    ):
        raise ValueError("Missing or invalid dataBase64")
    try:
        data = base64.b64decode(b64, validate=True)
    except binascii.Error as exc:
        raise ValueError("Invalid dataBase64 encoding") from exc
    if not data or len(data) > MAX_RESPONSE_BYTES:
        raise ValueError("Decoded image size out of bounds")
    w, h = item.get("width"), item.get("height")
    if not isinstance(w, int) or isinstance(w, bool) or w <= 0 or not isinstance(h, int) or isinstance(h, bool) or h <= 0:
        raise ValueError("Invalid image dimensions in response")
    rw = item.get("requestedWidth")
    if rw is not None and (not isinstance(rw, int) or isinstance(rw, bool) or rw <= 0):
        raise ValueError("Invalid requestedWidth in response")
    fmt = item.get("format")
    if not isinstance(fmt, str) or not FORMAT_RE.fullmatch(fmt):
        raise ValueError("Missing or invalid format in response")
    opts = options or {}
    opted_fmt = opts.get("format")
    if isinstance(opted_fmt, str):
        opted_clean = opted_fmt.strip()
        if opted_clean and opted_clean.lower() != "auto" and _normalize_format(fmt) != _normalize_format(opted_clean):
            raise ValueError(f"Response format {fmt} does not match requested format {opted_clean}")
    actual_ssim = item["actualSsim"] if "actualSsim" in item else item.get("ssim")
    if not _is_valid_ssim(actual_ssim):
        raise ValueError("Invalid actualSsim metadata in response")
    target_ssim = item.get("targetSsim")
    if target_ssim is not None and not _is_valid_ssim(target_ssim):
        raise ValueError("Invalid targetSsim metadata in response")
    threshold_met = item.get("thresholdMet")
    if threshold_met is not None and not isinstance(threshold_met, bool):
        raise ValueError("Invalid thresholdMet metadata in response")
    size_target_met = item.get("sizeTargetMet")
    if size_target_met is not None and not isinstance(size_target_met, bool):
        raise ValueError("Invalid sizeTargetMet metadata in response")
    if opts.get("strict") is True:
        if threshold_met is False:
            raise ValueError(f"Strict SSIM target missed (actualSsim={actual_ssim})")
        if size_target_met is False:
            raise ValueError("Strict size target missed")
        min_ssim = opts.get("minSsim")
        if isinstance(min_ssim, (int, float)) and not isinstance(min_ssim, bool) and actual_ssim < min_ssim:
            raise ValueError(f"Strict actualSsim {actual_ssim} below requested minSsim {min_ssim}")
        if target_ssim is not None and actual_ssim < target_ssim:
            raise ValueError(f"Strict actualSsim {actual_ssim} below targetSsim {target_ssim}")
    out = dict(item)
    out["actualSsim"] = actual_ssim
    out["data"] = data
    return out


def _post_json(origin: str, route: str, payload: dict, timeout_s: float = DEFAULT_TIMEOUT_S) -> dict:
    if not math.isfinite(timeout_s) or timeout_s <= 0:
        raise ValueError("timeout_s must be finite and > 0")
    base = parse_local_origin(origin)
    headers = {"Content-Type": "application/json"}
    token = _get_bearer_token()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(
        f"{base}{route}",
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with _OPENER.open(req, timeout=timeout_s) as resp:
            cl = resp.headers.get("Content-Length")
            if cl and cl.strip().isdigit() and int(cl) > MAX_RESPONSE_BYTES:
                raise ValueError(f"Response exceeds MAX_RESPONSE_BYTES ({MAX_RESPONSE_BYTES})")
            raw = resp.read(MAX_RESPONSE_BYTES + 1)
            if len(raw) > MAX_RESPONSE_BYTES:
                raise ValueError(f"Response exceeds MAX_RESPONSE_BYTES ({MAX_RESPONSE_BYTES})")
            parsed = json.loads(raw.decode("utf-8"))
            if not isinstance(parsed, dict):
                raise ValueError("Invalid JSON response: expected object")
            return parsed
    except urllib.error.HTTPError as err:
        try:
            raw = err.read(MAX_RESPONSE_BYTES + 1)
        finally:
            err.close()
        msg = f"HTTP {err.code}"
        try:
            parsed = json.loads(raw.decode("utf-8"))
            if isinstance(parsed, dict):
                e = parsed.get("error")
                if isinstance(e, dict) and e.get("message"):
                    code = f"{e['code']}: " if e.get("code") else ""
                    msg = f"{code}{e['message']}"
        except Exception:
            pass
        raise RuntimeError(msg) from None


def read_local_image_bytes(file_path: str) -> bytes:
    if not isinstance(file_path, str) or not file_path or "\x00" in file_path or REMOTE_URI_RE.match(file_path):
        raise ValueError("Only local file paths are allowed")
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    fd = os.open(file_path, flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("Input path is not a regular file")
        if st.st_size <= 0 or st.st_size > MAX_INPUT_BYTES:
            raise ValueError(f"Input file size {st.st_size} out of bounds (1..{MAX_INPUT_BYTES})")
        with os.fdopen(fd, "rb", closefd=False) as f:
            data = f.read(MAX_INPUT_BYTES + 1)
    finally:
        os.close(fd)
    if not data or len(data) > MAX_INPUT_BYTES:
        raise ValueError(f"Input file size {len(data)} out of bounds (1..{MAX_INPUT_BYTES})")
    return data


def _wire_options(opts: dict) -> dict:
    if "strict" not in opts:
        return opts
    return {k: v for k, v in opts.items() if k != "strict"}


def optimize(image_bytes: bytes, options: dict | None = None, origin: str = DEFAULT_ORIGIN, timeout_s: float = DEFAULT_TIMEOUT_S) -> dict:
    if not image_bytes or len(image_bytes) > MAX_INPUT_BYTES:
        raise ValueError(f"Input size {len(image_bytes)} out of bounds (1..{MAX_INPUT_BYTES})")
    opts = options if options is not None else {}
    if not isinstance(opts, dict):
        raise ValueError("options must be a dict")
    payload = {"imageBase64": base64.b64encode(image_bytes).decode("ascii"), "options": _wire_options(opts)}
    res = _post_json(origin, "/v1/optimize", payload, timeout_s)
    return _validate_item(res, opts)


def variants(image_bytes: bytes, widths: list[int], options: dict | None = None, origin: str = DEFAULT_ORIGIN, timeout_s: float = DEFAULT_TIMEOUT_S) -> list[dict]:
    if not image_bytes or len(image_bytes) > MAX_INPUT_BYTES:
        raise ValueError(f"Input size {len(image_bytes)} out of bounds (1..{MAX_INPUT_BYTES})")
    if not isinstance(widths, list) or not widths or not all(isinstance(w, int) and not isinstance(w, bool) and w > 0 for w in widths):
        raise ValueError("widths must be a non-empty list of positive integers")
    opts = options if options is not None else {}
    if not isinstance(opts, dict):
        raise ValueError("options must be a dict")
    payload = {"imageBase64": base64.b64encode(image_bytes).decode("ascii"), "widths": widths, "options": _wire_options(opts)}
    res = _post_json(origin, "/v1/variants", payload, timeout_s)
    if not isinstance(res, dict):
        raise ValueError("Missing variants array in response")
    items = res.get("variants")
    if not isinstance(items, list):
        raise ValueError("Missing variants array in response")
    return [_validate_item(v, opts) for v in items]


def _summarize_item(item: dict) -> dict:
    out = {"width": item["width"], "height": item["height"], "format": item["format"], "actualSsim": item["actualSsim"]}
    for key in ("targetSsim", "thresholdMet", "sizeTargetMet"):
        if key in item:
            out[key] = item[key]
    return out


def main() -> int:
    from pathlib import Path

    args = sys.argv[1:]
    origin = os.environ.get("SERVICE_ORIGIN", DEFAULT_ORIGIN)
    if len(args) >= 3 and args[0] == "optimize":
        opts = json.loads(args[3]) if len(args) > 3 else {}
        res = optimize(read_local_image_bytes(args[1]), opts, origin=origin)
        with open(args[2], "xb") as f:
            f.write(res["data"])
        print(json.dumps(_summarize_item(res)))
        return 0
    if len(args) >= 4 and args[0] == "variants":
        widths = json.loads(args[2])
        if not isinstance(widths, list) or not widths or not all(
            isinstance(w, int) and not isinstance(w, bool) and w > 0 for w in widths
        ):
            raise ValueError("widths must be a non-empty list of positive integers")
        if len(set(widths)) != len(widths):
            raise ValueError("Duplicate widths are not allowed in CLI variants")
        opts = json.loads(args[4]) if len(args) > 4 else {}
        items = variants(read_local_image_bytes(args[1]), widths, opts, origin=origin)
        out_dir = Path(args[3])
        out_files = []
        for item in items:
            rw = item.get("requestedWidth")
            width_label = item["width"] if rw is None else rw
            out_files.append(out_dir / f"{width_label}.{item['format']}")
        if len(set(out_files)) != len(out_files):
            raise ValueError("Duplicate output filenames in CLI variants")
        out_dir.mkdir(parents=True, exist_ok=True)
        for out_file, item in zip(out_files, items):
            with open(out_file, "xb") as f:
                f.write(item["data"])
        print(json.dumps([_summarize_item(i) for i in items]))
        return 0
    print("Usage: client.py <optimize input out [optionsJson] | variants input widthsJson outDir [optionsJson]>", file=sys.stderr)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
