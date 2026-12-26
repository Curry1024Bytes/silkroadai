import json
import io
import os
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from object_store import WorkspaceStorage, StorageError, canonical_json, manifest_digest, CosBackend

WORKSPACE = '12345678-1234-4321-aaaa-123456789012'
NODE = '12345678-1234-4321-aaaa-123456789013'
NODE_B = '12345678-1234-4321-aaaa-123456789014'
PREFIX = 'creative-studio/v1'


class MemoryBackend:
    def __init__(self):
        self.objects = {}
        self.created = []
        self.fail_generations = False

    @contextmanager
    def read(self, key):
        value = self.objects.get(key)
        yield None if value is None else io.BytesIO(value)

    def create(self, key, body):
        if self.fail_generations and '/generations/' in key:
            raise StorageError('storage_write_failed')
        if key in self.objects:
            return False
        self.objects[key] = body if isinstance(body, bytes) else body.read()
        self.created.append(key)
        return True

    def presign_get(self, key, expires=900):
        return f'https://objects.example.test/{key}?expires={expires}'


class WorkspaceStorageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.data = self.root / 'data'
        self.data.mkdir()
        self.backend = MemoryBackend()
        self.store = WorkspaceStorage(self.backend, PREFIX, NODE, owner=(os.getuid(), os.getgid()))
        self.record = {'workspaceId': WORKSPACE, 'instanceKey': 'w' + WORKSPACE.replace('-', ''), 'generation': 2}
        directory = self.data / '用户项目'
        directory.mkdir()
        (directory / '分镜.json').write_bytes(b'{}')
        (directory / 'frame.png').write_bytes(b'media fixture')
        (directory / 'frame-copy.png').write_bytes(b'media fixture')
        (self.data / 'empty-folder').mkdir()
        (self.data / 'empty').touch()
        os.chmod(directory / 'frame.png', 0o640)
        self.quota = 1024 * 1024

    def tearDown(self):
        self.temp.cleanup()

    def snapshot(self, record=None):
        return self.store.snapshot(record or self.record, self.data, self.quota)

    def blobs(self):
        return {key for key in self.backend.objects if '/blobs/' in key}

    def test_round_trip_deduplication_and_idempotent_commit(self):
        manifest = self.snapshot()
        self.assertEqual(manifest['usedBytes'], 2 + 2 * len(b'media fixture'))
        self.assertEqual(len(self.blobs()), 3)
        self.assertEqual(manifest['sha256'], manifest_digest(manifest))
        count = len(self.backend.created)
        self.assertEqual(self.snapshot(), manifest)
        self.assertEqual(len(self.backend.created), count)
        self.assertEqual(self.store.load_manifest(self.record, self.quota), manifest)
        output = self.root / 'restored'
        output.mkdir()
        other = WorkspaceStorage(self.backend, PREFIX, NODE_B, owner=(os.getuid(), os.getgid()))
        later = {**self.record, 'generation': 4}
        self.assertEqual(other.load_manifest(later, self.quota, manifest['sha256']), manifest)
        other.restore(later, output, self.quota, manifest)
        files = {p.relative_to(self.data): p.read_bytes() for p in self.data.rglob('*') if p.is_file()}
        restored = {p.relative_to(output): p.read_bytes() for p in output.rglob('*') if p.is_file()}
        self.assertEqual(restored, files)
        self.assertTrue((output / 'empty-folder').is_dir())
        original_file = self.data / '用户项目/frame.png'
        restored_file = output / '用户项目/frame.png'
        self.assertEqual(restored_file.stat().st_mode, original_file.stat().st_mode)
        self.assertEqual(restored_file.stat().st_mtime_ns, original_file.stat().st_mtime_ns)

    def test_incomplete_commit_keeps_local_data_and_retries(self):
        self.backend.fail_generations = True
        with self.assertRaisesRegex(StorageError, 'storage_write_failed'):
            self.snapshot()
        self.assertTrue(self.blobs())
        self.assertIsNone(self.store.load_manifest(self.record, self.quota))
        uncommitted = next(k for k in self.backend.objects if '/snapshots/' in k).split('/')[-1][:-5]
        with self.assertRaisesRegex(StorageError, 'storage_snapshot_uncommitted'):
            self.store.load_manifest(self.record, self.quota, uncommitted)
        self.assertEqual((self.data / '用户项目/frame.png').read_bytes(), b'media fixture')
        self.backend.fail_generations = False
        manifest = self.snapshot()
        self.assertEqual(manifest['sha256'], uncommitted)
        self.assertEqual(self.store.load_manifest(self.record, self.quota), manifest)

    def test_snapshot_conflict_preserves_prior_committed_generation(self):
        first = self.snapshot()
        (self.data / '用户项目/分镜.json').write_bytes(b'{"scene":1}')
        with self.assertRaisesRegex(StorageError, 'storage_generation_conflict'):
            self.snapshot()
        self.assertEqual(self.store.load_manifest(self.record, self.quota), first)
        next_record = {**self.record, 'generation': 3}
        second = self.snapshot(next_record)
        self.assertNotEqual(second['sha256'], first['sha256'])
        self.assertEqual(self.store.load_manifest(next_record, self.quota, first['sha256']), first)
        self.assertEqual(self.store.load_manifest(next_record, self.quota), second)

    def test_integrity_failure_leaves_empty_destination(self):
        manifest = self.snapshot()
        blob = next(entry for entry in manifest['files'] if entry['size'] > 2)
        key = self.store.base_key(self.record) + '/blobs/' + blob['sha256']
        self.backend.objects[key] = b'changed'
        destination = self.root / 'restore'
        destination.mkdir()
        with self.assertRaisesRegex(StorageError, 'storage_blob_checksum'):
            self.store.restore(self.record, destination, self.quota, manifest)
        self.assertFalse(any(destination.iterdir()))
        self.assertFalse(list(self.root.glob('.cloud-restore-*')))

    def test_reused_blob_verification_and_restore_quota(self):
        manifest = self.snapshot()
        with self.assertRaisesRegex(StorageError, 'storage_quota_exceeded'):
            self.store.load_manifest(self.record, manifest['usedBytes'] - 1)
        blob = next(entry for entry in manifest['files'] if entry['size'] > 2)
        self.backend.objects[self.store.base_key(self.record) + '/blobs/' + blob['sha256']] = b'other bytes!'
        with self.assertRaisesRegex(StorageError, 'storage_blob_checksum'):
            self.snapshot({**self.record, 'generation': 3})

    def test_workspace_namespace_isolation(self):
        first = self.snapshot()
        user_b = {"workspaceId": NODE_B, "instanceKey": "w" + NODE_B.replace('-', ''), "generation": 2}
        self.assertIsNone(self.store.load_manifest(user_b, self.quota))
        with self.assertRaisesRegex(StorageError, 'storage_snapshot_missing'):
            self.store.load_manifest(user_b, self.quota, first['sha256'])
        second = self.snapshot(user_b)
        self.assertNotEqual(first['sha256'], second['sha256'])
        self.assertEqual(len(self.blobs()), 6)

    def test_existing_destination_is_untouched(self):
        manifest = self.snapshot()
        original = (self.data / '用户项目/分镜.json').read_bytes()
        with self.assertRaisesRegex(StorageError, 'storage_restore_target_exists'):
            self.store.restore(self.record, self.data, self.quota, manifest)
        self.assertEqual((self.data / '用户项目/分镜.json').read_bytes(), original)

    def test_quota_violation_never_commits(self):
        with self.assertRaisesRegex(StorageError, 'storage_quota_exceeded'):
            self.store.snapshot(self.record, self.data, 1)
        self.assertIsNone(self.store.load_manifest(self.record, self.quota))

    def test_invalid_manifest_is_rejected_before_restore(self):
        manifest = self.snapshot()
        broken = {**manifest, 'usedBytes': 0}
        broken['sha256'] = manifest_digest(broken)
        base = self.store.base_key(self.record)
        self.backend.objects[base + '/snapshots/' + broken['sha256'] + '.json'] = canonical_json(broken)
        self.backend.objects[base + '/generations/2.json'] = canonical_json({'sha256': broken['sha256']})
        with self.assertRaisesRegex(StorageError, 'storage_manifest_checksum'):
            self.store.load_manifest(self.record, self.quota)

    def test_optional_configuration_preserves_existing_runtime(self):
        self.assertIsNone(WorkspaceStorage.from_config({}))
        self.assertIsNone(WorkspaceStorage.from_config({'objectStorage': None}))
        with self.assertRaisesRegex(StorageError, 'storage_invalid_provider'):
            WorkspaceStorage.from_config({'objectStorage': {'provider': 'unknown'}})


class CosBackendTests(unittest.TestCase):
    def test_cos_writer_uses_create_only_md5(self):
        class Client:
            def put_object(self, **kwargs):
                self.request = kwargs
        backend = CosBackend.__new__(CosBackend)
        backend.client = Client()
        backend.bucket = 'fixture-1234567890'
        backend.service_error = RuntimeError
        self.assertTrue(backend.create('private/object', b'data'))
        self.assertEqual(backend.client.request['ForbidOverwrite'], 'true')
        self.assertTrue(backend.client.request['EnableMD5'])

    def test_presigns_only_get_with_bounded_expiry(self):
        class Client:
            def get_presigned_url(self, **kwargs):
                self.request = kwargs
                return 'https://objects.example.test/private.png?signature=fixture'

        backend = CosBackend.__new__(CosBackend)
        backend.client = Client()
        backend.bucket = 'fixture-1234567890'
        self.assertIn('signature=fixture', backend.presign_get('creative-studio/v1/shared/a/image'))
        self.assertEqual(backend.client.request['Method'], 'GET')
        self.assertEqual(backend.client.request['Expired'], 900)
        with self.assertRaisesRegex(StorageError, 'storage_invalid_expiry'):
            backend.presign_get('creative-studio/v1/shared/a/image', expires=30)


if __name__ == '__main__':
    unittest.main()
