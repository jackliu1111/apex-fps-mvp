"""Local static host. No inference, media processing, or upload API."""
import argparse
import json
import os
import socket
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent
SITE_ROOT = ROOT.parents[1] / 'site'
DEFAULT_ASSETS = SITE_ROOT / 'assets'
HELPER_PACKAGES = ('Apex-Local-Helper-macOS-arm64.zip', 'Apex-Local-Helper-Windows-x64.exe')

# The browser page imports these before it can render; analysis additionally
# needs the ONNX Runtime files and the manifest/weights of the chosen model.
VENDOR_ASSETS = (
    'vendor/mediabunny.mjs',
    'vendor/ort.wasm.min.mjs',
    'vendor/ort-wasm-simd-threaded.mjs',
    'vendor/ort-wasm-simd-threaded.wasm',
)
MODEL_ASSETS = {
    'EfficientSED 模型': ('efficientsed/model.json', 'efficientsed/fmn10-tf256.onnx', 'efficientsed/frontend.json'),
}

OPTIONAL_MODEL_ASSETS = {
    'Aim Review 敌人检测模型（可选，缺失时自动回退血条定位）': (
        'aim-detector/model.json',
        'aim-detector/apex-v8n-640-int8.onnx',
    ),
}


LAB_MODEL_ASSETS = {
    'EfficientSED 实验模型': MODEL_ASSETS['EfficientSED 模型'],
}


def background_log_path():
    """Return a writable log path outside site/ for --background preview launches."""
    return Path(tempfile.gettempdir()) / 'apex-local-cut-preview-server.log'


def missing_assets(assets, model_assets=MODEL_ASSETS):
    """Return (group, relative path) pairs the static host needs but cannot serve."""
    missing = [('浏览器运行库', name) for name in VENDOR_ASSETS if not (assets / name).is_file()]
    for model, names in model_assets.items():
        missing.extend((model, name) for name in names if not (assets / name).is_file())
    return missing


def report_assets(assets, stream, model_assets=MODEL_ASSETS):
    """Explain missing assets at startup instead of leaving only an HTTP 404 in the page."""
    missing = missing_assets(assets, model_assets)
    optional_missing = [
        (group, name)
        for group, names in OPTIONAL_MODEL_ASSETS.items()
        for name in names
        if not (assets / name).is_file()
    ]
    if not missing:
        print('资产检查：浏览器运行库与模型资产齐全', file=stream)
        if optional_missing:
            print('提示：以下可选资产缺失，对应增强功能将自动回退基础模式：', file=stream)
            for group, name in optional_missing:
                print(f'  - {assets / name}（{group}）', file=stream)
        return missing
    print('资产检查：以下文件缺失，页面仍可打开，但对应分析会报「模型清单无法读取（HTTP 404）」或缺少权重/前处理文件：', file=stream)
    for group, name in missing:
        print(f'  - {assets / name}（{group}）', file=stream)
    print('  请按 model_web_ui/browser.prototype/README.md「开发阶段重建资产」或 MODEL-LAB.md 重建模型资产，'
          '或用 --assets 指向完整资产目录。', file=stream)
    return missing


class StaticServer(ThreadingHTTPServer):
    # A cold workspace loads many ES modules together, including during a reload.
    request_queue_size = socket.SOMAXCONN
    daemon_threads = True


class StaticHandler(SimpleHTTPRequestHandler):
    # Reuse persistent HTTP/1.1 connections so cold ES module bursts do not
    # exhaust Windows ephemeral loopback buffers (net::ERR_NO_BUFFER_SPACE).
    protocol_version = 'HTTP/1.1'
    # Module loading requires JavaScript MIME even on hosts with custom file associations.
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map,
                      '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm'}

    def send_head(self):
        path = urlsplit(self.path).path
        if not path.startswith('/_preview/'):
            return super().send_head()
        root = self.server.helper_builds
        name = path.rsplit('/', 1)[-1]
        origin = self.headers.get('Origin', '')
        local = origin.startswith('http://127.0.0.1:') and origin.rsplit(':', 1)[-1].isdigit()
        if origin and not local:
            self.send_error(403)
            return None
        if not root or name not in HELPER_PACKAGES or path != f'/_preview/{root.name}/{name}' or (root / name).is_symlink() or not (root / name).is_file():
            if self.command == 'HEAD':
                self.send_response(204)
                if local:
                    self.send_header('Access-Control-Allow-Origin', origin)
                self.end_headers()
            else:
                self.send_error(404)
            return None
        try:
            package = (root / name).open('rb')
        except OSError:
            self.send_error(404)
            return None
        self.send_response(200)
        if local:
            self.send_header('Access-Control-Allow-Origin', origin)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Length', str(os.fstat(package.fileno()).st_size))
        self.send_header('Content-Disposition', f'attachment; filename="{name}"')
        self.end_headers()
        return package

    def do_GET(self):
        if urlsplit(self.path).path == '/demo/manifest.json':
            sample = self.server.sample
            if sample is None or not sample.is_file():
                self.send_error(404, 'Real sample is not configured or is unavailable')
                return
            stat = sample.stat()
            data = json.dumps({'name': sample.name, 'bytes': stat.st_size,
                               'lastModified': stat.st_mtime_ns // 1_000_000}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        super().do_GET()

    def translate_path(self, path):
        path = unquote(urlsplit(path).path)
        if path == '/demo/recording.mp4':
            return str(self.server.sample or ROOT / '__missing__')
        if path.startswith('/assets/'):
            root = self.server.assets
            relative = path[len('/assets/'):]
            candidate = (root / (relative or 'index.html')).resolve()
            return str(candidate if candidate.is_relative_to(root) else ROOT / '__missing__')
        relative = path.lstrip('/') or 'index.html'
        for base in (SITE_ROOT, ROOT):
            candidate = (base / relative).resolve()
            if candidate.is_relative_to(base) and candidate.exists():
                return str(candidate)
        return str(ROOT / '__missing__')

    def end_headers(self):
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; media-src 'self' blob:; img-src 'self' blob: data:; style-src 'self'; connect-src 'self' https://review.fpslocalcut.top wss://review.fpslocalcut.top https://112.126.89.38 wss://112.126.89.38 https://www.fpslocalcut.top:8443 wss://www.fpslocalcut.top:8443 http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*; object-src 'none'")
        super().end_headers()

    def list_directory(self, path):
        self.send_error(404)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--assets', type=Path, default=DEFAULT_ASSETS)
    parser.add_argument('--port', type=int, default=8792)
    parser.add_argument('--sample', type=Path, help='Local one-minute combat MP4, served read-only as the demo (under 100 MiB)')
    parser.add_argument('--background', action='store_true', help='Detach the static preview server from this terminal session')
    parser.add_argument('--model-lab', action='store_true', help='Check EfficientSED experimental assets instead of the production models')
    args = parser.parse_args()
    if args.sample:
        args.sample = args.sample.resolve()
        if not args.sample.is_file() or args.sample.suffix.lower() != '.mp4':
            parser.error('--sample must point to an existing MP4 file')
        if not 0 < args.sample.stat().st_size < 100 * 1048576:
            parser.error('--sample must be nonempty and smaller than 100 MiB; import larger recordings in the browser')
    if args.background:
        log = background_log_path()
        with log.open('ab', buffering=0) as stream:
            child = subprocess.Popen([sys.executable, '-u', str(Path(__file__).resolve()),
                '--assets', str(args.assets.resolve()), '--port', str(args.port),
                *(['--model-lab'] if args.model_lab else []),
                *(['--sample', str(args.sample)] if args.sample else [])],
                stdin=subprocess.DEVNULL, stdout=stream, stderr=stream, start_new_session=True)
        time.sleep(0.5)
        if child.poll() is not None:
            raise SystemExit(f'Preview server failed to start; inspect {log}')
        print(f'Background static preview PID: {child.pid}\nhttp://127.0.0.1:{args.port}\nLog: {log}')
        raise SystemExit(0)
    server = StaticServer(('127.0.0.1', args.port), StaticHandler)
    builds = os.environ.get('APEX_HELPER_PREVIEW_DIR')
    server.helper_builds = Path(builds) if builds else None
    server.assets = args.assets.resolve()
    server.sample = args.sample
    print(f'Apex Local Cut: http://127.0.0.1:{args.port}' + ('/model-lab.html' if args.model_lab else ''), flush=True)
    print(f'Static assets: {server.assets}', flush=True)
    report_assets(server.assets, sys.stderr, LAB_MODEL_ASSETS if args.model_lab else MODEL_ASSETS)
    server.serve_forever()
