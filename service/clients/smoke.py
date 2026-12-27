#!/usr/bin/env python3
from __future__ import annotations

import base64
import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "python"))
from client import optimize, parse_local_origin, read_local_image_bytes, variants  # noqa: E402

_HEALTH_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for_health(origin: str) -> None:
    for _ in range(40):
        try:
            with _HEALTH_OPENER.open(f"{origin}/healthz", timeout=0.5) as r:
                if r.status == 200:
                    return
        except Exception:
            pass
        time.sleep(0.1)
    raise RuntimeError("Ephemeral server did not become healthy in time")


def synthetic_png_via_sharp(repo_root: Path) -> bytes:
    script = (
        "const sharp=require('sharp');"
        "sharp({create:{width:64,height:64,channels:3,background:{r:20,g:120,b:200}}})"
        ".png().toBuffer().then(b=>process.stdout.write(b));"
    )
    return subprocess.check_output(["node", "-e", script], cwd=str(repo_root))


def run_synthetic_checks(png: bytes) -> None:
    state = {"mode": "best_effort_honest", "redirected_hits": 0, "port": 0}
    png_b64 = base64.b64encode(png).decode("ascii")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or "0")
            if length > 0:
                self.rfile.read(length)
            if self.path == "/redirected":
                state["redirected_hits"] += 1
                self.send_response(200)
                self.end_headers()
                return
            if self.path != "/v1/optimize":
                self.send_response(404)
                self.end_headers()
                return
            mode = state["mode"]
            if mode == "redirect":
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{state['port']}/redirected")
                self.end_headers()
                return
            if mode == "strict_422":
                body = json.dumps({"error": {"code": "STRICT_TARGET_MISSED", "message": "Strict SSIM target missed"}}).encode()
                self.send_response(422)
            elif mode == "strict_200_size_miss":
                body = json.dumps({
                    "dataBase64": png_b64,
                    "width": 64,
                    "height": 64,
                    "format": "webp",
                    "actualSsim": 0.99,
                    "targetSsim": 0.95,
                    "thresholdMet": True,
                    "sizeTargetMet": False,
                }).encode()
                self.send_response(200)
            elif mode == "format_mismatch":
                body = json.dumps({
                    "dataBase64": png_b64,
                    "width": 64,
                    "height": 64,
                    "format": "png",
                    "actualSsim": 0.99,
                    "targetSsim": 0.9,
                    "thresholdMet": True,
                    "sizeTargetMet": True,
                }).encode()
                self.send_response(200)
            else:
                body = json.dumps({
                    "dataBase64": png_b64,
                    "width": 64,
                    "height": 64,
                    "format": "webp",
                    "actualSsim": 0.85,
                    "targetSsim": 0.95,
                    "thresholdMet": False,
                    "sizeTargetMet": False,
                }).encode()
                self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    state["port"] = srv.server_address[1]
    synth_origin = f"http://127.0.0.1:{state['port']}"
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        state["mode"] = "best_effort_honest"
        honest = optimize(png, {"format": "webp", "minSsim": 0.95}, origin=synth_origin)
        assert honest["actualSsim"] == 0.85
        assert honest["targetSsim"] == 0.95
        assert honest["thresholdMet"] is False
        assert honest["sizeTargetMet"] is False

        state["mode"] = "strict_422"
        try:
            optimize(png, {"format": "webp", "minSsim": 0.99, "strict": True}, origin=synth_origin)
            raise AssertionError("Expected HTTP 422 strict miss to fail")
        except RuntimeError as exc:
            assert "STRICT_TARGET_MISSED" in str(exc)

        state["mode"] = "strict_200_size_miss"
        try:
            optimize(png, {"format": "webp", "minSsim": 0.95, "strict": True}, origin=synth_origin)
            raise AssertionError("Expected strict size miss to fail")
        except ValueError:
            pass

        state["mode"] = "format_mismatch"
        try:
            optimize(png, {"format": "webp"}, origin=synth_origin)
            raise AssertionError("Expected format mismatch to fail")
        except ValueError:
            pass

        state["mode"] = "redirect"
        try:
            optimize(png, {"format": "webp"}, origin=synth_origin)
            raise AssertionError("Expected local redirect to be rejected")
        except RuntimeError:
            pass
        assert state["redirected_hits"] == 0
    finally:
        srv.shutdown()
        srv.server_close()


def main() -> int:
    for bad in ("http://example.com:8080", "http://user:pass@127.0.0.1:8080", "http://127.0.0.1:8080/path"):
        try:
            parse_local_origin(bad)
            raise AssertionError(f"Expected invalid origin to be rejected: {bad}")
        except ValueError:
            pass

    clients_dir = Path(__file__).resolve().parent
    for bad_path in ("https://example.com/test.png", "file:///etc/passwd", str(clients_dir)):
        try:
            read_local_image_bytes(bad_path)
            raise AssertionError(f"Expected invalid input path to be rejected: {bad_path}")
        except (ValueError, OSError):
            pass

    repo_root = clients_dir.parent.parent
    server_path = clients_dir.parent / "server.cjs"
    png = synthetic_png_via_sharp(repo_root)

    run_synthetic_checks(png)

    port = free_port()
    origin = f"http://127.0.0.1:{port}"
    env = dict(os.environ, HOST="127.0.0.1", PORT=str(port))
    proc = subprocess.Popen(["node", str(server_path)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        wait_for_health(origin)

        opt = optimize(png, {"format": "webp", "minSsim": 0.9}, origin=origin)
        assert opt["width"] == 64 and opt["height"] == 64 and opt["format"] == "webp"
        assert len(opt["data"]) > 0 and opt["actualSsim"] >= 0.9

        vars_out = variants(png, [32, 48], {"format": "webp"}, origin=origin)
        assert len(vars_out) == 2
        assert [v["requestedWidth"] for v in vars_out] == [32, 48]
        for item in vars_out:
            assert item["format"] == "webp" and len(item["data"]) > 0
        print("python-smoke: ok")
        return 0
    finally:
        proc.terminate()
        proc.wait(timeout=5)


if __name__ == "__main__":
    sys.exit(main())
