"""Capture a mounted ext4 workspace as a private, read-only Btrfs reflink."""

from contextlib import contextmanager
import errno
import fcntl
import os
from pathlib import Path
import re
import select
import shutil
import stat
import subprocess
import sys
import tempfile

from gateway import uuid


SCRIPT = Path(__file__).resolve()
FIFREEZE = 0xC0045877
FITHAW = 0xC0045878
SAFE_PATH = re.compile(r"/[a-zA-Z0-9_./-]+\Z")
LOOP = re.compile(r"/dev/loop[0-9]+\Z")
BOOT_ID = Path("/proc/sys/kernel/random/boot_id")


class CaptureError(Exception):
    pass


class CaptureStateUnknown(CaptureError):
    """The transient service may still need its private recovery directory."""


def require(condition, code):
    if not condition:
        raise CaptureError(code)


def command(*args, timeout=15):
    try:
        result = subprocess.run(args, capture_output=True, text=True, check=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError):
        raise CaptureError("live_capture_host_operation_failed") from None
    return result.stdout.strip()


def trusted_path(path):
    require(SAFE_PATH.fullmatch(str(path)) and path.resolve(strict=True) == path,
            "live_capture_unsafe_path")


def validate_source(volume, mountpoint, loop_device):
    trusted_path(volume)
    trusted_path(mountpoint)
    require(isinstance(loop_device, str) and LOOP.fullmatch(loop_device), "live_capture_invalid_loop")
    image = volume.lstat()
    require(stat.S_ISREG(image.st_mode) and image.st_uid == 0 and not image.st_mode & 0o077,
            "live_capture_unsafe_volume")
    mount = command("findmnt", "-nro", "SOURCE,FSTYPE", "--mountpoint", str(mountpoint))
    backing = command("losetup", "--noheadings", "--output", "BACK-FILE", loop_device)
    require(mount.split() == [loop_device, "ext4"] and backing == str(volume),
            "live_capture_mount_mismatch")
    return image


def validate_private_directory(path):
    trusted_path(path)
    directory = path.lstat()
    require(stat.S_ISDIR(directory.st_mode) and directory.st_uid == 0 and not directory.st_mode & 0o077,
            "live_capture_invalid_scratch")


def preflight(volume, mountpoint, loop_device, scratch, reserve):
    image = validate_source(volume, mountpoint, loop_device)
    validate_private_directory(scratch)
    require(scratch != mountpoint and mountpoint not in scratch.parents,
            "live_capture_invalid_scratch")
    pool = command("findmnt", "-nro", "ID,FSTYPE", "--target", str(volume)).split()
    destination = command("findmnt", "-nro", "ID,FSTYPE", "--target", str(scratch)).split()
    require(len(pool) == 2 and pool[1] == "btrfs" and pool == destination, "live_capture_reflink_unavailable")
    capacity = os.statvfs(scratch)
    require(type(reserve) is int and reserve > 0
            and capacity.f_bavail * capacity.f_frsize >= image.st_size + reserve,
            "live_capture_disk_capacity")


@contextmanager
def open_workspace(volume, mountpoint, loop_device):
    validate_source(volume, mountpoint, loop_device)
    device = Path(loop_device).stat()
    volume_handle = os.open(volume, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(volume_handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        descriptor = os.open(mountpoint, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            require(stat.S_ISBLK(device.st_mode) and os.fstat(descriptor).st_dev == device.st_rdev,
                    "live_capture_mount_mismatch")
            yield descriptor
        finally:
            os.close(descriptor)
    finally:
        os.close(volume_handle)


@contextmanager
def locked_staging(staging, mode=fcntl.LOCK_EX):
    validate_private_directory(staging)
    descriptor = os.open(staging, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(descriptor, mode | fcntl.LOCK_NB)
        except BlockingIOError:
            raise CaptureStateUnknown("live_capture_service_status_unknown") from None
        yield descriptor
    finally:
        os.close(descriptor)


def freeze_and_clone(volume, mountpoint, loop_device, staging):
    """Run under an independent transient unit, with recovery in ExecStopPost."""
    marker = staging / "thaw.pending"
    snapshot = staging / "snapshot.ext4"
    partial = staging / "snapshot.partial"
    with locked_staging(staging) as directory:
        clear_prior_boot_marker(marker)
        require(not marker.exists() and not snapshot.exists(), "live_capture_stage_busy")
        partial.unlink(missing_ok=True)
        with open_workspace(volume, mountpoint, loop_device) as descriptor:
            with marker.open("x", encoding="ascii") as file:
                file.write(BOOT_ID.read_text(encoding="ascii"))
            try:
                fcntl.ioctl(descriptor, FIFREEZE, 0)
            except OSError:
                # A rejected freeze, such as EBUSY, never gives us ownership of it.
                marker.unlink()
                raise
            try:
                command("cp", "--reflink=always", "--", str(volume), str(partial), timeout=4)
            finally:
                fcntl.ioctl(descriptor, FITHAW, 0)
                marker.unlink()
        partial.chmod(0o400)
        with partial.open("rb") as handle:
            os.fsync(handle.fileno())
        os.link(partial, snapshot)
        partial.unlink()
        os.fsync(directory)


def recover_freeze(volume, mountpoint, loop_device, staging):
    marker = staging / "thaw.pending"
    with locked_staging(staging):
        clear_prior_boot_marker(marker)
        if not marker.exists():
            return
        with open_workspace(volume, mountpoint, loop_device) as descriptor:
            try:
                fcntl.ioctl(descriptor, FITHAW, 0)
            except OSError as error:
                if error.errno != errno.EINVAL:
                    raise
            marker.unlink()


def clear_prior_boot_marker(marker):
    if not marker.exists():
        return
    try:
        recorded_boot = uuid(marker.read_text(encoding="ascii").strip())
    except ValueError:
        return
    if recorded_boot != BOOT_ID.read_text(encoding="ascii").strip():
        marker.unlink()


def run_capture_service(volume, mountpoint, loop_device, staging):
    paths = (str(volume), str(mountpoint), loop_device, str(staging))
    trusted_path(SCRIPT)
    python = "/usr/bin/python3"
    recovery = " ".join((python, str(SCRIPT), "recover", *paths))
    unit = f"toonflow-capture-{staging.name}"
    args = (
        "systemd-run", "--quiet", "--wait", "--collect", "--service-type=exec",
        "--expand-environment=no", f"--unit={unit}",
        "--property=UMask=0077", "--property=RuntimeMaxSec=12s",
        "--property=TimeoutStopSec=5s", "--property=KillMode=control-group",
        f"--property=ExecStopPost={recovery}", python, str(SCRIPT), "capture", *paths,
    )
    try:
        subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=32)
    except subprocess.TimeoutExpired:
        raise CaptureStateUnknown("live_capture_service_status_unknown") from None
    except (OSError, subprocess.CalledProcessError):
        if (staging / "thaw.pending").exists():
            raise CaptureStateUnknown("live_capture_thaw_unconfirmed") from None
        # A restarted worker may encounter a previously submitted unit still
        # preparing the capture, before the helper has created its marker.
        try:
            state = command("systemctl", "show", "--property=ActiveState", "--value", unit)
        except CaptureError:
            raise CaptureStateUnknown("live_capture_service_status_unknown") from None
        if state not in ("inactive", "failed"):
            raise CaptureStateUnknown("live_capture_service_status_unknown") from None
        raise CaptureError("live_capture_clone_failed") from None
    if (staging / "thaw.pending").exists():
        raise CaptureStateUnknown("live_capture_thaw_unconfirmed")


def mount_reader(snapshot, target, parent_namespace):
    require(os.readlink("/proc/self/ns/mnt") != parent_namespace, "live_capture_namespace_missing")
    command("mount", "-t", "ext4", "-o", "loop,ro,noload,nodev,nosuid,noexec", "--",
            str(snapshot), str(target))
    try:
        options = command("findmnt", "-nro", "OPTIONS", "--mountpoint", str(target)).split(",")
        require("ro" in options, "live_capture_mount_not_readonly")
        print("ready", flush=True)
        sys.stdin.buffer.read()
    finally:
        command("umount", "--", str(target))


@contextmanager
def read_clone(snapshot, target):
    """Keep the copy mounted only in a child namespace for the upload lifetime."""
    namespace = os.readlink("/proc/self/ns/mnt")
    child = subprocess.Popen(
        ("unshare", "--mount", "--propagation", "private", "--", "/usr/bin/python3", str(SCRIPT),
         "mount", str(snapshot), str(target), namespace),
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    try:
        ready, _, _ = select.select((child.stdout,), (), (), 20)
        require(ready and child.stdout.readline(16) == b"ready\n", "live_capture_mount_failed")
        data = Path(f"/proc/{child.pid}/root") / target.relative_to("/") / "data"
        require(stat.S_ISDIR(data.lstat().st_mode), "live_capture_data_missing")
        yield data
    finally:
        child.stdin.close()
        child.stdout.close()
        try:
            result = child.wait(timeout=20)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
            raise CaptureError("live_capture_unmount_failed") from None
        require(result == 0, "live_capture_mount_failed")


@contextmanager
def capture_workspace(volume, mountpoint, loop_device, scratch, disk_reserve_bytes, operation_id):
    """Yield saved disk data, retaining the clone until the caller records completion."""
    try:
        staging = operation_directory(scratch, operation_id)
        staging.mkdir(mode=0o700, exist_ok=True)
        validate_private_directory(staging)
        snapshot = staging / "snapshot.ext4"
        if not snapshot.exists():
            preflight(volume, mountpoint, loop_device, scratch, disk_reserve_bytes)
            run_capture_service(volume, mountpoint, loop_device, staging)
        with locked_staging(staging) as directory:
            marker = staging / "thaw.pending"
            clear_prior_boot_marker(marker)
            if marker.exists():
                raise CaptureStateUnknown("live_capture_thaw_unconfirmed")
            validate_snapshot(snapshot)
            os.fsync(directory)
        # Persist the operation directory name before it can be relied on across a crash.
        sync_directory(scratch)
        with locked_staging(staging, fcntl.LOCK_SH):
            command("e2fsck", "-f", "-n", str(snapshot), timeout=120)
            with tempfile.TemporaryDirectory(prefix="view-", dir=staging) as target:
                with read_clone(snapshot, Path(target)) as data:
                    yield data
    except OSError:
        raise CaptureError("live_capture_io_failed") from None


def operation_directory(scratch, operation_id):
    validate_private_directory(scratch)
    try:
        return scratch / uuid(operation_id)
    except ValueError:
        raise CaptureError("live_capture_invalid_operation") from None


def validate_snapshot(snapshot):
    image = snapshot.lstat()
    require(stat.S_ISREG(image.st_mode) and image.st_uid == 0 and stat.S_IMODE(image.st_mode) == 0o400
            and image.st_size > 0, "live_capture_unsafe_snapshot")


def sync_directory(directory):
    descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def capture_exists(scratch, operation_id):
    staging = operation_directory(scratch, operation_id)
    if not staging.exists():
        return False
    validate_private_directory(staging)
    snapshot = staging / "snapshot.ext4"
    if not snapshot.exists():
        return False
    validate_snapshot(snapshot)
    return True


def remove_capture(scratch, operation_id):
    """Run after completion is durable and all readers of the clone have closed."""
    staging = operation_directory(scratch, operation_id)
    if not staging.exists():
        return
    with locked_staging(staging):
        clear_prior_boot_marker(staging / "thaw.pending")
        require(not (staging / "thaw.pending").exists(), "live_capture_thaw_unconfirmed")
        shutil.rmtree(staging)
    sync_directory(scratch)


def main(args):
    try:
        action, *params = args
        if action == "mount" and len(params) == 3:
            snapshot, target, namespace = params
            mount_reader(Path(snapshot), Path(target), namespace)
        elif action in ("capture", "recover") and len(params) == 4:
            volume, mountpoint, loop_device, staging = params
            operation = freeze_and_clone if action == "capture" else recover_freeze
            operation(Path(volume), Path(mountpoint), loop_device, Path(staging))
        else:
            return 2
    except (CaptureError, OSError):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
