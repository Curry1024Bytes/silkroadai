"""Storage capacity is reserved durably, including incomplete snapshots."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sqlite3
import tempfile
import unittest

from object_store import StorageError, WorkspaceStorage
from storage_budget import StorageBudget, inventory_once, now, stable_inventory
from test_object_store import MemoryBackend, NODE, PREFIX, WORKSPACE

BUCKET = 'fixture-1234567890'


class BudgetTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()
        self.path = self.root / 'budget.sqlite'
        self.backend = MemoryBackend()
        self.limit = '10000'
        self.budget = self.initialize()
        self.budget.verify_owner(self.backend, initialize=True)

    def tearDown(self):
        self.temp.cleanup()

    def initialize(self, inventory=None, path=None, limit=None):
        return StorageBudget.initialize(path or self.path, BUCKET, PREFIX, NODE,
                                        limit or self.limit, 80, inventory or {})

    def reload(self, limit=None):
        return StorageBudget(self.path, BUCKET, PREFIX, NODE, limit or self.limit)

    def test_pre_upload_reservation_survives_failure_and_restart(self):
        before = int(self.budget.status()['accountedBytes'])
        key = PREFIX + '/workspace/blob'
        self.budget.reserve(key, 100)
        reopened = self.reload()
        self.assertEqual(int(reopened.status()['accountedBytes']), before + 100)
        self.assertEqual(reopened.status()['pendingBytes'], '100')
        reopened.reserve(key, 100)
        self.assertEqual(reopened.status()['pendingBytes'], '100')
        with self.assertRaisesRegex(StorageError, 'storage_budget_size_mismatch'):
            reopened.reserve(key, 101)
        reopened.observe(key, 100)
        self.assertEqual(reopened.status()['pendingBytes'], '0')
        self.assertEqual(int(reopened.status()['accountedBytes']), before + 100)

    def test_competing_reservations_cannot_cross_limit(self):
        accounted = int(self.budget.status()['accountedBytes'])
        budget = self.reload(str(accounted + 100))

        def attempt(index):
            try:
                budget.reserve(PREFIX + f'/workspace/{index}', 80)
                return True
            except StorageError as error:
                self.assertEqual(str(error), 'storage_budget_exceeded')
                return False

        with ThreadPoolExecutor(max_workers=8) as pool:
            accepted = list(pool.map(attempt, range(8)))
        self.assertEqual(sum(accepted), 1)
        self.assertEqual(budget.status()['accountedBytes'], str(accounted + 80))
        self.assertTrue(budget.status()['warning'])

    def test_inventory_older_than_24_hours_warns(self):
        checked_at = (datetime.now(timezone.utc) - timedelta(days=1, seconds=1))
        checked_at = checked_at.isoformat(timespec='microseconds').replace('+00:00', 'Z')
        with sqlite3.connect(self.path) as db:
            db.execute('UPDATE inventory SET checked_at = ? WHERE id = 1', (checked_at,))
        self.assertTrue(self.budget.status()['warning'])

    def test_unknown_reservation_held_until_explicit_confirmed_deletion(self):
        key = PREFIX + '/workspace/a'
        self.budget.reserve(key, 80)
        self.budget.reconcile({})
        self.assertEqual(self.budget.status()['pendingBytes'], '80')
        self.budget.reconcile({key: 80, PREFIX + '/external-metadata': 50})
        self.assertEqual(self.budget.status()['pendingBytes'], '0')
        self.assertEqual(self.budget.status()['inventoryBytes'], '130')
        accounted = int(self.budget.status()['accountedBytes'])
        self.budget.reconcile({})
        self.assertEqual(self.budget.status()['accountedBytes'], str(accounted))
        receipt = (key, 80, now())
        with self.assertRaisesRegex(StorageError, 'storage_budget_invalid_deletion'):
            self.budget.reconcile({key: 80}, [receipt])
        self.budget.reconcile({}, [receipt])
        self.assertEqual(self.budget.status()['accountedBytes'], str(accounted - 80))
        self.budget.reserve(key, 80)
        self.budget.reconcile({}, [receipt])
        self.assertEqual(self.budget.status()['pendingBytes'], '80')

    def test_inventory_counts_preexisting_unmanaged_objects_inside_managed_prefix(self):
        unmanaged_key = PREFIX + '/unmanaged/root-test.png'
        second = self.initialize({unmanaged_key: 125}, self.root / 'second.sqlite')
        self.assertEqual(second.status()['inventoryBytes'], '125')
        self.assertEqual(second.status()['accountedBytes'], '125')
        second.reconcile({unmanaged_key: 200})
        self.assertEqual(second.status()['accountedBytes'], '200')
        second.reconcile({unmanaged_key: 0})
        self.assertEqual(second.status()['inventoryBytes'], '0')
        self.assertEqual(second.status()['accountedBytes'], '200')

    def test_inventory_rejects_objects_outside_managed_prefix(self):
        with self.assertRaisesRegex(StorageError, 'storage_budget_prefix_mismatch'):
            self.initialize({'outside-prefix.png': 1}, self.root / 'outside.sqlite')
        with self.assertRaisesRegex(StorageError, 'storage_budget_prefix_mismatch'):
            self.budget.reconcile({'outside-prefix.png': 1})
        with self.assertRaisesRegex(StorageError, 'storage_budget_prefix_mismatch'):
            self.budget.observe('outside-prefix.png', 1)

    def test_legacy_outside_prefix_reservation_stays_pending(self):
        outside_key = 'legacy-outside-prefix.png'
        with sqlite3.connect(self.path) as db:
            db.execute('INSERT INTO objects VALUES (?, ?, 1, ?)', (outside_key, 95_828, now()))
        before = self.budget.status()['accountedBytes']
        self.budget.reconcile({})
        status = self.budget.status()
        self.assertEqual(status['accountedBytes'], before)
        self.assertEqual(status['pendingBytes'], '95828')

    def test_owner_marker_prevents_independent_second_writer(self):
        second = self.initialize(path=self.root / 'second.sqlite')
        with self.assertRaisesRegex(StorageError, 'storage_budget_owner_mismatch'):
            second.verify_owner(self.backend, initialize=True)
        self.backend.objects.pop(self.budget.owner_key)
        with self.assertRaisesRegex(StorageError, 'storage_budget_owner_mismatch'):
            self.budget.verify_owner(self.backend)

    def test_budgeted_snapshots_count_historical_and_metadata_bytes(self):
        store = WorkspaceStorage(self.backend, PREFIX, NODE, budget=self.budget)
        data = self.root / 'data'
        data.mkdir()
        file = data / 'file'
        file.write_text('first')
        record = {'workspaceId': WORKSPACE, 'instanceKey': 'w' + WORKSPACE.replace('-', ''), 'generation': 1}
        first = store.snapshot(record, data, 1024)
        expected = sum(map(len, self.backend.objects.values()))
        self.assertEqual(store.budget_status()['accountedBytes'], str(expected))
        store.snapshot(record, data, 1024)
        self.assertEqual(store.budget_status()['accountedBytes'], str(expected))
        file.write_text('second')
        record['generation'] = 2
        second = store.snapshot(record, data, 1024)
        self.assertNotEqual(first['sha256'], second['sha256'])
        self.assertGreater(sum(map(len, self.backend.objects.values())), expected)
        self.assertEqual(store.budget_status()['accountedBytes'], str(sum(map(len, self.backend.objects.values()))))
        self.assertEqual(store.budget_status()['pendingBytes'], '0')

    def test_budget_violation_preserves_prior_commit_and_local_data(self):
        store = WorkspaceStorage(self.backend, PREFIX, NODE, budget=self.budget)
        data = self.root / 'data'
        data.mkdir()
        file = data / 'file'
        file.write_text('first')
        record = {'workspaceId': WORKSPACE, 'instanceKey': 'w' + WORKSPACE.replace('-', ''), 'generation': 1}
        first = store.snapshot(record, data, 1024)
        store.budget = self.reload(store.budget_status()['accountedBytes'])
        record['generation'] = 2
        file.write_text('second')
        with self.assertRaisesRegex(StorageError, 'storage_budget_exceeded'):
            store.snapshot(record, data, 1024)
        self.assertEqual(file.read_text(), 'second')
        self.assertEqual(store.load_manifest(record, 1024, first['sha256']), first)
        self.assertIsNone(store.load_manifest(record, 1024))

    def test_failed_commit_is_charged_before_retry(self):
        store = WorkspaceStorage(self.backend, PREFIX, NODE, budget=self.budget)
        data = self.root / 'data'
        data.mkdir()
        (data / 'file').write_text('uncertain upload')
        record = {'workspaceId': WORKSPACE, 'instanceKey': 'w' + WORKSPACE.replace('-', ''), 'generation': 1}
        self.backend.fail_generations = True
        with self.assertRaisesRegex(StorageError, 'storage_write_failed'):
            store.snapshot(record, data, 1024)
        first_status = store.budget_status()
        self.assertGreater(int(first_status['pendingBytes']), 0)
        self.assertEqual(int(first_status['observedBytes']), sum(map(len, self.backend.objects.values())))
        store.budget = self.reload()
        self.backend.fail_generations = False
        store.snapshot(record, data, 1024)
        self.assertEqual(store.budget_status()['accountedBytes'], first_status['accountedBytes'])
        self.assertEqual(store.budget_status()['pendingBytes'], '0')

    def test_missing_ledger_fails_closed(self):
        self.path.unlink()
        with self.assertRaisesRegex(StorageError, 'storage_budget_unavailable'):
            self.reload()


class InventoryTests(unittest.TestCase):
    def test_pagination_requires_advancing_marker(self):
        class Client:
            def list_objects(self, **params):
                if params['Prefix'] != PREFIX + '/':
                    raise AssertionError('inventory must be prefix scoped')
                return {'IsTruncated': 'true', 'NextMarker': PREFIX + '/a',
                        'Contents': [{'Key': PREFIX + '/a', 'Size': '10'}]} if 'Marker' not in params else {
                             'IsTruncated': 'false', 'Contents': [{'Key': PREFIX + '/b', 'Size': '2'}]}

        backend = type('Backend', (), {'bucket': BUCKET, 'client': Client()})()
        self.assertEqual(stable_inventory(backend, PREFIX), {PREFIX + '/a': 10, PREFIX + '/b': 2})
        backend.client.list_objects = lambda **params: {'IsTruncated': 'true', 'NextMarker': PREFIX + '/a'}
        with self.assertRaisesRegex(StorageError, 'storage_budget_invalid_marker'):
            inventory_once(backend, PREFIX)

    def test_pagination_rejects_marker_beyond_page_and_truncated_empty_page(self):
        class Client:
            def __init__(self, response):
                self.response = response

            def list_objects(self, **params):
                return self.response

        backend = type('Backend', (), {'bucket': BUCKET, 'client': Client({
            'IsTruncated': 'true',
            'NextMarker': PREFIX + '/z',
            'Contents': [{'Key': PREFIX + '/a', 'Size': '10'}],
        })})()
        with self.assertRaisesRegex(StorageError, 'storage_budget_invalid_marker'):
            inventory_once(backend, PREFIX)

        backend.client.response = {
            'IsTruncated': 'true',
            'NextMarker': PREFIX + '/a',
            'Contents': [],
        }
        with self.assertRaisesRegex(StorageError, 'storage_budget_invalid_marker'):
            inventory_once(backend, PREFIX)

    def test_pagination_rejects_nonincreasing_keys_within_page(self):
        class Client:
            def list_objects(self, **params):
                return {
                    'IsTruncated': 'true',
                    'NextMarker': PREFIX + '/b',
                    'Contents': [
                        {'Key': PREFIX + '/b', 'Size': '10'},
                        {'Key': PREFIX + '/a', 'Size': '10'},
                    ],
                }

        backend = type('Backend', (), {'bucket': BUCKET, 'client': Client()})()
        with self.assertRaisesRegex(StorageError, 'storage_budget_inventory_changed'):
            inventory_once(backend, PREFIX)

    def test_inventory_rejects_out_of_scope_response(self):
        class Client:
            def list_objects(self, **params):
                return {'IsTruncated': 'false', 'Contents': [{'Key': 'outside-prefix.png', 'Size': '10'}]}

        backend = type('Backend', (), {'bucket': BUCKET, 'client': Client()})()
        with self.assertRaisesRegex(StorageError, 'storage_budget_inventory_scope'):
            inventory_once(backend, PREFIX)

    def test_inconsistent_inventory_cannot_initialize(self):
        class Client:
            def __init__(self):
                self.count = 0

            def list_objects(self, **params):
                self.count += 1
                return {'IsTruncated': 'false', 'Contents': [{'Key': PREFIX + '/a', 'Size': str(self.count)}]}

        backend = type('Backend', (), {'bucket': BUCKET, 'client': Client()})()
        with self.assertRaisesRegex(StorageError, 'storage_budget_inventory_changed'):
            stable_inventory(backend, PREFIX)


if __name__ == '__main__':
    unittest.main()
