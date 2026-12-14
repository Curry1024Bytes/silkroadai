import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('partner_api', Path(__file__).with_name('partner-api.py'))
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)
HOST = 'api.example.org'


class TestPartnerApi(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for name, value in [('CONF', root), ('STATE', root / 'state'), ('LIVE', root / 'live')]:
            change = patch.object(api, name, value)
            change.start()
            self.addCleanup(change.stop)
        self.path = root / f'partner-api-{HOST}.conf'

    def test_render(self):
        for host in ['llmroute.club', 'api.silkroadai.io', '../bad', 'x; .org', 'x.local:8080']:
            with self.assertRaises(ValueError):
                api.render(host)
        vhost = api.render(HOST)
        for item in ['/.well-known/partner-api', 'proxy_set_header Host $host;', '/v1beta/', '/api/v3/',
                     'proxy_buffering off;', '/v1/', 'location / {', '/.well-known/acme-challenge/']:
            self.assertIn(item, vhost)
        self.assertNotIn('api.llmroute.club', vhost)
        self.assertNotIn('proxy_pass', api.render(HOST, False))

    @patch('subprocess.run')
    def test_revert_conflict(self, run):
        run.return_value = subprocess.CompletedProcess([], 0, stderr='conflicting server name')
        with self.assertRaises(ValueError):
            api.publish(self.path, api.render(HOST))
        self.assertFalse(self.path.exists())
        self.path.write_text('unmanaged')
        with self.assertRaises(ValueError):
            api.publish(self.path, api.render(HOST))
        self.assertEqual(self.path.read_text(), 'unmanaged')

    @patch('subprocess.check_output', return_value=HOST + '\n')
    @patch('subprocess.run')
    def test_retry_and_cleanup(self, run, query):
        def execute(cmd, **kwargs):
            if cmd[0] == 'certbot':
                raise subprocess.CalledProcessError(1, cmd)
            return subprocess.CompletedProcess(cmd, 0, stderr='')
        run.side_effect = execute
        with self.assertRaises(SystemExit):
            api.sync()
        api.sync()
        self.assertEqual(sum(c.args[0][0] == 'certbot' for c in run.call_args_list), 1)
        self.assertEqual(self.path.read_text(), api.render(HOST, False))
        (api.LIVE / HOST).mkdir(parents=True)
        (api.LIVE / HOST / 'fullchain.pem').touch()
        api.sync()
        self.assertEqual(self.path.read_text(), api.render(HOST))
        query.side_effect = subprocess.CalledProcessError(1, 'psql')
        with self.assertRaises(subprocess.CalledProcessError):
            api.sync()
        self.assertTrue(self.path.exists())
        query.side_effect = None
        query.return_value = ''
        api.sync()
        self.assertFalse(self.path.exists())
