import hashlib
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from checkpoint import CheckpointStorage, checkpoint_record
from object_store import StorageError, WorkspaceStorage, canonical_json
from retention import CheckpointRetention, CosMaintenanceBackend, Retention, GRACE, MAX_BATCH, object_entry, validate_registry
from test_object_store import MemoryBackend, NODE, NODE_B, PREFIX, WORKSPACE

NOW = datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
OLD = NOW - GRACE - timedelta(days=1)
RECENT = NOW - timedelta(days=1)


class MaintenanceMemoryBackend(MemoryBackend):
    def __init__(self):
        super().__init__()
        self.modified = {}
        self.removed = []
        self.hidden = set()
        self.versioning = False
        self.age = OLD
        self.delete_confirmed = True
        self.change_inventory = False
        self.list_count = 0

    def create(self, key, body):
        created = super().create(key, body)
        if created:
            self.modified[key] = self.age
        return created

    def ensure_versioning_disabled(self):
        if self.versioning:
            raise StorageError('retention_versioning_enabled')

    def describe(self, key):
        if key not in self.objects:
            return None
        content = self.objects[key]
        return object_entry(key, len(content), self.modified[key].isoformat(), hashlib.sha256(content).hexdigest())

    def inventory(self, prefix):
        self.list_count += 1
        values = [self.describe(key) for key in sorted(self.objects) if key.startswith(prefix) and key not in self.hidden]
        if self.change_inventory and self.list_count % 2 == 0 and values:
            values.pop()
        return values

    def remove(self, key):
        self.removed.append(key)
        if self.delete_confirmed:
            del self.objects[key]
            del self.modified[key]


class ListingClient:
    def __init__(self, pages):
        self.pages = iter(pages)
        self.calls = []

    def list_objects(self, **params):
        self.calls.append(params)
        return next(self.pages)


class RetentionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.data = self.root / 'data'
        self.data.mkdir()
        self.backend = MaintenanceMemoryBackend()
        self.store = WorkspaceStorage(self.backend, PREFIX, NODE, owner=(os.getuid(), os.getgid()))
        self.quota = 1024 * 1024
        self.record = {'workspaceId': WORKSPACE, 'instanceKey': 'w' + WORKSPACE.replace('-', ''), 'generation': 6}
        self.prefix = self.store.base_key(self.record) + '/'
        self.receipts = []
        self.manifests = {}
        (self.data / 'shared').write_bytes(b'common to all snapshots')
        for generation in (2, 4, 6):
            self.manifests[generation] = self.snapshot(generation)
        self.retention = Retention(self.store, self.record, self.quota, self.manifests[6]['sha256'], [2, 4, 6])

    def tearDown(self):
        self.temp.cleanup()

    def test_cos_inventory_uses_authorized_root_prefix_and_filters_workspace_locally(self):
        def row(key):
            return {'Key': key, 'Size': 7, 'LastModified': NOW.isoformat(), 'ETag': '"etag"'}

        client = ListingClient([
            {'Contents': [row('creative-studio/v1/000-other/blobs/a')], 'IsTruncated': 'true'},
            {'Contents': [row(self.prefix + 'blobs/a')], 'IsTruncated': 'false'},
        ])
        backend = object.__new__(CosMaintenanceBackend)
        backend.authorized_prefix = 'creative-studio/v1/'
        backend.client = client
        backend.bucket = 'test-1234567890'

        result = backend.inventory(self.prefix)

        self.assertEqual([entry['key'] for entry in result], [self.prefix + 'blobs/a'])
        self.assertEqual([call['Prefix'] for call in client.calls],
                         ['creative-studio/v1/', 'creative-studio/v1/'])
        self.assertEqual(client.calls[1]['Marker'], 'creative-studio/v1/000-other/blobs/a')

    def test_cos_inventory_refuses_keys_outside_authorized_prefix(self):
        row = {'Key': 'other-prefix/workspace/blobs/a', 'Size': 7,
               'LastModified': NOW.isoformat(), 'ETag': '"etag"'}
        client = ListingClient([{'Contents': [row], 'IsTruncated': 'false'}])
        backend = object.__new__(CosMaintenanceBackend)
        backend.authorized_prefix = 'creative-studio/v1/'
        backend.client = client
        backend.bucket = 'test-1234567890'

        with self.assertRaisesRegex(StorageError, 'retention_scope_mismatch'):
            backend.inventory('creative-studio/v1/workspace/')

    def test_cos_inventory_rejects_marker_beyond_page_and_truncated_empty_page(self):
        def row(key):
            return {'Key': key, 'Size': 7, 'LastModified': NOW.isoformat(), 'ETag': '"etag"'}

        backend = object.__new__(CosMaintenanceBackend)
        backend.authorized_prefix = 'creative-studio/v1/'
        backend.bucket = 'test-1234567890'
        backend.client = ListingClient([{
            'Contents': [row('creative-studio/v1/000-other/blobs/a')],
            'IsTruncated': 'true',
            'NextMarker': 'creative-studio/v1/zzz',
        }])
        with self.assertRaisesRegex(StorageError, 'retention_invalid_inventory'):
            backend.inventory('creative-studio/v1/workspace/')

        backend.client = ListingClient([{
            'Contents': [],
            'IsTruncated': 'true',
            'NextMarker': 'creative-studio/v1/workspace/blobs/a',
        }])
        with self.assertRaisesRegex(StorageError, 'retention_invalid_inventory'):
            backend.inventory('creative-studio/v1/workspace/')

    def test_cos_inventory_rejects_nonincreasing_keys_within_page(self):
        def row(key):
            return {'Key': key, 'Size': 7, 'LastModified': NOW.isoformat(), 'ETag': '"etag"'}

        backend = object.__new__(CosMaintenanceBackend)
        backend.authorized_prefix = 'creative-studio/v1/'
        backend.bucket = 'test-1234567890'
        backend.client = ListingClient([{
            'Contents': [
                row('creative-studio/v1/000-other/blobs/b'),
                row('creative-studio/v1/000-other/blobs/a'),
            ],
            'IsTruncated': 'true',
            'NextMarker': 'creative-studio/v1/000-other/blobs/b',
        }])
        with self.assertRaisesRegex(StorageError, 'retention_scope_mismatch'):
            backend.inventory('creative-studio/v1/workspace/')

    def snapshot(self, generation):
        (self.data / 'file').write_bytes(f'snapshot {generation}'.encode())
        return self.store.snapshot({**self.record, 'generation': generation}, self.data, self.quota)

    def apply(self, plan):
        return self.retention.apply(plan, NOW, lambda: None, self.receipts.append)

    def test_phased_cleanup_preserves_current_previous_and_shared_blobs(self):
        isolated = self.store.snapshot({'workspaceId': NODE_B, 'instanceKey': 'w' + NODE_B.replace('-', ''), 'generation': 2}, self.data, self.quota)
        other_keys = set(key for key in self.backend.objects if not key.startswith(self.prefix))
        old_only = self.prefix + 'blobs/' + next(entry['sha256'] for entry in self.manifests[2]['files'] if entry['path'] == 'file')
        old_digest = self.manifests[2]['sha256']
        first = self.retention.plan(NOW)
        self.assertEqual(first['phase'], 'generations')
        self.assertEqual([row['key'] for row in first['objects']], [self.prefix + 'generations/2.json'])
        self.assertTrue(first['planSha256'])
        self.assertEqual(self.apply(first), 1)
        self.assertIn(old_only, self.backend.objects)
        second = self.retention.plan(NOW)
        self.assertEqual(second['phase'], 'snapshots')
        self.assertEqual([row['key'] for row in second['objects']], [self.prefix + 'snapshots/' + old_digest + '.json'])
        self.apply(second)
        third = self.retention.plan(NOW)
        self.assertEqual(third['phase'], 'blobs')
        self.assertEqual([row['key'] for row in third['objects']], [old_only])
        self.apply(third)
        self.assertNotIn(old_only, self.backend.objects)
        self.assertEqual(self.retention.plan(NOW)['objects'], [])
        self.assertTrue(other_keys <= set(self.backend.objects))
        for generation in (4, 6):
            root = self.root / f'restored-{generation}'
            root.mkdir()
            self.store.restore(self.record, root, self.quota, self.manifests[generation])
            self.assertEqual((root / 'file').read_bytes(), f'snapshot {generation}'.encode())
            self.assertEqual((root / 'shared').read_bytes(), b'common to all snapshots')
        self.assertEqual([row['key'] for row in self.receipts], self.backend.removed)
        self.assertEqual(len(self.receipts), 3)
        self.assertTrue(isolated['sha256'])

    def test_recent_orphan_and_its_older_blob_are_protected(self):
        orphan_blob = self.prefix + 'blobs/' + hashlib.sha256(b'recent orphan').hexdigest()
        self.backend.create(orphan_blob, b'recent orphan')
        # Simulate a failed stop whose manifest was uploaded later than its
        # content. It retains old referenced data during the grace period.
        self.backend.age = RECENT
        self.backend.fail_generations = True
        (self.data / 'file').write_bytes(b'recent orphan')
        with self.assertRaisesRegex(StorageError, 'storage_write_failed'):
            self.store.snapshot({**self.record, 'generation': 5}, self.data, self.quota)
        self.retention.stop_generations.add(5)
        self.backend.create(self.prefix + 'blobs/' + hashlib.sha256(b'fresh unrelated').hexdigest(), b'fresh unrelated')
        for phase in ('generations', 'snapshots', 'blobs'):
            plan = self.retention.plan(NOW)
            self.assertEqual(plan['phase'], phase)
            self.apply(plan)
        self.assertIn(orphan_blob, self.backend.objects)
        self.assertTrue(any(content == b'fresh unrelated' for content in self.backend.objects.values()))

    def test_missing_listing_current_and_previous_still_protect_their_blobs(self):
        for generation in (4, 6):
            self.backend.hidden.add(self.prefix + f'generations/{generation}.json')
            self.backend.hidden.add(self.prefix + 'snapshots/' + self.manifests[generation]['sha256'] + '.json')
        for _ in range(3):
            self.apply(self.retention.plan(NOW))
        for generation in (4, 6):
            for entry in self.manifests[generation]['files']:
                self.assertIn(self.prefix + 'blobs/' + entry['sha256'], self.backend.objects)

    def test_versioning_and_uncertain_inventory_refuse_deletion(self):
        self.backend.versioning = True
        with self.assertRaisesRegex(StorageError, 'retention_versioning_enabled'):
            self.retention.plan(NOW)
        self.backend.versioning = False
        self.backend.change_inventory = True
        with self.assertRaisesRegex(StorageError, 'retention_inventory_changed'):
            self.retention.plan(NOW)
        self.assertEqual(self.backend.removed, [])

    def test_unknown_generation_and_missing_current_snapshot_refuse_deletion(self):
        key = self.prefix + 'generations/7.json'
        self.backend.create(key, canonical_json({'sha256': 'a' * 64}))
        with self.assertRaisesRegex(StorageError, 'retention_unknown_generation'):
            self.retention.plan(NOW)
        self.backend.objects.pop(key)
        self.backend.objects.pop(self.prefix + 'generations/6.json')
        with self.assertRaisesRegex(StorageError, 'retention_current_snapshot_missing'):
            self.retention.plan(NOW)
        self.assertEqual(self.backend.removed, [])

    def test_changed_plan_or_protected_data_aborts_apply(self):
        plan = self.retention.plan(NOW)
        self.backend.create(self.prefix + 'blobs/' + hashlib.sha256(b'orphan').hexdigest(), b'orphan')
        with self.assertRaisesRegex(StorageError, 'retention_plan_changed'):
            self.apply(plan)
        plan = self.retention.plan(NOW)
        current = next(entry for entry in self.manifests[6]['files'] if entry['path'] == 'file')
        self.backend.objects[self.prefix + 'blobs/' + current['sha256']] = b'x' * current['size']
        with self.assertRaisesRegex(StorageError, 'retention_protected_blob_checksum'):
            self.apply(plan)
        self.assertEqual(self.backend.removed, [])

    def test_unconfirmed_delete_has_no_receipt(self):
        plan = self.retention.plan(NOW)
        self.backend.delete_confirmed = False
        with self.assertRaisesRegex(StorageError, 'retention_delete_unconfirmed'):
            self.apply(plan)
        self.assertEqual(self.receipts, [])

    def test_registry_fence_is_checked_before_plan_and_each_delete(self):
        plan = self.retention.plan(NOW)
        calls = []
        def fence():
            calls.append(True)
            if len(calls) == 2:
                raise StorageError('retention_registry_changed')
        with self.assertRaisesRegex(StorageError, 'retention_registry_changed'):
            self.retention.apply(plan, NOW, fence, self.receipts.append)
        self.assertEqual(self.backend.removed, [])

    def test_batch_limit_and_separate_metadata_phases(self):
        self.apply(self.retention.plan(NOW))
        self.apply(self.retention.plan(NOW))
        for number in range(MAX_BATCH + 2):
            content = f'orphan {number}'.encode()
            self.backend.create(self.prefix + 'blobs/' + hashlib.sha256(content).hexdigest(), content)
        plan = self.retention.plan(NOW)
        self.assertEqual(plan['phase'], 'blobs')
        self.assertEqual(len(plan['objects']), MAX_BATCH)
        self.apply(plan)
        self.assertEqual(len(self.retention.plan(NOW)['objects']), 3)


class CheckpointRetentionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.data = self.root / 'data'
        self.data.mkdir()
        self.backend = MaintenanceMemoryBackend()
        self.store = WorkspaceStorage(self.backend, PREFIX, NODE, owner=(os.getuid(), os.getgid()))
        self.checkpoints = CheckpointStorage(self.store)
        self.quota = 1024 * 1024
        self.record = {'workspaceId': WORKSPACE, 'instanceKey': 'w' + WORKSPACE.replace('-', ''), 'generation': 10}
        self.operations = []
        self.manifests = {}
        # UUID integer ordering intentionally contradicts scheduler save ordering.
        self.ids = ['ffffffff-ffff-4fff-8fff-ffffffffffff', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc']
        self.prefix = self.checkpoints._storage.base_key(self.record) + '/'
        (self.data / 'shared').write_bytes(b'shared save data')
        for number, checkpoint in enumerate(self.ids[:3], 1):
            self.capture(checkpoint, number)
        self.stop = self.store.snapshot(self.record, self.data, self.quota)

    def tearDown(self):
        self.temp.cleanup()

    def capture(self, checkpoint, generation):
        (self.data / 'scene').write_bytes(f'scene {generation}'.encode())
        manifest = self.checkpoints.capture(self.record, checkpoint, self.data, self.quota)
        self.operations.append({'id': checkpoint, 'kind': 'checkpoint', 'state': 'succeeded',
                                'generation': generation, 'node_id': NODE,
                                'payload': {'checkpointId': checkpoint, 'checkpointSha256': manifest['sha256']}})
        self.manifests[checkpoint] = manifest
        return manifest

    def retention(self):
        return CheckpointRetention(self.store, self.record, self.quota, self.operations)

    def key(self, checkpoint):
        generation = checkpoint_record(self.record, checkpoint)['generation']
        return self.prefix + f'generations/{generation}.json'

    def test_preserves_latest_successes_in_scheduler_order_and_stopped_storage(self):
        isolated_keys = {key for key in self.backend.objects if not key.startswith(self.prefix)}
        retained = self.ids[1:3][::-1]
        old_manifest = self.manifests[self.ids[0]]
        old_blob = self.prefix + 'blobs/' + next(entry['sha256'] for entry in old_manifest['files'] if entry['path'] == 'scene')
        retention = self.retention()
        for phase, key in [('generations', self.key(self.ids[0])),
                           ('snapshots', self.prefix + 'snapshots/' + old_manifest['sha256'] + '.json'),
                           ('blobs', old_blob)]:
            plan = retention.plan(NOW)
            self.assertEqual(plan['namespace'], 'checkpoints')
            self.assertEqual(plan['retainedCheckpointIds'], retained)
            self.assertEqual(plan['phase'], phase)
            self.assertEqual([item['key'] for item in plan['objects']], [key])
            self.assertEqual(retention.apply(plan, NOW, lambda: None, lambda _: None), 1)
        self.assertEqual(retention.plan(NOW)['objects'], [])
        self.assertTrue(isolated_keys <= set(self.backend.objects))
        self.assertEqual(self.store.load_manifest(self.record, self.quota), self.stop)
        for checkout in retained:
            output = self.root / checkout
            output.mkdir()
            self.checkpoints.restore(self.record, checkout, self.manifests[checkout]['sha256'], output, self.quota)
            self.assertEqual((output / 'shared').read_bytes(), b'shared save data')

    def test_requires_both_exact_receipts_even_if_listing_omits_them(self):
        for checkpoint in self.ids[1:3]:
            self.backend.hidden.add(self.key(checkpoint))
            self.backend.hidden.add(self.prefix + 'snapshots/' + self.manifests[checkpoint]['sha256'] + '.json')
        retention = self.retention()
        plan = retention.plan(NOW)
        self.assertEqual(plan['retainedCheckpointIds'], self.ids[1:3][::-1])
        self.backend.objects.pop(self.key(self.ids[1]))
        with self.assertRaisesRegex(StorageError, 'retention_checkpoint_missing'):
            retention.plan(NOW)
        self.assertEqual(self.backend.removed, [])

    def test_rejects_receipt_digest_or_identity_mismatch(self):
        self.operations[-1]['payload']['checkpointSha256'] = 'a' * 64
        with self.assertRaisesRegex(StorageError, 'retention_invalid_checkpoint_receipt'):
            self.retention().plan(NOW)
        self.operations[-1]['payload']['checkpointSha256'] = self.manifests[self.ids[2]]['sha256']
        self.operations[-1]['payload']['checkpointId'] = self.ids[1]
        with self.assertRaisesRegex(StorageError, 'retention_invalid_checkpoint_receipt'):
            self.retention()
        self.assertEqual(self.backend.removed, [])

    def test_keeps_recent_orphan_manifest_and_older_referenced_blob(self):
        orphan_content = b'partial checkpoint'
        orphan_key = self.prefix + 'blobs/' + hashlib.sha256(orphan_content).hexdigest()
        self.backend.create(orphan_key, orphan_content)
        self.backend.age = RECENT
        self.backend.fail_generations = True
        (self.data / 'scene').write_bytes(orphan_content)
        with self.assertRaisesRegex(StorageError, 'storage_write_failed'):
            self.checkpoints.capture(self.record, self.ids[3], self.data, self.quota)
        self.operations.append({'id': self.ids[3], 'kind': 'checkpoint', 'state': 'failed', 'generation': 4,
                                'node_id': NODE, 'payload': {}})
        retention = self.retention()
        for _ in range(3):
            retention.apply(retention.plan(NOW), NOW, lambda: None, lambda _: None)
        self.assertIn(orphan_key, self.backend.objects)
        self.assertEqual(retention.plan(NOW)['retainedCheckpointIds'], self.ids[1:3][::-1])

    def test_old_receipt_manifest_hidden_and_marker_deleted_still_protects_blobs(self):
        old = self.ids[0]
        old_manifest = self.manifests[old]
        old_blob = self.prefix + 'blobs/' + next(entry['sha256'] for entry in old_manifest['files'] if entry['path'] == 'scene')
        retention = self.retention()
        retention.apply(retention.plan(NOW), NOW, lambda: None, lambda _: None)
        self.backend.hidden.add(self.prefix + 'snapshots/' + old_manifest['sha256'] + '.json')
        plan = retention.plan(NOW)
        self.assertNotIn(old_blob, [row['key'] for row in plan['objects']])


class RegistryTests(unittest.TestCase):
    def setUp(self):
        self.row = {'id': WORKSPACE, 'state': 'stopped', 'storage_mode': 'object', 'cache_present': False,
                    'node_id': NODE, 'object_snapshot': 'a' * 64, 'last_error_code': None,
                    'generation': 6, 'object_stored_bytes': 100, 'storage_quota_bytes': 1000,
                    'instance_key': 'w' + WORKSPACE.replace('-', ''), 'active_operations': 0, 'active_tasks': 0,
                    'runtime_active_operations': 0, 'runtime_active_tasks': 0}
        self.operations = [{'id': NODE_B, 'generation': 6, 'node_id': NODE, 'kind': 'stop', 'state': 'succeeded'}]
        self.record = {'workspaceId': WORKSPACE, 'instanceKey': self.row['instance_key'], 'generation': 6,
                       'operationId': NODE_B, 'kind': 'stop', 'state': 'stopped', 'storageMode': 'object',
                       'storageAuthority': 'committed', 'objectSnapshot': 'a' * 64, 'objectStoredBytes': 100,
                       'quotaBytes': 1000, 'result': {'outcome': 'succeeded', 'cachePresent': False}}

    def test_only_authoritative_stopped_workspace_is_eligible(self):
        validate_registry(self.row, self.operations, self.record, NODE)
        for changes in ({'state': 'ready'}, {'cache_present': True}, {'active_tasks': 1}, {'runtime_active_operations': 1},
                        {'last_error_code': 'uncertain'}, {'node_id': NODE_B}):
            with self.subTest(changes=changes), self.assertRaisesRegex(StorageError, 'retention_workspace_not_safe'):
                validate_registry({**self.row, **changes}, self.operations, self.record, NODE)

    def test_pending_and_journal_mismatch_are_rejected(self):
        with self.assertRaisesRegex(StorageError, 'retention_operation_uncertain'):
            validate_registry(self.row, [{**self.operations[0], 'state': 'claimed'}], self.record, NODE)
        with self.assertRaisesRegex(StorageError, 'retention_journal_mismatch'):
            validate_registry(self.row, self.operations, {**self.record, 'storageAuthority': 'local'}, NODE)
        with self.assertRaisesRegex(StorageError, 'retention_journal_mismatch'):
            validate_registry(self.row, self.operations, {**self.record, 'objectSnapshot': 'b' * 64}, NODE)


if __name__ == '__main__':
    unittest.main()
