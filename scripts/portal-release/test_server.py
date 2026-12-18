import hashlib
import importlib.util
import io
import json
import tarfile
import tempfile
import types
import unittest
import os
from pathlib import Path
from unittest.mock import patch

MODULE_PATH = Path(__file__).with_name('server.py')
spec = importlib.util.spec_from_file_location('portal_release_server', MODULE_PATH)
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)


class ReleaseArtifactTests(unittest.TestCase):
    sha = 'a' * 40

    def test_active_accepts_verified_release_override_history(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            app = root / 'app'
            releases = root / 'releases'
            app.mkdir()
            releases.mkdir()
            files = [app / name for name in server.COMPOSE_FILES] + [
                releases / f'release-{index}' / 'release.yml' for index in range(1, 4)
            ]
            for path in files[:2]:
                path.touch()
            for index, path in enumerate(files[2:], start=1):
                path.parent.mkdir()
                os.chmod(path.parent, 0o700)
                path.write_text(
                    f'services:\n  portal:\n    image: llmroute-portal:{index:040x}\n'
                )
                path.chmod(0o600)
            label = 'com.docker.compose.project.config_files'
            state = {
                'State': {'Running': True, 'OOMKilled': False},
                'RestartCount': 0,
                'Image': 'sha256:running-image',
                'Config': {'Labels': {server.REVISION: f'{3:040x}', label: ','.join(map(str, files))}},
            }
            with patch.object(server, 'APP', app), patch.object(server, 'ROOT', releases), \
                    patch.object(server, 'inspect', side_effect=[state, {'Id': 'sha256:running-image'}]):
                self.assertEqual(server.active()['compose_files'], files)
            with patch.object(server, 'APP', app), patch.object(server, 'ROOT', releases), \
                    patch.object(server, 'inspect', side_effect=[state, {'Id': 'sha256:running-image'}]):
                state['Config']['Labels'][label] += ',' + str(files[-1])
                with self.assertRaisesRegex(server.ReleaseError, 'supported release layout'):
                    server.active()

    def test_active_rejects_release_history_that_does_not_match_running_image(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            app, releases = root / 'app', root / 'releases'
            app.mkdir()
            release = releases / 'release'
            release.mkdir(parents=True)
            os.chmod(release, 0o700)
            files = [app / name for name in server.COMPOSE_FILES] + [release / 'release.yml']
            for path in files[:2]:
                path.touch()
            files[-1].write_text(f'services:\n  portal:\n    image: llmroute-portal:{self.sha}\n')
            files[-1].chmod(0o600)
            state = {
                'State': {'Running': True, 'OOMKilled': False}, 'RestartCount': 0,
                'Image': 'sha256:running-image',
                'Config': {'Labels': {server.REVISION: self.sha,
                                      'com.docker.compose.project.config_files': ','.join(map(str, files))}},
            }
            with patch.object(server, 'APP', app), patch.object(server, 'ROOT', releases), \
                    patch.object(server, 'inspect', side_effect=[state, {'Id': 'sha256:other-image'}]):
                with self.assertRaisesRegex(server.ReleaseError, 'Compose image differs'):
                    server.active()

    def test_formal_wait_checks_required_revision_before_probing(self):
        with patch.object(server, 'active', return_value={'revision': 'b' * 40}), \
                patch.object(server, 'run') as probe:
            with self.assertRaisesRegex(server.ReleaseError, 'did not become healthy'):
                server.wait_formal(self.sha, seconds=0)
        probe.assert_not_called()

    def test_studio_smoke_checks_the_shell_root_redirect(self):
        calls = []
        codes = iter(expected for _, _, expected in server.PUBLIC_PROBES.values())

        def respond(args, **kwargs):
            calls.append(args)
            return next(codes)

        with patch.object(server, 'run', side_effect=respond):
            result = server.health_public()

        self.assertEqual(result['studio'], '303')
        self.assertEqual(calls[-1][-1], 'https://studio.llmroute.club/')

    def test_expected_release_migrations_uses_reviewed_baseline_and_candidate(self):
        baseline = ['20261210100000_initial', '20261211110000_partner_pricing']
        candidate = ['20261212120000_billing_unit']
        self.assertEqual(server.expected_release_migrations({
            'baseline_migrations': baseline,
            'migration_files': candidate,
        }), baseline + candidate)

    def test_expected_release_migrations_rejects_duplicate_or_unsorted_metadata(self):
        with self.assertRaisesRegex(server.ReleaseError, 'duplicated or out of order'):
            server.expected_release_migrations({
                'baseline_migrations': ['20261211110000_partner_pricing', '20261210100000_initial'],
                'migration_files': [],
            })

    def make_artifact(self, directory, *, unsafe=False, bad_sha=False, bad_image_id=False):
        image_path = directory / server.IMAGE_TAR
        config = {
            'os': 'linux', 'architecture': 'amd64',
            'config': {'Labels': {server.REVISION: self.sha}, 'Env': ['PORT=3002']},
        }
        config_bytes = json.dumps(config, sort_keys=True).encode()
        config_path = 'config.json'
        with tarfile.open(image_path, 'w') as image:
            info = tarfile.TarInfo(config_path)
            info.size = len(config_bytes)
            image.addfile(info, io.BytesIO(config_bytes))
            manifest = json.dumps([{'Config': config_path, 'RepoTags': [server.image_ref(self.sha)],
                                    'Layers': []}]).encode()
            info = tarfile.TarInfo('manifest.json')
            info.size = len(manifest)
            image.addfile(info, io.BytesIO(manifest))
        (directory / 'SOURCE_SHA.txt').write_text(self.sha + '\n')
        config_digest = 'sha256:' + hashlib.sha256(config_bytes).hexdigest()
        image_id = 'sha256:' + '0' * 64 if bad_image_id else config_digest
        (directory / 'IMAGE_ID.txt').write_text(image_id + '\n')
        names = (server.IMAGE_TAR, 'SOURCE_SHA.txt', 'IMAGE_ID.txt')
        sums = ''.join(f'{server.digest(directory / name)}  {name}\n' for name in names)
        if bad_sha:
            sums = '0' + sums[1:]
        (directory / 'SHA256SUMS').write_text(sums)
        outer = io.BytesIO()
        with tarfile.open(fileobj=outer, mode='w') as archive:
            for name in names + ('SHA256SUMS',):
                info = tarfile.TarInfo('../' + name if unsafe and name == names[0] else name)
                data = (directory / name).read_bytes()
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
        return outer.getvalue()

    def invoke_receive(self, raw, folder):
        stdin = types.SimpleNamespace(buffer=io.BytesIO(raw))
        with patch.object(server.sys, 'stdin', stdin):
            return server.receive_artifact(self.sha, folder)

    def test_valid_artifact_checks_full_image_digest_and_label(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp) / 'incoming'
            folder.mkdir()
            source = Path(temp) / 'source'
            source.mkdir()
            raw = self.make_artifact(source)
            image_id = self.invoke_receive(raw, folder)
            self.assertTrue(image_id.startswith('sha256:'))
            self.assertEqual(set(p.name for p in folder.iterdir()), server.ARTIFACT_FILES)

    def test_run_accepts_exit_zero_and_reports_nonzero(self):
        success = types.SimpleNamespace(returncode=0, stdout=b'ok', stderr=b'')
        with patch.object(server.sp, 'run', return_value=success):
            self.assertEqual(server.run(['true']), 'ok')
        failure = types.SimpleNamespace(returncode=2, stdout=b'', stderr=b'bad')
        with patch.object(server.sp, 'run', return_value=failure):
            with self.assertRaisesRegex(server.ReleaseError, 'exited 2'):
                server.run(['false'])

    def test_image_config_digest_mismatch_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp) / 'incoming'
            folder.mkdir()
            source = Path(temp) / 'source'
            source.mkdir()
            raw = self.make_artifact(source, bad_image_id=True)
            with self.assertRaisesRegex(server.ReleaseError, 'config digest mismatch'):
                self.invoke_receive(raw, folder)

    def test_path_traversal_member_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp) / 'incoming'
            folder.mkdir()
            source = Path(temp) / 'source'
            source.mkdir()
            raw = self.make_artifact(source, unsafe=True)
            with self.assertRaisesRegex(server.ReleaseError, 'Unsafe path'):
                self.invoke_receive(raw, folder)

    def test_checksum_mismatch_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp) / 'incoming'
            folder.mkdir()
            source = Path(temp) / 'source'
            source.mkdir()
            raw = self.make_artifact(source, bad_sha=True)
            with self.assertRaisesRegex(server.ReleaseError, 'checksum mismatch'):
                self.invoke_receive(raw, folder)

    def test_nginx_switch_is_atomic_and_restorable(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in server.NGINX_FILES:
                (root / name).write_bytes(b'server { ' + server.MAIN_UPSTREAM + b'; }\n')
            partner = root / 'partner-api-api.example.com.conf'
            partner.write_bytes(b'# managed by partner-api.py\n' + server.MAIN_UPSTREAM + b';\n')
            (root / 'partner-api-acme.conf').write_bytes(b'# managed by partner-api.py\nserver {}')
            partner_site = root / 'partner-site-site.example.com.conf'
            partner_site.write_bytes(b'# managed by partner-site.py\n' + server.MAIN_UPSTREAM + b';\n')
            (root / 'partner-site-acme.conf').write_bytes(b'# managed by partner-site.py\nserver {}')
            with patch.object(server, 'NGINX_ROOT', root), patch.object(server, 'run'):
                server.switch_nginx(True)
                self.assertIn(server.CANDIDATE_UPSTREAM, partner.read_bytes())
                self.assertIn(server.CANDIDATE_UPSTREAM, partner_site.read_bytes())
                for name in server.NGINX_FILES:
                    self.assertIn(server.CANDIDATE_UPSTREAM, (root / name).read_bytes())
                server.switch_nginx(False)
                self.assertIn(server.MAIN_UPSTREAM, partner.read_bytes())
                self.assertIn(server.MAIN_UPSTREAM, partner_site.read_bytes())
                for name in server.NGINX_FILES:
                    self.assertIn(server.MAIN_UPSTREAM, (root / name).read_bytes())

    def test_additive_migration_can_be_prepared_automatically(self):
        sql = 'ALTER TABLE \"channel_groups\" ADD COLUMN \"billing_unit\" VARCHAR(16); UPDATE \"channel_groups\" SET \"billing_unit\" = \'token\' WHERE \"billing_unit\" IS NULL;'
        self.assertFalse(server.migration_requires_review(sql))
        migration = Path(__file__).parents[2] / 'prisma/migrations/20261212120000_add_channel_group_billing_unit/migration.sql'
        self.assertFalse(server.migration_requires_review(migration.read_text()))

    def test_destructive_migration_requires_manual_review(self):
        self.assertTrue(server.migration_requires_review('ALTER TABLE users DROP COLUMN email;'))
        self.assertTrue(server.migration_requires_review('TRUNCATE TABLE catalog_prices;'))
        self.assertTrue(server.migration_requires_review('UPDATE users SET quota = 0 WHERE id = 1;'))

    def test_candidate_migration_symlink_is_rejected(self):
        def docker(*args, **kwargs):
            if args[0][1] == 'create':
                return 'container-id'
            if args[0][1] == 'cp':
                folder = Path(args[0][-1])
                migration = folder / '20261212120000_additive'
                migration.mkdir()
                outside = folder.parent / 'outside.sql'
                outside.write_text('SELECT 1;')
                (folder / 'migration_lock.toml').write_text('provider = \"postgresql\"\n')
                (migration / 'migration.sql').symlink_to(outside)
                return ''
            raise AssertionError(args[0])

        with tempfile.TemporaryDirectory() as temp:
            with patch.object(server, 'run', side_effect=docker):
                with self.assertRaisesRegex(server.ReleaseError, 'symbolic link'):
                    server.inspect_migrations('llmroute-portal:' + self.sha, [], Path(temp))

    def test_nginx_partial_write_restores_original_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in server.NGINX_FILES:
                (root / name).write_bytes(b'server { ' + server.MAIN_UPSTREAM + b'; }\n')
            (root / server.NGINX_FILES[-1]).write_bytes(b'server { unexpected; }\n')
            original = {p.name: p.read_bytes() for p in root.iterdir()}
            with patch.object(server, 'NGINX_ROOT', root), patch.object(server, 'run'):
                with self.assertRaisesRegex(server.ReleaseError, 'Expected upstream'):
                    server.switch_nginx(True)
            self.assertEqual({p.name: p.read_bytes() for p in root.iterdir()}, original)


if __name__ == '__main__':
    unittest.main()
