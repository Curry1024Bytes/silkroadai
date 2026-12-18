import base64
import importlib.util
import unittest
from pathlib import Path


SCRIPT = Path(__file__).with_name('bootstrap.py')
SPEC = importlib.util.spec_from_file_location('portal_release_bootstrap', SCRIPT)
BOOTSTRAP = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BOOTSTRAP)


class SelectEd25519HostKeyTests(unittest.TestCase):
    def test_selects_ed25519_when_known_hosts_contains_other_algorithms(self):
        output = '\n'.join([
            '# Host 103.214.172.38 found: line 8',
            '103.214.172.38 ssh-rsa AAAA-rsa',
            '103.214.172.38 ecdsa-sha2-nistp256 AAAA-ecdsa',
            '103.214.172.38 ssh-ed25519 AAAA-ed25519 host-comment',
        ])

        self.assertEqual(
            BOOTSTRAP.select_ed25519_host_key(output, '103.214.172.38'),
            '103.214.172.38 ssh-ed25519 AAAA-ed25519',
        )

    def test_rejects_missing_or_ambiguous_ed25519_host_keys(self):
        for output in (
            '103.214.172.38 ssh-rsa AAAA-rsa',
            '103.214.172.38 ssh-ed25519 AAAA-one\n103.214.172.38 ssh-ed25519 AAAA-two',
        ):
            with self.subTest(output=output), self.assertRaisesRegex(
                RuntimeError, 'unique pinned ED25519 host key'
            ):
                BOOTSTRAP.select_ed25519_host_key(output, '103.214.172.38')


class EncodeCiKeySecretTests(unittest.TestCase):
    def test_encodes_multiline_private_key_as_single_line_base64(self):
        private_key = '-----BEGIN OPENSSH PRIVATE KEY-----\nprivate\n-----END OPENSSH PRIVATE KEY-----\n'

        encoded = BOOTSTRAP.encode_ci_key_secret(private_key)

        self.assertNotIn('\n', encoded)
        self.assertEqual(base64.b64decode(encoded).decode('utf-8'), private_key)


if __name__ == '__main__':
    unittest.main()
