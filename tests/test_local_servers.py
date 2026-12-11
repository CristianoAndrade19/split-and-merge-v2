"""Regression checks for file containment, browser-origin checks and packaged assets.

Run: python tests/test_local_servers.py [--exe path/to/SplitAndMergeStudio.exe]
All exported files and server processes are confined to a new temporary directory.
"""
import argparse
import base64
import http.client
import json
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[1]
PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=')


class LocalServerTests(unittest.TestCase):
    exe = None
    require_pairing = False

    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix='splitmerge-server-test-')
        cls.root = Path(cls.temp.name).resolve()
        assert cls.root.is_relative_to(Path(tempfile.gettempdir()).resolve())
        assert cls.root.name.startswith('splitmerge-server-test-')
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            cls.port = probe.getsockname()[1]
        if cls.exe:
            binary = cls.root / 'SplitAndMergeStudio.exe'
            shutil.copy2(cls.exe, binary)
            command = [str(binary), '--headless-server', f'--port={cls.port}']
        else:
            shutil.copy2(ROOT / 'server.ps1', cls.root / 'server.ps1')
            for name in ['index.html', 'sw.js', 'manifest.webmanifest', 'prompt_original_hair.txt', 'prompt_reference_hair.txt']:
                shutil.copy2(ROOT / name, cls.root / name)
            for name in ['js', 'css', 'assets', 'launcher']:
                shutil.copytree(ROOT / name, cls.root / name)
            command = ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(cls.root / 'server.ps1'), '-Port', str(cls.port), '-NoBrowser']
            if cls.require_pairing:
                command += ['-RequirePairing', '-PairingPin', '73184629']
        cls.process = subprocess.Popen(command, cwd=cls.root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
        for _ in range(100):
            if cls.process.poll() is not None:
                raise RuntimeError('Server exited during startup')
            try:
                status, _, _ = cls.request('GET', '/')
                if status == 200:
                    return
            except (OSError, http.client.HTTPException):
                pass
            time.sleep(.1)
        cls.process.terminate()
        raise RuntimeError('Server did not start')

    @classmethod
    def tearDownClass(cls):
        cls.process.terminate()
        cls.process.wait(timeout=10)
        cls.temp.cleanup()

    @classmethod
    def request(cls, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', cls.port, timeout=8)
        try:
            conn.request(method, path, body, headers or {})
            response = conn.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            conn.close()

    def save(self, folder='', filename='image.png', **extra_headers):
        payload = json.dumps({'folder': folder, 'filename': filename, 'dataUrl': 'data:image/png;base64,' + base64.b64encode(PNG).decode()}, ensure_ascii=False).encode('utf-8')
        return self.request('POST', '/api/save-image', payload, {'Content-Type': 'application/json', 'X-SplitMerge-Request': '1', **extra_headers})

    def test_all_web_assets_are_served(self):
        files = ['index.html', 'sw.js', 'manifest.webmanifest', 'prompt_original_hair.txt', 'prompt_reference_hair.txt']
        files += [str(p.relative_to(ROOT)).replace('\\', '/') for folder in ['js', 'css', 'assets'] for p in (ROOT / folder).rglob('*') if p.is_file()]
        for name in files:
            with self.subTest(asset=name):
                status, _, body = self.request('GET', '/' + name)
                self.assertEqual(status, 200)
                self.assertEqual(body, (ROOT / name).read_bytes())
        self.assertTrue(self.request('GET', '/manifest.webmanifest')[1]['Content-Type'].startswith('application/manifest+json'))
        self.assertTrue(self.request('GET', '/sw.js')[1]['Content-Type'].startswith('application/javascript'))

    def test_private_files_are_not_served(self):
        for path in ['/.git/config', '/server.ps1', '/launcher/Program.cs', '/chrome_test_profile_step2/Local%20State', '/data/image.png', '/js/../../escape.txt', '/js/%2e%2e/%2e%2e/escape.txt']:
            with self.subTest(path=path):
                self.assertIn(self.request('GET', path)[0], [400, 404])

    def test_valid_png_and_unicode_names(self):
        status, headers, body = self.save('retratos/ação', 'junção.png')
        self.assertEqual(status, 200, body)
        result = json.loads(body)
        self.assertEqual((self.root / 'data' / 'retratos' / 'ação' / 'junção.png').read_bytes(), PNG)
        self.assertEqual(result['path'], 'data/retratos/ação/junção.png')
        self.assertNotIn('Access-Control-Allow-Origin', headers)

    def test_traversal_and_windows_device_names(self):
        for folder in ['..', '../escape', r'..\escape', '/absolute', r'C:\escape', 'a/../../escape', 'a/../escape', 'a//b', 'trailing.', 'NUL']:
            with self.subTest(folder=folder):
                self.assertEqual(self.save(folder)[0], 400)
        for name in ['../bad.png', r'..\bad.png', 'CON.png', 'bad:stream.png', 'bad?.png', 'bad.png ']:
            with self.subTest(filename=name):
                self.assertEqual(self.save(filename=name)[0], 400)

    def test_origin_host_and_method_checks(self):
        self.assertEqual(self.save(Origin='http://evil.example')[0], 403)
        self.assertEqual(self.save(Origin='null')[0], 403)
        self.assertEqual(self.save(Host=f'evil.example:{self.port}')[0], 403)
        self.assertEqual(self.request('GET', '/api/data-folders')[0], 403)
        self.assertEqual(self.request('GET', '/API/open-data-folder')[0], 403)
        self.assertEqual(self.request('GET', '/api/data-folders', headers={'X-SplitMerge-Request': '1'})[0], 200)
        self.assertEqual(self.request('GET', '/api/open-data-folder', headers={'X-SplitMerge-Request': '1'})[0], 405)
        self.assertEqual(self.request('POST', '/api/open-data-folder?folder=..%2fescape', headers={'X-SplitMerge-Request': '1'})[0], 400)
        self.assertEqual(self.request('POST', '/api/save-image', '{}', {'Content-Type': 'text/plain', 'X-SplitMerge-Request': '1'})[0], 415)

    def test_malformed_png_is_rejected(self):
        body = json.dumps({'filename': 'bad.png', 'dataUrl': 'data:image/png;base64,SGVsbG8='})
        self.assertEqual(self.request('POST', '/api/save-image', body, {'Content-Type': 'application/json', 'X-SplitMerge-Request': '1'})[0], 400)
        self.assertFalse((self.root / 'data' / 'bad.png').exists())

    def test_desktop_lifecycle_uses_the_same_request_guard(self):
        if not self.exe:
            self.skipTest('Lifecycle belongs to the Windows launcher')
        bridge = self.request('GET', '/js/desktopBridge.js')[2].decode('utf-8')
        self.assertIn("keepalive: true", bridge)
        self.assertTrue(json.loads(self.request('GET', '/api/ping')[2])['desktop'])
        details = json.loads(self.request('GET', '/api/diagnostics', headers={'X-SplitMerge-Request': '1'})[2])
        self.assertEqual(details['modelDelivery'], 'streamed')
        self.assertLess(details['cachedAssetBytes'], 5 * 1024 * 1024)
        for path in ['/api/open', '/api/heartbeat', '/api/closed']:
            with self.subTest(path=path):
                self.assertEqual(self.request('POST', path)[0], 403)
                self.assertEqual(self.request('POST', path, headers={'X-SplitMerge-Request': '1'})[0], 204)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--exe', type=Path)
    args = parser.parse_args()
    LocalServerTests.exe = args.exe.resolve() if args.exe else None
    unittest.main(argv=['test_local_servers'], verbosity=2)
