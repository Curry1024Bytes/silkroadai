import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('partner_site', Path(__file__).with_name('partner-site.py'))
site = importlib.util.module_from_spec(spec)
spec.loader.exec_module(site)
HOST = 'portal.example.org'


class TestPartnerSite(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for name, value in [('CONF', root), ('STATE', root / 'state'), ('LIVE', root / 'live')]:
            change = patch.object(site, name, value)
            change.start()
            self.addCleanup(change.stop)
        self.path = root / f'partner-site-{HOST}.conf'

    def test_render_and_hostname_validation(self):
        for host in ['llmroute.club', 'foo.silkroadai.io', '../bad', 'x; .org', 'x.local:8080']:
            with self.assertRaises(ValueError):
                site.render(host)
        vhost = site.render(HOST)
        for item in ['listen 80;', 'listen 443 ssl;', '/.well-known/acme-challenge/',
                     '/etc/letsencrypt/live/portal.example.org/fullchain.pem',
                     'proxy_set_header Host $host;', 'proxy_buffering off;', 'api/internal',
                     'return 308 https://portal.example.org$request_uri;']:
            self.assertIn(item, vhost)
        self.assertNotIn('partner.example.com', vhost)
        fmt = vhost.split('log_format ')[1].split()[0]
        self.assertNotIn(fmt, site.render('other.example.org'))
        self.assertNotIn('proxy_pass', site.render(HOST, False))
        self.assertNotIn('listen 443', site.render(HOST, False))
        self.assertIn('return 503;', site.render(HOST, False))

    @patch('subprocess.run')
    def test_publish_reverts_nginx_conflict_and_refuses_unmanaged_file(self, run):
        run.return_value = subprocess.CompletedProcess([], 0, stderr='conflicting server name')
        with self.assertRaises(ValueError):
            site.publish(self.path, site.render(HOST))
        self.assertFalse(self.path.exists())
        self.path.write_text('unmanaged')
        with self.assertRaises(ValueError):
            site.publish(self.path, site.render(HOST))
        self.assertEqual(self.path.read_text(), 'unmanaged')

    def test_host_and_key_validation(self):
        root = self.path.parent
        cert = root / 'fullchain.pem'
        key = root / 'privkey.pem'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                        '-subj', '/CN=' + HOST, '-addext', 'subjectAltName=DNS:' + HOST,
                        '-days', '1', '-keyout', str(key), '-out', str(cert)],
                       check=True, capture_output=True)
        (root / 'cert.pem').write_bytes(cert.read_bytes())
        with patch.dict(os.environ, {'SSL_CERT_FILE': str(cert)}):
            self.assertTrue(site.certificate_ready(HOST, cert))
            self.assertFalse(site.certificate_ready('wrong.example.org', cert))
            key.write_text('not a key')
            self.assertFalse(site.certificate_ready(HOST, cert))

    @patch('subprocess.check_output', return_value=HOST + '\n')
    @patch('subprocess.run')
    def test_skip_existing_manual_site(self, run, query):
        managed = '# configuration file /etc/nginx/conf.d/a.conf:\n' + site.render('another.example.org')
        manual = '# configuration file /etc/nginx/conf.d/b.conf:\nserver {\n  server_name other.org\n "PORTAL.EXAMPLE.ORG";\n}'
        run.return_value = subprocess.CompletedProcess([], 0, stdout=managed + '\n' + manual)
        self.assertEqual(site.existing_names(), {'other.org', HOST})
        site.sync()
        self.assertFalse(self.path.exists())
        self.assertTrue(all(c.args[0] == ['nginx', '-T'] for c in run.call_args_list))

    @patch('subprocess.run')
    @patch.object(site, 'existing_names', return_value=set())
    @patch.object(site, 'certificate_ready', side_effect=[False, True])
    @patch.object(site, 'bound_hosts', side_effect=[{HOST}, set()])
    def test_unbound_during_issuance(self, hosts, ready, existing, run):
        run.return_value = subprocess.CompletedProcess([], 0, stderr='')
        site.sync()
        self.assertFalse(self.path.exists())

    @patch.object(site, 'certificate_ready', side_effect=[False, False, True])
    @patch('subprocess.check_output', return_value=HOST + '\n')
    @patch('subprocess.run')
    def test_certificate_retry_activation_and_cleanup(self, run, query, ready):
        def execute(cmd, **kwargs):
            if cmd[0] == 'certbot':
                raise subprocess.CalledProcessError(1, cmd)
            return subprocess.CompletedProcess(cmd, 0, stdout='', stderr='')
        run.side_effect = execute
        with self.assertRaises(SystemExit):
            site.sync()
        site.sync()
        self.assertEqual(sum(c.args[0][0] == 'certbot' for c in run.call_args_list), 1)
        self.assertEqual(self.path.read_text(), site.render(HOST, False))
        (site.LIVE / HOST).mkdir(parents=True)
        (site.LIVE / HOST / 'fullchain.pem').touch()
        site.sync()
        self.assertEqual(self.path.read_text(), site.render(HOST))
        query.side_effect = subprocess.CalledProcessError(1, 'psql')
        with self.assertRaises(subprocess.CalledProcessError):
            site.sync()
        self.assertTrue(self.path.exists())
        query.side_effect = None
        query.return_value = ''
        site.sync()
        self.assertFalse(self.path.exists())


if __name__ == '__main__':
    unittest.main()
