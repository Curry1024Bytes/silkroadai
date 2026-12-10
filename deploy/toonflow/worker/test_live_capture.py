from contextlib import contextmanager
import errno
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import call, patch

import live_capture as capture


OPERATION = "12345678-1234-4321-aaaa-123456789014"


class LiveCaptureTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.scratch = Path(temporary.name).resolve()
        self.staging = self.scratch / OPERATION
        self.volume = self.scratch / "active.ext4"
        self.mount = self.scratch / "active"
        self.loop = "/dev/loop9"
        self.snapshot = self.staging / "snapshot.ext4"
        self.marker = self.staging / "thaw.pending"
        self.boot_id = self.scratch / "boot_id"
        self.boot_id.write_text("12345678-1234-4321-aaaa-123456789012\n", encoding="ascii")
        boot = patch.object(capture, "BOOT_ID", self.boot_id)
        boot.start()
        self.addCleanup(boot.stop)
        directory_check = patch.object(capture, "validate_private_directory")
        directory_check.start()
        self.addCleanup(directory_check.stop)

    @contextmanager
    def open_workspace(self, *_):
        yield 19

    def write_snapshot(self, data=b"saved"):
        self.snapshot.write_bytes(data)
        self.snapshot.chmod(0o400)

    def test_clone_thaws_before_publishing(self):
        self.staging.mkdir()

        def copy_clone(*args, timeout):
            self.assertEqual(args[:3], ("cp", "--reflink=always", "--"))
            self.assertEqual(args[3], str(self.volume))
            self.assertEqual(timeout, 4)
            self.assertTrue(self.marker.exists())
            self.assertFalse(self.snapshot.exists())
            Path(args[4]).write_bytes(b"frozen bytes")

        def ioctl(descriptor, operation, value):
            self.assertEqual(descriptor, 19)
            self.assertTrue(self.marker.exists())
            self.assertFalse(self.snapshot.exists())

        with patch.object(capture, "open_workspace", self.open_workspace), \
                patch.object(capture.fcntl, "ioctl", side_effect=ioctl) as invoke, \
                patch.object(capture, "command", side_effect=copy_clone):
            capture.freeze_and_clone(self.volume, self.mount, self.loop, self.staging)
        self.assertEqual(invoke.call_args_list, [call(19, capture.FIFREEZE, 0), call(19, capture.FITHAW, 0)])
        self.assertEqual(self.snapshot.read_bytes(), b"frozen bytes")
        self.assertEqual(self.snapshot.stat().st_mode & 0o777, 0o400)
        self.assertFalse(self.marker.exists())
        self.assertFalse((self.staging / "snapshot.partial").exists())

    def test_failed_clone_thaws_without_publishing(self):
        self.staging.mkdir()
        with patch.object(capture, "open_workspace", self.open_workspace), \
                patch.object(capture.fcntl, "ioctl") as invoke, \
                patch.object(capture, "command", side_effect=capture.CaptureError("copy failed")):
            with self.assertRaisesRegex(capture.CaptureError, "copy failed"):
                capture.freeze_and_clone(self.volume, self.mount, self.loop, self.staging)
        invoke.assert_called_with(19, capture.FITHAW, 0)
        self.assertFalse(self.marker.exists())
        self.assertFalse(self.snapshot.exists())

    def test_rejected_freeze_is_not_thawed(self):
        self.staging.mkdir()
        with patch.object(capture, "open_workspace", self.open_workspace), \
                patch.object(capture.fcntl, "ioctl", side_effect=OSError(errno.EBUSY, "")) as invoke, \
                patch.object(capture, "command") as run:
            with self.assertRaises(OSError):
                capture.freeze_and_clone(self.volume, self.mount, self.loop, self.staging)
        invoke.assert_called_once_with(19, capture.FIFREEZE, 0)
        run.assert_not_called()
        self.assertFalse(self.marker.exists())

    def test_recovery_consumes_marker_once_after_already_thawed_volume(self):
        self.staging.mkdir()
        self.marker.touch()
        with patch.object(capture, "open_workspace", self.open_workspace), \
                patch.object(capture.fcntl, "ioctl", side_effect=OSError(errno.EINVAL, "")) as invoke:
            capture.recover_freeze(self.volume, self.mount, self.loop, self.staging)
            capture.recover_freeze(self.volume, self.mount, self.loop, self.staging)
        invoke.assert_called_once_with(19, capture.FITHAW, 0)
        self.assertFalse(self.marker.exists())

    def test_recovery_failure_retains_marker_and_blocks_cleanup(self):
        self.staging.mkdir()
        self.marker.touch()
        with patch.object(capture, "open_workspace", self.open_workspace), \
                patch.object(capture.fcntl, "ioctl", side_effect=OSError(errno.EIO, "")):
            with self.assertRaises(OSError):
                capture.recover_freeze(self.volume, self.mount, self.loop, self.staging)
        with self.assertRaisesRegex(capture.CaptureError, "live_capture_thaw_unconfirmed"):
            capture.remove_capture(self.scratch, OPERATION)
        self.assertTrue(self.marker.exists())

    def test_prior_boot_marker_cannot_trigger_thaw(self):
        self.staging.mkdir()
        self.marker.write_text("12345678-1234-4321-aaaa-123456789013\n", encoding="ascii")
        with patch.object(capture, "open_workspace") as opened:
            capture.recover_freeze(self.volume, self.mount, self.loop, self.staging)
        opened.assert_not_called()
        self.assertFalse(self.marker.exists())

    def test_retry_mounts_same_copy_even_if_original_volume_is_absent(self):
        @contextmanager
        def reader(snapshot, target):
            self.assertEqual(snapshot.read_bytes(), b"saved")
            self.assertTrue(target.is_dir())
            yield target / "data"

        with patch.object(capture, "preflight") as preflight, \
                patch.object(capture, "run_capture_service", side_effect=lambda *_: self.write_snapshot()) as service, \
                patch.object(capture, "validate_snapshot"), \
                patch.object(capture, "command") as run, \
                patch.object(capture, "read_clone", reader):
            for _ in range(2):
                with capture.capture_workspace(self.volume, self.mount, self.loop, self.scratch, 1024, OPERATION) as data:
                    self.assertEqual(data.name, "data")
                self.assertTrue(capture.capture_exists(self.scratch, OPERATION))
                self.assertFalse(data.parent.exists())
            preflight.assert_called_once()
            service.assert_called_once()
            self.assertEqual(run.call_args_list, [call("e2fsck", "-f", "-n", str(self.snapshot), timeout=120)] * 2)
        capture.remove_capture(self.scratch, OPERATION)
        self.assertFalse(self.staging.exists())

    def test_mount_verification_or_capacity_failure_rejects_before_freezing(self):
        filesystem = SimpleNamespace(f_bavail=1, f_frsize=4096)
        with patch.object(capture, "validate_source", return_value=SimpleNamespace(st_size=4096)), \
                patch.object(capture.os, "statvfs", return_value=filesystem):
            with patch.object(capture, "command", side_effect=["10 btrfs", "11 btrfs"]):
                with self.assertRaisesRegex(capture.CaptureError, "live_capture_reflink_unavailable"):
                    capture.preflight(self.volume, self.mount, self.loop, self.scratch, 1)
            with patch.object(capture, "command", side_effect=["10 btrfs", "10 btrfs"]):
                with self.assertRaisesRegex(capture.CaptureError, "live_capture_disk_capacity"):
                    capture.preflight(self.volume, self.mount, self.loop, self.scratch, 1)

    def test_refuses_invalid_operation_path(self):
        with self.assertRaisesRegex(capture.CaptureError, "live_capture_invalid_operation"):
            capture.capture_exists(self.scratch, "../bad")

    def test_service_is_independent_and_uses_stop_post_recovery(self):
        self.staging.mkdir()
        with patch.object(capture.subprocess, "run") as start:
            capture.run_capture_service(self.volume, self.mount, self.loop, self.staging)
        args = start.call_args.args[0]
        self.assertIn("--wait", args)
        self.assertIn("--property=RuntimeMaxSec=12s", args)
        self.assertIn(f"--unit=toonflow-capture-{OPERATION}", args)
        recovery = next(value for value in args if value.startswith("--property=ExecStopPost="))
        self.assertTrue(recovery.endswith(f"recover {self.volume} {self.mount} {self.loop} {self.staging}"))


if __name__ == "__main__":
    unittest.main()
