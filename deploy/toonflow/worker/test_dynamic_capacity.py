import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import runtime
from runtime import Runtime, WorkerError, GIB, MIB


def running_row(key, relay=False, group="toonflow.slice"):
    return {
        "Name": "/toonflow-" + key + ("-relay" if relay else ""),
        "State": {"Running": True, "Pid": 123},
        "HostConfig": {"CgroupParent": group,
                       "NanoCpus": 250000000 if relay else 1500000000,
                       "Memory": 128 * MIB if relay else 2 * GIB},
    }


class DynamicCapacityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.slice = self.root / "toonflow.slice"
        self.slice.mkdir()
        (self.slice / "cpu.max").write_text("625000 100000")
        (self.slice / "memory.max").write_text(str(16 * GIB - 2 * GIB - 128 * MIB))
        (self.slice / "memory.current").write_text(str(2 * GIB))
        self.runtime = Runtime.__new__(Runtime)
        self.runtime.root = self.root
        self.runtime.config = {"maxRunning": 0, "computeCgroup": "toonflow.slice",
                               "maxCpuMillis": 8000, "maxMemoryBytes": str(16 * GIB),
                               "hostCpuReserveMillis": 2000, "hostMemoryReserveBytes": str(4 * GIB)}

    def capacity(self, rows, group_cpu_delta=100000, memory_available=28 * GIB,
                 host_counters=((1000, 800), (1300, 1070))):
        with patch("runtime.CGROUP_ROOT", self.root), \
                patch("runtime.workspace_compute_rows", return_value=rows), \
                patch("runtime.in_compute_slice", side_effect=lambda row, _: row["HostConfig"]["CgroupParent"] == "toonflow.slice"), \
                patch("runtime.os.cpu_count", return_value=12), \
                patch("runtime.memory_total", return_value=31 * GIB), \
                patch("runtime.memory_available", return_value=memory_available), \
                patch("runtime.host_cpu_counters", side_effect=host_counters), \
                patch("runtime.slice_cpu_usage", side_effect=(1000000, 1000000 + group_cpu_delta)), \
                patch("runtime.time.monotonic_ns", side_effect=(1000000000, 1250000000)), \
                patch("runtime.time.sleep"), \
                patch.object(self.runtime, "disk_headroom", return_value=12 * GIB):
            return self.runtime.capacity()

    def test_five_workspaces_share_actual_group_headroom(self):
        rows = [running_row("w" + str(i) * 32, relay) for i in range(5) for relay in (False, True)]
        capacity = self.capacity(rows)
        self.assertEqual(capacity, (5850, 16 * GIB - 4 * GIB - 128 * MIB, 12 * GIB, 5))
        with patch.object(self.runtime, "capacity", return_value=capacity):
            self.runtime.require_compute_capacity(1500, 2 * GIB)

    def test_legacy_outside_group_has_full_reserved_maximum(self):
        rows = [running_row("w" + "a" * 32, relay, group="") for relay in (False, True)]
        self.assertEqual(self.capacity(rows)[0], 5850)
        (self.slice / "cpu.max").write_text("800000 100000")
        self.assertEqual(self.capacity(rows)[:2], (0, 0))

    def test_measured_host_and_group_pressure_are_independent_admission_gates(self):
        rows = []
        self.assertEqual(self.capacity(rows, group_cpu_delta=1600000)[0], 0)
        self.assertEqual(self.capacity(rows, host_counters=((1000, 400), (1300, 420)))[0], 0)
        self.assertEqual(self.capacity(rows, memory_available=3 * GIB)[1], 0)
        (self.slice / "memory.current").write_text(str(15 * GIB))
        self.assertEqual(self.capacity(rows)[1], 0)

    def test_unlimited_or_missing_measurements_fail_admission_closed(self):
        (self.slice / "cpu.max").write_text("max 100000")
        self.assertEqual(self.capacity([])[:2], (0, 0))
        (self.slice / "cpu.max").unlink()
        self.assertEqual(self.capacity([])[:2], (0, 0))
        with patch.object(self.runtime, "capacity", return_value=(0, 0, 12 * GIB, 3)):
            with self.assertRaisesRegex(WorkerError, "compute_capacity"):
                self.runtime.require_compute_capacity(1500, 2 * GIB)

    def test_static_mode_retains_existing_count_and_reservation_behavior(self):
        self.runtime.config["maxRunning"] = 3
        self.runtime.records = {"a": {"cpuMillis": 1500, "memoryBytes": 2 * GIB},
                                "b": {"cpuMillis": 1500, "memoryBytes": 2 * GIB}}
        with patch.object(self.runtime, "running", return_value=True), \
                patch("runtime.memory_available", return_value=28 * GIB), \
                patch("runtime.os.cpu_count", return_value=12), \
                patch.object(self.runtime, "disk_headroom", return_value=12 * GIB):
            self.assertEqual(self.runtime.capacity(), (4500, 12 * GIB - 256 * MIB, 12 * GIB, 2))

    def test_inventory_only_inspects_managed_running_container_ids(self):
        key = "w" + "b" * 32
        identity = "a" * 64
        row = {"Id": identity, "Name": "/toonflow-" + key, "State": {"Running": True}}
        listing = f"{identity}\ttoonflow-{key}\n{'c' * 64}\tpostgres"
        with patch("runtime.run", side_effect=(listing, json.dumps([row]))) as run:
            self.assertEqual(runtime.workspace_compute_rows(), [row])
            self.assertEqual(run.call_args.args[-2:], ("inspect", identity))
        with patch("runtime.run", side_effect=(listing, json.dumps([{**row, "Name": "/postgres"}]))):
            with self.assertRaises(WorkerError):
                runtime.workspace_compute_rows()


if __name__ == "__main__":
    unittest.main()
