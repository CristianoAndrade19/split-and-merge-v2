"""Exercise the LAN authorization branch on loopback using an explicit test PIN."""
import base64
import json
import unittest
from test_local_servers import LocalServerTests, PNG


class PairingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        LocalServerTests.require_pairing = True
        LocalServerTests.setUpClass()

    @classmethod
    def tearDownClass(cls):
        LocalServerTests.tearDownClass()
        LocalServerTests.require_pairing = False

    def request(self, method, path, data=None, token=None, **extra):
        headers = {'X-SplitMerge-Request': '1', **extra}
        if token:
            headers['X-SplitMerge-Session'] = token
        if data is not None:
            data = json.dumps(data).encode()
            headers['Content-Type'] = 'application/json'
        status, headers, body = LocalServerTests.request(method, path, data, headers)
        return status, json.loads(body)

    def pair(self):
        status, result = self.request('POST', '/api/pair', {'pin': '73184629'})
        self.assertEqual(status, 200, result)
        self.assertRegex(result['token'], r'^[0-9a-f]{64}$')
        self.assertEqual(result['expiresIn'], 28800)
        return result['token']

    def test_a_authorization_is_required(self):
        status, result = self.request('GET', '/api/pairing-status')
        self.assertEqual(status, 200)
        self.assertEqual(result, {'requiresPairing': True, 'paired': False})
        self.assertEqual(self.request('GET', '/api/data-folders')[0], 401)
        # Repeated POST bodies must receive the JSON challenge, never a connection reset.
        for _ in range(16):
            status, result = self.request('POST', '/api/save-image', {'folder': 'forbidden', 'dataUrl': 'x' * 1024})
            self.assertEqual(status, 401)
            self.assertEqual(result['code'], 'PAIRING_REQUIRED')
        self.assertFalse((LocalServerTests.root / 'data' / 'forbidden').exists())
        self.assertEqual(self.request('POST', '/api/pair', {'pin': '00000000'})[0], 403)

    def test_b_pair_save_and_revoke(self):
        token = self.pair()
        status, result = self.request('GET', '/api/pairing-status', token=token)
        self.assertTrue(result['paired'])
        self.assertEqual(self.request('GET', '/api/data-folders', token=token)[0], 200)
        body = {'folder': 'paired', 'filename': 'test.png', 'dataUrl': 'data:image/png;base64,' + base64.b64encode(PNG).decode()}
        self.assertEqual(self.request('POST', '/api/save-image', body, token)[0], 200)
        self.assertEqual((LocalServerTests.root / 'data' / 'paired' / 'test.png').read_bytes(), PNG)
        self.assertEqual(self.request('GET', '/api/data-folders', token=token, Host=f'localhost:{LocalServerTests.port}')[0], 401)
        self.assertEqual(self.request('GET', '/api/data-folders', token=token, Origin='http://evil.example')[0], 403)
        self.assertEqual(self.request('POST', '/api/unpair', token=token)[0], 200)
        self.assertEqual(self.request('GET', '/api/data-folders', token=token)[0], 401)

    def test_z_pin_attempts_are_limited(self):
        for _ in range(5):
            self.assertEqual(self.request('POST', '/api/pair', {'pin': '11111111'})[0], 403)
        self.assertEqual(self.request('POST', '/api/pair', {'pin': '73184629'})[0], 429)
        # The read-only app remains available even while pairing is throttled.
        self.assertEqual(LocalServerTests.request('GET', '/')[0], 200)


if __name__ == '__main__':
    unittest.main(defaultTest='PairingTests', verbosity=2)
