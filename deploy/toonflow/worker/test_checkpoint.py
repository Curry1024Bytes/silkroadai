import os
import copy
from contextlib import contextmanager
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import URLError

from checkpoint import CheckpointStorage
from object_store import StorageError, WorkspaceStorage, canonical_json
from runtime import Runtime, WorkerError
from storage_budget import StorageBudget
from test_object_store import MemoryBackend, NODE, NODE_B, PREFIX, WORKSPACE
from worker import Worker


CHECKPOINT = '8bb94b4e-f943-46dc-9f39-a8fb61d65ecc'
OTHER_CHECKPOINT = '652bfbde-683e-42cd-bb44-fe2283af1141'


class CheckpointStorageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.staging = self.root / 'staged'
        self.staging.mkdir()
        self.file = self.staging / 'scene.json'
        self.file.write_bytes(b'{"scene":1}')
        self.target = self.root / 'restore'
        self.target.mkdir()
        self.backend = MemoryBackend()
        self.budget = StorageBudget.initialize(self.root / 'ledger.sqlite', 'fixture-1234567890',
                                               PREFIX, NODE, '100000', 80, {})
        self.budget.verify_owner(self.backend, initialize=True)
        self.store = WorkspaceStorage(self.backend, PREFIX, NODE,
                                      owner=(os.getuid(), os.getgid()), budget=self.budget)
        self.checkpoints = CheckpointStorage(self.store)
        self.record = {'workspaceId': WORKSPACE, 'instanceKey': 'w' + WORKSPACE.replace('-', ''), 'generation': 3}
        self.quota = 1024

    def capture(self, checkpoint=CHECKPOINT):
        return self.checkpoints.capture(self.record, checkpoint, self.staging, self.quota)

    def restore(self, digest, checkpoint=CHECKPOINT, record=None):
        return self.checkpoints.restore(record or self.record, checkpoint, digest, self.target, self.quota)

    def test_checkpoints_share_blobs_and_budget_but_are_outside_stop_snapshot_namespace(self):
        base = self.store.base_key(self.record) + '/'
        stopped = self.store.snapshot(self.record, self.staging, self.quota)
        before = {key: value for key, value in self.backend.objects.items() if key.startswith(base)}
        first = self.capture()
        second = self.capture(OTHER_CHECKPOINT)

        self.assertNotEqual(first['sha256'], second['sha256'])
        self.assertEqual(self.capture(), first)
        self.assertEqual(self.record['generation'], 3)
        self.assertEqual(self.store.load_manifest(self.record, self.quota), stopped)
        self.assertEqual({key: value for key, value in self.backend.objects.items() if key.startswith(base)}, before)
        checkpoint_keys = [key for key in self.backend.objects if key.startswith(PREFIX + '/_checkpoints/')]
        self.assertEqual(len(checkpoint_keys), 5)
        self.assertEqual(sum('/blobs/' in key for key in checkpoint_keys), 1)
        self.assertEqual(int(self.budget.status()['accountedBytes']), sum(map(len, self.backend.objects.values())))
        self.assertEqual(self.restore(first['sha256']), first)
        self.assertEqual((self.target / 'scene.json').read_bytes(), self.file.read_bytes())

    def test_uncommitted_objects_are_invisible_and_retry_can_publish_them(self):
        self.backend.fail_generations = True
        with self.assertRaisesRegex(StorageError, 'storage_write_failed'):
            self.capture()
        manifest_key = next(key for key in self.backend.objects if '/snapshots/' in key)
        digest = Path(manifest_key).stem
        with self.assertRaisesRegex(StorageError, 'checkpoint_missing'):
            self.restore(digest)
        self.assertFalse(list(self.target.iterdir()))
        self.assertGreater(int(self.budget.status()['pendingBytes']), 0)

        self.backend.fail_generations = False
        self.assertEqual(self.capture()['sha256'], digest)
        self.assertEqual(self.budget.status()['pendingBytes'], '0')
        self.assertEqual(self.restore(digest)['sha256'], digest)

    def test_existing_checkpoint_cannot_be_rebound_to_changed_input(self):
        original = self.capture()
        self.file.write_bytes(b'{"scene":2}')
        with self.assertRaisesRegex(StorageError, 'storage_generation_conflict'):
            self.capture()
        self.restore(original['sha256'])
        self.assertEqual((self.target / 'scene.json').read_bytes(), b'{"scene":1}')

    def test_restore_requires_both_exact_identity_and_digest(self):
        original = self.capture()
        other = self.capture(OTHER_CHECKPOINT)
        other_record = {'workspaceId': NODE_B, 'instanceKey': 'w' + NODE_B.replace('-', ''), 'generation': 3}
        with self.assertRaisesRegex(StorageError, 'checkpoint_digest_mismatch'):
            self.restore(original['sha256'], checkpoint=OTHER_CHECKPOINT)
        with self.assertRaisesRegex(StorageError, 'checkpoint_missing'):
            self.restore(original['sha256'], record=other_record)
        marker = next(key for key, value in self.backend.objects.items()
                      if '/generations/' in key and value == canonical_json({'sha256': original['sha256']}))
        self.backend.objects[marker] = canonical_json({'sha256': other['sha256']})
        with self.assertRaisesRegex(StorageError, 'storage_generation_conflict'):
            self.restore(other['sha256'])
        self.assertFalse(list(self.target.iterdir()))

    def test_invalid_id_and_pin_are_rejected_before_object_access(self):
        with self.assertRaisesRegex(StorageError, 'checkpoint_invalid_id'):
            self.capture('../outside')
        with self.assertRaisesRegex(StorageError, 'checkpoint_invalid_digest'):
            self.restore(None)
        self.assertEqual(set(self.backend.objects), {self.budget.owner_key})

    def runtime(self):
        directory = patch("runtime.private_directory")
        directory.start()
        self.addCleanup(directory.stop)
        runtime = Runtime.__new__(Runtime)
        runtime.root = self.root
        runtime.config = {"liveCheckpoints": True, "diskReserveBytes": "128"}
        runtime.storage = self.store
        runtime.used = lambda _: self.quota
        runtime.persist = lambda: None
        self.record.update(storageMode="object", storageAuthority="local", state="ready",
                           kind="start", operationId=OTHER_CHECKPOINT, payload={}, result={},
                           quotaBytes=self.quota)
        return runtime

    def test_captured_progress_is_durable_before_cloud_access_and_retry_reuses_copy(self):
        runtime = self.runtime()
        journal = []
        receives = []
        live_reads = []
        original_read = self.backend.read

        @contextmanager
        def read(key):
            live_reads.append(key)
            with original_read(key) as value:
                yield value

        class Control:
            def post(inner, endpoint, body):
                self.assertEqual(endpoint, "complete")
                self.assertEqual(body["outcome"], "captured")
                self.assertTrue(journal[-1][self.record["instanceKey"]]["checkpointCaptured"])
                self.assertFalse(live_reads)
                receives.append(body)
                if len(receives) == 1:
                    raise URLError("simulated network failure")
                return {"accepted": True}

        @contextmanager
        def capture(*_):
            yield self.staging

        records = {self.record["instanceKey"]: self.record}
        worker = Worker(runtime, Control(), records, lambda: journal.append(copy.deepcopy(records)))
        op = {"id": CHECKPOINT, "workspaceId": WORKSPACE, "instanceKey": self.record["instanceKey"],
              "generation": 4, "kind": "checkpoint", "claimToken": "A" * 43, "payload": {}}
        with patch("runtime.capture_exists", return_value=True), patch("runtime.capture_workspace", capture), \
                patch.object(runtime, "cleanup_checkpoint"), patch.object(self.backend, "read", read), \
                patch("worker.time.sleep"):
            result = worker.execute(op)
        self.assertEqual(result["outcome"], "succeeded")
        self.assertEqual(self.record["checkpointFailures"], 1)
        self.assertEqual(receives, [{
            "id": CHECKPOINT, "generation": 4,
            "claimToken": "A" * 43, "outcome": "captured",
        }] * 2)
        self.assertTrue(live_reads)

    def test_acknowledged_copy_missing_never_recaptures_live_workspace(self):
        runtime = self.runtime()
        self.record.update(operationId=CHECKPOINT, checkpointCaptured=True)
        with patch("runtime.capture_exists", return_value=False), patch("runtime.capture_workspace") as capture:
            with self.assertRaisesRegex(WorkerError, "live_checkpoint_copy_missing"):
                runtime.checkpoint(self.record, {})
            capture.assert_not_called()
            manifest = self.capture()
            with patch.object(runtime, "checkpoint_captured", create=True) as notify:
                result = runtime.checkpoint(self.record, {})
            notify.assert_called_once()
            capture.assert_not_called()
        self.assertEqual(result["checkpointSha256"], manifest["sha256"])
