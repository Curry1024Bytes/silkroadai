import copy
import hashlib
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from runtime import Runtime, WorkerError, GIB
from object_store import StorageError
from worker import Worker


WORKSPACE = "12345678-1234-4321-aaaa-123456789012"
KEY = "w" + WORKSPACE.replace("-", "")
TOKEN = "A" * 43


def start_payload(**fields):
    return {"quotaBytes": str(GIB), "memoryBytes": str(GIB), "cpuMillis": 1000,
            "diskReserveBytes": str(GIB), "storageMode": "object", **fields}


class FakeStore:
    def __init__(self):
        self.snapshots = {}
        self.unavailable = False
        self.fail_restore = False
        self.fail_verification = False
        self.restores = 0
        self.uploads = 0

    def snapshot(self, record, directory, quota):
        if self.unavailable:
            raise StorageError("offline")
        self.uploads += 1
        files = {p.relative_to(directory).as_posix(): p.read_bytes() for p in directory.rglob("*") if p.is_file()}
        payload = json.dumps({key: data.hex() for key, data in files.items()}, sort_keys=True).encode()
        digest = hashlib.sha256(payload + str(record["generation"]).encode()).hexdigest()
        manifest = {"sha256": digest, "generation": record["generation"], "usedBytes": sum(map(len, files.values()))}
        self.snapshots[digest] = (manifest, files)
        return manifest

    def load_manifest(self, record, quota, expected_snapshot=None):
        if self.unavailable or self.fail_verification:
            raise StorageError("offline")
        value = self.snapshots.get(expected_snapshot)
        return value[0] if value else None

    def restore(self, record, directory, quota, manifest):
        self.restores += 1
        for name, content in self.snapshots[manifest["sha256"]][1].items():
            path = directory / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
            if self.fail_restore:
                raise StorageError("incomplete_restore")


class FixtureRuntime(Runtime):
    """Filesystem fixture with mount and container simulation; lifecycle is real."""
    def __init__(self, directory, storage):
        self.root = Path(directory)
        for name in ("volumes", "workspaces", "backups"):
            (self.root / name).mkdir()
        self.storage = storage
        self.config = {"maxQuotaBytes": str(4 * GIB), "maxMemoryBytes": str(4 * GIB),
                       "maxCpuMillis": 4000, "maxRunning": 2, "diskReserveBytes": str(GIB)}
        self.gateway_keys = set()
        self.active = False
        self.mount_active = False
        self.started = 0
        self.assert_eviction = None

    def running(self, record):
        return self.active

    def mounted(self, record):
        return self.mount_active

    def ensure_mount(self, record, quota, reserve):
        data = self.directory(record) / "data"
        if not self.volume(record).exists():
            self.volume(record).write_bytes(b"test filesystem image")
        data.mkdir(parents=True, exist_ok=True)
        self.mount_active = True

    def unmount_workspace(self, record):
        self.mount_active = False

    def remove_cached_volume(self, record):
        if self.assert_eviction:
            self.assert_eviction(record)
        super().remove_cached_volume(record)
        data = self.directory(record) / "data"
        if data.exists():
            shutil.rmtree(data)

    def image_file(self, path):
        return path.stat()

    def capacity(self):
        return 4000, 4 * GIB, 16 * GIB, 0

    def sync_gateway(self, keys):
        self.gateway_keys = set(keys)

    def compose(self, record, *args):
        self.active = args[0] == "up"
        if self.active:
            self.started += 1
            if record.get("storageMode") == "object":
                assert record["storageAuthority"] == "local"

    def check_pair(self, record):
        return self.active

    def control(self, record, action="inspect"):
        return {"activeOperations": 0, "draining": action == "drain", "lastActivityAt": "2026-12-09T00:00:00Z"}

    def used(self, record):
        if record.get("storageAuthority") == "committed":
            return record["objectStoredBytes"]
        return sum(p.stat().st_size for p in (self.directory(record) / "data").rglob("*") if p.is_file())


class StorageLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = FakeStore()
        self.runtime = FixtureRuntime(self.temp.name, self.store)
        self.records = {}
        self.journal = []
        self.worker = Worker(self.runtime, None, self.records, self.save)

    def save(self):
        self.journal.append(copy.deepcopy(self.records))

    def execute(self, kind, generation, payload=None, operation_id=None):
        op = {"id": operation_id or str(uuid4()), "workspaceId": WORKSPACE, "instanceKey": KEY,
              "generation": generation, "claimToken": TOKEN, "kind": kind, "payload": payload or {}}
        with patch("runtime.run", return_value="200"):
            return self.worker.execute(op)

    def record(self):
        return self.records[KEY]

    def write_file(self, relative="workspaces/example/canvas.json", data=b'{"nodes":[]}'):
        path = self.runtime.directory(self.record()) / "data" / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def test_stop_publishes_then_evicts_and_reopens_identical_files(self):
        self.assertEqual(self.execute("start", 1, start_payload(allowInitialize=True))["outcome"], "succeeded")
        file = self.write_file()
        expected = file.read_bytes()
        def check_eviction(record):
            durable = self.journal[-1][KEY]
            self.assertEqual(durable["storageAuthority"], "committed")
            self.assertEqual(record["objectSnapshot"], durable["objectSnapshot"])
            self.assertTrue(self.runtime.volume(record).exists())
        self.runtime.assert_eviction = check_eviction
        stopped = self.execute("stop", 2)
        self.assertEqual(stopped["outcome"], "succeeded")
        self.assertFalse(stopped["cachePresent"])
        self.assertEqual(stopped["objectStoredBytes"], str(len(expected)))
        self.assertFalse(file.exists())
        self.assertFalse(self.runtime.volume(self.record()).exists())
        self.runtime.assert_eviction = None
        reopened = self.execute("start", 3, start_payload(objectSnapshot=stopped["objectSnapshot"]))
        self.assertEqual(reopened["outcome"], "succeeded")
        self.assertTrue(reopened["cachePresent"])
        self.assertEqual(file.read_bytes(), expected)
        self.assertEqual(self.store.restores, 1)

    def test_storage_outage_and_verification_failure_keep_local_volume(self):
        self.execute("start", 1, start_payload(allowInitialize=True))
        file = self.write_file()
        self.store.fail_verification = True
        result = self.execute("stop", 2)
        self.assertEqual(result["errorCode"], "object_snapshot_failed")
        self.assertTrue(result["cachePresent"])
        self.assertEqual(self.record()["storageAuthority"], "local")
        self.assertTrue(self.runtime.volume(self.record()).exists())
        self.assertTrue(file.exists())
        self.store.fail_verification = False
        self.assertEqual(self.execute("start", 3, start_payload())["outcome"], "succeeded")
        self.assertTrue(file.exists())
        self.assertEqual(self.store.restores, 0)

    def test_dynamic_capacity_deferral_preserves_hydrated_data_for_retry(self):
        self.execute("start", 1, start_payload(allowInitialize=True))
        file = self.write_file(data=b"authoritative saved project")
        snapshot = self.execute("stop", 2)["objectSnapshot"]
        payload = start_payload(objectSnapshot=snapshot)
        self.runtime.config["maxRunning"] = 0
        self.runtime.config["computeCgroup"] = "toonflow.slice"
        enough = (4000, 4 * GIB, 16 * GIB, 5)
        busy = (0, 0, 16 * GIB, 5)
        with patch.object(self.runtime, "capacity", side_effect=[enough, busy]):
            result = self.execute("start", 3, payload)
        self.assertEqual(result["errorCode"], "compute_capacity")
        self.assertTrue(result["cachePresent"])
        self.assertEqual(self.record()["storageAuthority"], "local")
        self.assertTrue(self.runtime.volume(self.record()).exists())
        self.assertEqual(file.read_bytes(), b"authoritative saved project")
        self.assertEqual(self.runtime.started, 1)
        self.assertEqual(self.store.restores, 1)
        self.records = copy.deepcopy(self.journal[-1])
        self.worker = Worker(self.runtime, None, self.records, self.save)
        with patch.object(self.runtime, "capacity", return_value=enough), \
                patch.object(self.runtime, "pair", return_value=[{"HostConfig": {"CgroupParent": "toonflow.slice"}}] * 2), \
                patch("runtime.in_compute_slice", return_value=True):
            reopened = self.execute("start", 4, payload)
        self.assertEqual(reopened["outcome"], "succeeded")
        self.assertEqual(file.read_bytes(), b"authoritative saved project")
        self.assertEqual(self.store.restores, 1)

    def test_active_edits_use_local_authority_until_a_safe_stop(self):
        self.assertEqual(self.execute("start", 1, start_payload(allowInitialize=True))["outcome"], "succeeded")
        file = self.write_file(data=b"first save")
        stopped = self.execute("stop", 2)
        prior_snapshot = stopped["objectSnapshot"]
        self.assertEqual(self.execute("start", 3, start_payload(objectSnapshot=prior_snapshot))["outcome"], "succeeded")
        self.write_file(data=b"latest save")
        # A host reboot stops containers and clears mounts, while the durable
        # filesystem image and journal remain. The old cloud pin must not
        # replace the newer local file or cause any extra snapshot submission.
        self.runtime.active = False
        self.runtime.mount_active = False
        self.records = copy.deepcopy(self.journal[-1])
        self.worker = Worker(self.runtime, None, self.records, self.save)
        self.store.unavailable = True
        self.assertEqual(self.execute("start", 4, start_payload(objectSnapshot=prior_snapshot))["outcome"], "succeeded")
        self.assertEqual(file.read_bytes(), b"latest save")
        self.assertEqual(self.store.restores, 1)
        self.assertEqual(self.store.uploads, 1)
        self.assertEqual(self.record()["storageAuthority"], "local")
        self.store.unavailable = False
        last = self.execute("stop", 5)
        self.assertEqual(last["outcome"], "succeeded")
        self.assertNotEqual(last["objectSnapshot"], prior_snapshot)
        self.assertEqual(self.store.uploads, 2)
        self.assertEqual(self.execute("start", 6, start_payload(objectSnapshot=last["objectSnapshot"]))["outcome"], "succeeded")
        self.assertEqual(file.read_bytes(), b"latest save")

    def test_partial_restore_retry_uses_pinned_snapshot_and_never_starts_early(self):
        self.execute("start", 1, start_payload(allowInitialize=True))
        file = self.write_file()
        stopped = self.execute("stop", 2)
        payload = start_payload(objectSnapshot=stopped["objectSnapshot"])
        self.store.fail_restore = True
        self.assertEqual(self.execute("start", 3, payload)["errorCode"], "object_restore_failed")
        self.assertEqual(self.runtime.started, 1)
        self.assertEqual(self.journal[-1][KEY]["storageAuthority"], "restoring")
        # Simulate worker restart from its durable journal after a partial copy.
        self.records = copy.deepcopy(self.journal[-1])
        self.worker = Worker(self.runtime, None, self.records, self.save)
        self.store.fail_restore = False
        self.assertEqual(self.execute("start", 4, payload)["outcome"], "succeeded")
        self.assertTrue(file.exists())
        self.assertEqual(self.runtime.started, 2)

    def test_crash_after_committed_journal_before_eviction_replays_same_snapshot(self):
        self.execute("start", 1, start_payload(allowInitialize=True))
        self.write_file()
        operation_id = str(uuid4())
        with patch.object(self.runtime, "remove_cached_volume", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.execute("stop", 2, operation_id=operation_id)
        self.assertEqual(self.journal[-1][KEY]["storageAuthority"], "committed")
        self.assertTrue(self.runtime.volume(self.record()).exists())
        self.records = copy.deepcopy(self.journal[-1])
        self.worker = Worker(self.runtime, None, self.records, self.save)
        result = self.execute("stop", 2, operation_id=operation_id)
        self.assertEqual(result["outcome"], "succeeded")
        self.assertFalse(result["cachePresent"])
        self.assertEqual(self.store.uploads, 1)

    def test_crash_after_eviction_before_completion_recovers_from_journal(self):
        self.execute("start", 1, start_payload(allowInitialize=True))
        self.write_file()
        operation_id = str(uuid4())
        original = self.runtime.remove_cached_volume
        def evict_then_interrupt(record):
            original(record)
            raise KeyboardInterrupt
        with patch.object(self.runtime, "remove_cached_volume", side_effect=evict_then_interrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.execute("stop", 2, operation_id=operation_id)
        self.assertFalse(self.runtime.volume(self.record()).exists())
        self.records = copy.deepcopy(self.journal[-1])
        self.worker = Worker(self.runtime, None, self.records, self.save)
        result = self.execute("stop", 2, operation_id=operation_id)
        self.assertEqual(result["outcome"], "succeeded")
        self.assertFalse(result["cachePresent"])
        self.assertEqual(self.store.uploads, 1)

    def test_object_enabled_node_preserves_locally_managed_workspaces(self):
        payload = start_payload()
        payload.pop("storageMode")
        self.assertEqual(self.execute("start", 1, payload)["outcome"], "succeeded")
        file = self.write_file()
        self.assertEqual(self.execute("stop", 2)["outcome"], "succeeded")
        self.assertTrue(file.exists())
        self.assertTrue(self.runtime.volume(self.record()).exists())
        self.assertEqual(self.store.uploads, 0)

        # Explicit central conversion consumes the intact local volume.
        self.assertEqual(self.execute("start", 3, start_payload())["outcome"], "succeeded")
        self.assertTrue(file.exists())
        stopped = self.execute("stop", 4)
        self.assertEqual(stopped["outcome"], "succeeded")
        self.assertFalse(stopped["cachePresent"])
        self.assertEqual(self.store.uploads, 1)

    def test_missing_authoritative_local_data_is_never_silently_reinitialized(self):
        self.execute("start", 1, start_payload(allowInitialize=True))
        self.write_file()
        self.runtime.active = False
        self.runtime.mount_active = False
        self.runtime.volume(self.record()).unlink()
        result = self.execute("start", 2, start_payload())
        self.assertEqual(result["errorCode"], "workspace_storage_missing")
        self.assertEqual(self.runtime.started, 1)

    def test_no_blank_initialization_without_central_permission(self):
        result = self.execute("start", 1, start_payload())
        self.assertEqual(result["errorCode"], "workspace_storage_missing")
        self.assertEqual(self.runtime.started, 0)

    def test_storage_pin_is_required_to_restore_evicted_workspace(self):
        self.execute("start", 1, start_payload(allowInitialize=True))
        self.write_file()
        self.execute("stop", 2)
        result = self.execute("start", 3, start_payload(objectSnapshot="f" * 64))
        self.assertEqual(result["errorCode"], "object_snapshot_mismatch")
        self.assertEqual(self.runtime.started, 1)

    def test_journal_commit_failure_does_not_allow_eviction(self):
        self.execute("start", 1, start_payload(allowInitialize=True))
        file = self.write_file()
        original = self.runtime.persist
        def fail_commit():
            if self.record()["storageAuthority"] == "committed":
                raise OSError("journal failure")
            original()
        self.runtime.persist = fail_commit
        result = self.execute("stop", 2)
        self.assertEqual(result["errorCode"], "node_operation_failed")
        self.assertEqual(self.record()["storageAuthority"], "local")
        self.assertTrue(self.runtime.volume(self.record()).exists())
        self.assertTrue(file.exists())


if __name__ == "__main__":
    unittest.main()
