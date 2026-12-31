"""Startup asset-readiness reporting for the local static host."""
import importlib.util
import io
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
SERVE = Path(__file__).resolve().parents[1] / 'serve.py'
spec = importlib.util.spec_from_file_location('serve_under_test', SERVE)
serve = importlib.util.module_from_spec(spec)
spec.loader.exec_module(serve)


def touch(root, name):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b'x')


def complete_assets(root):
    for name in serve.VENDOR_ASSETS:
        touch(root, name)
    for names in serve.MODEL_ASSETS.values():
        for name in names:
            touch(root, name)


class MissingAssetsTest(unittest.TestCase):
    def test_empty_directory_reports_runtime_and_every_model_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = serve.missing_assets(Path(tmp))
        expected = len(serve.VENDOR_ASSETS) + sum(len(names) for names in serve.MODEL_ASSETS.values())
        self.assertEqual(len(missing), expected)
        names = [name for _, name in missing]
        self.assertIn('vendor/mediabunny.mjs', names)
        self.assertIn('efficientsed/model.json', names)
        self.assertIn('efficientsed/fmn10-tf256.onnx', names)
        self.assertIn('efficientsed/frontend.json', names)
        self.assertNotIn('efficientat/model.json', names)
        self.assertNotIn('model.json', names)

    def test_complete_directory_reports_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            complete_assets(Path(tmp))
            self.assertEqual(serve.missing_assets(Path(tmp)), [])
            output = io.StringIO()
            serve.report_assets(Path(tmp), output)
        self.assertIn('齐全', output.getvalue())

    def test_missing_manifest_is_named_with_recovery_hint(self):
        with tempfile.TemporaryDirectory() as tmp:
            complete_assets(Path(tmp))
            (Path(tmp) / 'efficientsed/model.json').unlink()
            (Path(tmp) / 'efficientsed/fmn10-tf256.onnx').unlink()
            output = io.StringIO()
            missing = serve.report_assets(Path(tmp), output)
        self.assertEqual(missing, [
            ('EfficientSED 模型', 'efficientsed/model.json'),
            ('EfficientSED 模型', 'efficientsed/fmn10-tf256.onnx'),
        ])
        text = output.getvalue()
        self.assertIn('efficientsed/model.json', text)
        self.assertIn('efficientsed/fmn10-tf256.onnx', text)
        self.assertIn('--assets', text)
        self.assertIn('重建模型资产', text)


class LauncherAndServeHygieneTest(unittest.TestCase):
    REPO_ROOT = SERVE.parents[2]

    def test_background_log_path_is_outside_site_dir(self):
        self.assertTrue(hasattr(serve, 'background_log_path'), 'serve.py should expose background_log_path()')
        log_path = serve.background_log_path()
        self.assertEqual(log_path, Path(tempfile.gettempdir()) / 'apex-local-cut-preview-server.log')
        self.assertFalse(log_path.resolve().is_relative_to(serve.SITE_ROOT.resolve()))
        source = SERVE.read_text(encoding='utf-8')
        self.assertNotIn("args.assets.resolve().parent / 'preview-server.log'", source)

    def test_gitignore_ignores_site_preview_server_log(self):
        gitignore = (self.REPO_ROOT / '.gitignore').read_text(encoding='utf-8').splitlines()
        self.assertIn('site/preview-server.log', gitignore)

    def test_site_assetsignore_excludes_dev_and_go_files(self):
        assetsignore = self.REPO_ROOT / 'site' / '.assetsignore'
        self.assertTrue(assetsignore.is_file(), 'site/.assetsignore must exist')
        lines = [line.strip() for line in assetsignore.read_text(encoding='utf-8').splitlines() if line.strip()]
        for expected in ('tests/', '*.go', 'go.mod', 'preview-server.log'):
            self.assertIn(expected, lines)

    def test_build_local_launcher_ignores_non_runtime_entries_in_dir_and_zip(self):
        launcher_script = self.REPO_ROOT / 'scripts' / 'build-local-launcher.py'
        l_spec = importlib.util.spec_from_file_location('build_local_launcher_under_test', launcher_script)
        launcher = importlib.util.module_from_spec(l_spec)
        l_spec.loader.exec_module(launcher)
        self.assertTrue(hasattr(launcher, 'should_ignore_entry'))
        for ignored in (
            '_headers', '.DS_Store', 'assets/.DS_Store', '.assetsignore',
            'go.mod', 'cut_assets.go', 'room_cut_assets.go',
            'tests/', 'tests/room-upload.test.mjs', 'preview-server.log',
        ):
            self.assertTrue(launcher.should_ignore_entry(ignored), f'expected {ignored} to be ignored')
        for kept in ('index.html', 'app.js', 'assets/vendor/mediabunny.mjs', 'selection-design/design.js'):
            self.assertFalse(launcher.should_ignore_entry(kept), f'expected {kept} to be kept')

    def test_csp_connect_src_aligned_across_headers_serve_and_launcher(self):
        headers_text = (self.REPO_ROOT / 'site' / '_headers').read_text(encoding='utf-8')
        serve_text = SERVE.read_text(encoding='utf-8')
        launcher_go = (self.REPO_ROOT / 'scripts' / 'local-launcher' / 'main.go').read_text(encoding='utf-8')
        required_tokens = (
            'https://review.fpslocalcut.top',
            'wss://review.fpslocalcut.top',
            'https://112.126.89.38',
            'wss://112.126.89.38',
            'http://127.0.0.1:*',
            'ws://127.0.0.1:*',
        )
        for label, text in (('site/_headers', headers_text), ('serve.py', serve_text), ('local-launcher/main.go', launcher_go)):
            for token in required_tokens:
                self.assertIn(token, text, f'{label} missing CSP token {token}')


if __name__ == '__main__':
    unittest.main()
