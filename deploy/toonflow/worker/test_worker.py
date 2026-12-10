import copy
import json
import os
from pathlib import Path
import tempfile
import time
import tarfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

from gateway import render, instance_key, private_listener
from runtime import Runtime, WorkerError, CheckpointRetry, CheckpointRecoveryPending, persisted_tasks, byte_count, filesystem_bytes, GIB, MIB
from adopt_pilot import archive_members
from worker import Worker

WORKSPACE = '12345678-1234-4321-aaaa-123456789012'
NODE = '12345678-1234-4321-aaaa-123456789013'
OP = '12345678-1234-4321-aaaa-123456789014'
KEY = 'w' + WORKSPACE.replace('-', '')
TOKEN = 'A' * 43


def configuration():
    return {
        'nodeId': NODE,
        'dataRoot': '/data/toonflow',
        'portalOrigin': 'https://10.1.2.3:9443',
        'portalCA': str(Path('/etc/toonflow/portal-ca.pem').resolve()),
        'portalClientCertificate': str(Path('/etc/toonflow/node-cert.pem').resolve()),
        'portalClientPrivateKey': str(Path('/etc/toonflow/node-key.pem').resolve()),
        'gatewayAddress': '10.1.2.4',
        'gatewayPort': 9443,
        'gatewayCertificate': str(Path('/etc/toonflow/gateway-cert.pem').resolve()),
        'gatewayPrivateKey': str(Path('/etc/toonflow/gateway-key.pem').resolve()),
        'gatewayClientCA': str(Path('/etc/toonflow/gateway-ca.pem').resolve()),
        'gatewayClientFingerprint': '1' * 40,
    }


def operation():
    return {'id': OP, 'workspaceId': WORKSPACE, 'instanceKey': KEY, 'generation': 1,
            'claimToken': TOKEN, 'kind': 'start', 'payload': {
                'quotaBytes': str(GIB), 'cpuMillis': 1000, 'memoryBytes': str(GIB),
                'diskReserveBytes': str(GIB)}}


class FakeRuntime:
    def __init__(self):
        self.starts = 0
        self.stops = 0

    def start(self, record, payload):
        self.starts += 1
        record['state'] = 'ready'
        return {}

    def stop(self, record, payload):
        self.stops += 1
        raise WorkerError('workspace_busy')

    def used(self, record):
        return 42

    def storage_mode(self):
        return "local"


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.records = {}
        self.runtime = FakeRuntime()
        self.journal = []
        self.worker = Worker(self.runtime, None, self.records, lambda: self.journal.append(copy.deepcopy(self.records)))

    def test_persistent_replay(self):
        first = self.worker.execute(operation())
        self.assertEqual(first['outcome'], 'succeeded')
        self.assertIsNone(self.journal[0][KEY]['result'])
        replay = operation()
        replay['claimToken'] = 'B' * 43
        result = self.worker.execute(replay)
        self.assertEqual(result['claimToken'], 'B' * 43)
        self.assertEqual(result['outcome'], 'succeeded')
        self.assertEqual(self.runtime.starts, 1)
        self.assertEqual(self.records[KEY]['storageUsedBytes'], 42)

    def test_replay_changed_payload(self):
        self.worker.execute(operation())
        replay = operation()
        replay['payload']['cpuMillis'] = 500
        self.assertEqual(self.worker.execute(replay)['errorCode'], 'stale_operation')
        self.assertEqual(self.runtime.starts, 1)

    def test_busy_stop_does_not_discard_ready_workspace(self):
        self.worker.execute(operation())
        op = operation()
        op.update(kind='stop', generation=2, id='12345678-1234-4321-aaaa-123456789015', payload={})
        self.assertEqual(self.worker.execute(op)['errorCode'], 'workspace_busy')
        self.assertEqual(self.records[KEY]['state'], 'ready')
        self.assertEqual(self.worker.execute(op)['errorCode'], 'workspace_busy')
        self.assertEqual(self.runtime.stops, 1)
        self.assertEqual(self.worker.execute(operation())['errorCode'], 'stale_operation')

    def checkpoint_operation(self):
        self.worker.execute(operation())
        op = operation()
        op.update(kind='checkpoint', generation=2, id='8bb94b4e-f943-46dc-9f39-a8fb61d65ecc', payload={})
        return op

    def test_checkpoint_retry_count_is_durable_and_receipt_is_replayed(self):
        op = self.checkpoint_operation()
        details = {"checkpointId": op["id"], "checkpointSha256": "A" * 64}
        with patch.object(self.runtime, "checkpoint", create=True,
                          side_effect=[CheckpointRetry("checkpoint_storage_failed"), details]) as method, \
                patch("worker.time.sleep"):
            result = self.worker.execute(op)
            self.assertEqual(result["outcome"], "succeeded")
            self.assertEqual(result["checkpointId"], op["id"])
            self.assertEqual(self.worker.execute({**op, "claimToken": "B" * 43})["checkpointSha256"],
                             details["checkpointSha256"])
            self.assertEqual(method.call_count, 2)
        self.assertEqual(self.records[KEY]["state"], "ready")
        self.assertTrue(any(row[KEY].get("checkpointFailures") == 1 and row[KEY]["result"] is None
                            for row in self.journal))

    def test_checkpoint_ends_after_three_storage_failures_without_disabling_workspace(self):
        op = self.checkpoint_operation()
        with patch.object(self.runtime, "checkpoint", create=True,
                          side_effect=CheckpointRetry("checkpoint_storage_failed")) as method, \
                patch("worker.time.sleep"):
            result = self.worker.execute(op)
            self.assertEqual(result["outcome"], "failed")
            self.assertEqual(result["errorCode"], "checkpoint_storage_failed")
            self.assertEqual(self.worker.execute(op), result)
            self.assertEqual(method.call_count, 3)
        self.assertEqual(self.records[KEY]["checkpointFailures"], 3)
        self.assertEqual(self.records[KEY]["state"], "ready")

    def test_unknown_thaw_keeps_operation_pending_until_same_generation_retries(self):
        op = self.checkpoint_operation()
        details = {"checkpointId": op["id"], "checkpointSha256": "A" * 64}
        with patch.object(self.runtime, "checkpoint", create=True,
                          side_effect=[CheckpointRecoveryPending("live_capture_thaw_unconfirmed"), details]):
            with self.assertRaises(CheckpointRecoveryPending):
                self.worker.execute(op)
            self.assertIsNone(self.journal[-1][KEY]["result"])
            self.assertEqual(self.records[KEY]["state"], "ready")
            self.assertEqual(self.worker.execute(op)["outcome"], "succeeded")

    def test_checkpoint_retry_respects_persisted_limit_after_restart(self):
        op = self.checkpoint_operation()
        self.records[KEY].update(generation=op["generation"], operationId=op["id"],
                                 kind="checkpoint", payload={}, result=None, checkpointFailures=3)
        with patch.object(self.runtime, "checkpoint", create=True) as method:
            self.assertEqual(self.worker.execute(op)["errorCode"], "checkpoint_storage_failed")
            method.assert_not_called()

    def test_unknown_paths_and_actions_rejected(self):
        op = operation()
        op['payload']['image'] = 'external'
        with self.assertRaises(WorkerError):
            self.worker.execute(op)
        self.assertEqual(self.runtime.starts, 0)
        for key in ('../../other', 'w' + 'a' * 32):
            op = operation()
            op['instanceKey'] = key
            with self.assertRaises((ValueError, WorkerError)):
                self.worker.execute(op)
        op = operation()
        op['kind'] = 'compose'
        with self.assertRaises(WorkerError):
            self.worker.execute(op)
        self.assertEqual(self.runtime.starts, 0)

    def test_long_operations_keep_heartbeats_alive(self):
        recorded = []
        start = operation()
        class FakeControl:
            def post(self, endpoint, body):
                recorded.append((endpoint, body))
                if endpoint == 'poll':
                    return {'operation': None if body.get('busy') else start}
                return {'accepted': True}

        self.worker.control = FakeControl()
        self.worker.poll_seconds = 0.01
        self.runtime.revision = 'a' * 40
        budget = {"accountedBytes": "100", "observedBytes": "80", "pendingBytes": "20",
                  "inventoryBytes": "70", "budgetBytes": "120", "warning": True,
                  "inventoryAt": "2026-12-09T00:00:00Z"}
        self.runtime.storage_mode = lambda: 'object'
        self.runtime.storage = SimpleNamespace(budget_status=lambda: budget)
        self.worker.report = lambda: {'workspaces': []}
        self.records['w' + 'e' * 32] = {'instanceKey': 'w' + 'e' * 32}
        self.runtime.report = lambda record: record
        original_start = self.runtime.start

        def slow_start(record, payload):
            time.sleep(0.05)
            return original_start(record, payload)

        self.runtime.start = slow_start
        self.worker.step()
        heartbeats = [body for endpoint, body in recorded if endpoint == 'poll' and body.get('busy')]
        self.assertTrue(heartbeats)
        self.assertEqual(heartbeats[0]['workspaces'], [{'instanceKey': 'w' + 'e' * 32}])
        self.assertEqual(heartbeats[0]['objectBudget'], budget)
        self.assertEqual(recorded[-1][0], 'complete')
        self.assertEqual(self.runtime.starts, 1)

    def test_budget_is_reported_only_for_object_storage_nodes(self):
        self.runtime.root = '/tmp'
        self.runtime.revision = 'a' * 40
        self.runtime.capacity = lambda: (1000, GIB, GIB, 0)
        self.runtime.sync_gateway = lambda keys: None
        self.assertNotIn('objectBudget', self.worker.report())
        budget = {"accountedBytes": "100", "observedBytes": "80", "pendingBytes": "20",
                  "inventoryBytes": "70", "budgetBytes": "120", "warning": True,
                  "inventoryAt": "2026-12-09T00:00:00Z"}
        self.runtime.storage_mode = lambda: 'object'
        self.runtime.storage = SimpleNamespace(budget_status=lambda: budget)
        self.assertEqual(self.worker.report()['objectBudget'], budget)

    def test_report_identifies_dynamic_capacity_only_when_enabled(self):
        self.runtime.root = '/tmp'
        self.runtime.revision = 'a' * 40
        self.runtime.config = {'maxRunning': 3}
        self.runtime.capacity = lambda: (1000, GIB, GIB, 1)
        self.runtime.sync_gateway = lambda keys: None
        self.assertNotIn('capacityMode', self.worker.report())
        self.runtime.config['maxRunning'] = 0
        self.assertEqual(self.worker.report()['capacityMode'], 'dynamic')


class GatewayTests(unittest.TestCase):
    def test_only_registered_workspace_and_authenticated_origins(self):
        output = render(configuration(), TOKEN, [KEY])
        self.assertIn('ssl_verify_client on;', output)
        self.assertIn('proxy_ssl_verify on;', output)
        self.assertIn(f"proxy_ssl_certificate {configuration()['portalClientCertificate']};", output)
        self.assertIn(f"proxy_ssl_certificate_key {configuration()['portalClientPrivateKey']};", output)
        self.assertIn(f'{KEY} unix:/data/toonflow/workspaces/{KEY}/gateway/studio.sock:;', output)
        self.assertIn(f'/api/internal/toonflow/node/{NODE}/models/{KEY}/', output)
        self.assertNotIn(f'/workspaces/{"w" + "0" * 32}/', output)
        self.assertIn(f'Authorization "Bearer {TOKEN}"', output)
        self.assertIn('proxy_set_header Cookie "";', output)
        with self.assertRaises(ValueError):
            render(configuration(), TOKEN, ['../../bad'])
        with self.assertRaises(ValueError):
            private_listener('0.0.0.0', 443)
        with self.assertRaises(ValueError):
            render({**configuration(), 'portalOrigin': 'http://10.1.2.3:9443'}, TOKEN, [])


class CapacityAndActivityTests(unittest.TestCase):
    def test_filesystem_bytes_uses_actual_ext4_block_size(self):
        with patch("runtime.run", return_value="Block count:              131072\nBlock size:               1024"):
            self.assertEqual(filesystem_bytes(Path("/fixture.ext4")), 128 * MIB)

    def test_legacy_start_requires_adopted_volume(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime = Runtime.__new__(Runtime)
            runtime.root = Path(directory)
            runtime.config = {"maxQuotaBytes": str(GIB), "maxMemoryBytes": str(GIB), "maxCpuMillis": 1000}
            op = operation()
            op["instanceKey"] = "u" + "1" * 32
            with self.assertRaisesRegex(WorkerError, "legacy_storage_missing"):
                runtime.start(op, op["payload"])

    def test_pilot_archive_only_accepts_regular_data_tree(self):
        root = tarfile.TarInfo("data")
        root.type = tarfile.DIRTYPE
        root.uid = root.gid = 1000
        child = tarfile.TarInfo("data/project.json")
        child.uid = child.gid = 1000
        child.size = 5
        self.assertEqual(len(archive_members([root, child], MIB)), 2)
        child.type = tarfile.SYMTYPE
        with self.assertRaises(WorkerError):
            archive_members([root, child], MIB)

    def test_quota_arithmetic(self):
        self.assertEqual(byte_count(str(GIB), 128 * MIB), GIB)
        for invalid in ('001', '-1', '1.0', 100, '1e9', '9' * 17):
            with self.assertRaises(WorkerError):
                byte_count(invalid)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'volumes').mkdir()
            image = root / 'volumes' / (KEY + '.ext4')
            with image.open('wb') as file:
                file.truncate(GIB)
            runtime = Runtime.__new__(Runtime)
            runtime.root = root
            runtime.config = {'diskReserveBytes': str(GIB)}
            runtime.image_file = lambda path: path.stat()
            info = os.statvfs(root)
            expected = info.f_bavail * info.f_frsize - (GIB - image.stat().st_blocks * 512)
            with patch("runtime.os.statvfs", return_value=info):
                self.assertEqual(runtime.disk_headroom(), max(0, expected))
            with patch.object(runtime, 'disk_headroom', return_value=2 * GIB):
                runtime.reserve_disk(GIB, 0)
                with self.assertRaises(WorkerError):
                    runtime.reserve_disk(GIB + 1, 0)

    def test_persisted_running_tasks_and_unsafe_links(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.assertEqual(persisted_tasks(root), 0)
            files = root / 'mediaTasks' / ('workspace' + 'a' * 64)
            files.mkdir(parents=True)
            task = files / ('task' + 'b' * 32 + '.json')
            task.write_text(json.dumps({'state': 'running'}))
            self.assertEqual(persisted_tasks(root), 1)
            task.write_text(json.dumps({'state': 'succeeded'}))
            self.assertEqual(persisted_tasks(root), 0)
            automation = root / 'agentAutomations.json'
            automation.write_text(json.dumps([{'task': {'enabled': True}}]))
            self.assertEqual(persisted_tasks(root), 1)
            automation.unlink()
            task.unlink()
            task.symlink_to('/tmp/missing-path')
            self.assertGreaterEqual(persisted_tasks(root), 1)


if __name__ == '__main__':
    unittest.main()
