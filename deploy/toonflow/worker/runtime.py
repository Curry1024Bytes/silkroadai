"""Linux-only operations for an independently managed Toonflow instance."""

import json
import os
import re
import socket
import stat
import subprocess
import tempfile
import time
import hashlib
import grp
from pathlib import Path
from datetime import datetime, timezone

from gateway import instance_key, uuid, render
from object_store import WorkspaceStorage, StorageError
from checkpoint import CheckpointStorage
from live_capture import CaptureError, CaptureStateUnknown, capture_exists, capture_workspace, remove_capture

MIB = 1024 * 1024
GIB = 1024 * MIB
BASE = Path(__file__).resolve().parent.parent
IMAGE = re.compile(r"llmroute/toonflow:v2\.0\.12-hosted-[a-f0-9]{40}\Z")
DOCKER = ("docker", "--host", "unix:///var/run/docker.sock")


class WorkerError(Exception):
    pass


class CheckpointRetry(WorkerError):
    """An interrupted COS request may be retried against the same captured data."""


class CheckpointRecoveryPending(WorkerError):
    """Keep the scheduler operation open while the capture helper reconciles."""


def require(condition, code):
    if not condition:
        raise WorkerError(code)


def byte_count(value, minimum=0, maximum=1024 * GIB):
    require(isinstance(value, str) and re.fullmatch(r"0|[1-9][0-9]{0,15}", value), "invalid_bytes")
    result = int(value)
    require(minimum <= result <= maximum, "bytes_out_of_range")
    return result


def integer(value, minimum=0, maximum=2**31 - 1):
    require(type(value) is int and minimum <= value <= maximum, "integer_out_of_range")
    return value


def run(*args, timeout=120, allowed=(0,), env=None):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout, env=env)
    # Command output may include operator configuration and credentials.
    if result.returncode not in allowed:
        raise WorkerError("host_operation_failed")
    return result.stdout.strip()


def atomic_write(path, content):
    descriptor, name = tempfile.mkstemp(prefix=".worker-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "wb") as file:
            file.write(content)
            file.flush()
            os.fsync(file.fileno())
        os.replace(name, path)
        parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def read_regular(path, limit):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as file:
        info = os.fstat(file.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size <= limit, "invalid_file")
        value = file.read(limit + 1)
        require(len(value) <= limit, "file_too_large")
        return value


def private_directory(path, mode=0o700):
    path.mkdir(mode=mode, exist_ok=True)
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022, "unsafe_directory")
    os.chmod(path, mode)


def digest(path):
    with path.open("rb") as file:
        result = hashlib.sha256()
        while chunk := file.read(4 * MIB):
            result.update(chunk)
        return result.hexdigest()


def now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def memory_available():
    for line in Path("/proc/meminfo").read_text().splitlines():
        if line.startswith("MemAvailable:"):
            return int(line.split()[1]) * 1024
    raise WorkerError("memory_unavailable")


def filesystem_bytes(volume):
    header = run("dumpe2fs", "-h", str(volume), env={**os.environ, "LC_ALL": "C"})
    block_count = re.search(r"^Block count:\s+(\d+)$", header, re.MULTILINE)
    block_size = re.search(r"^Block size:\s+(\d+)$", header, re.MULTILINE)
    require(block_count and block_size, "filesystem_size_unavailable")
    return int(block_count.group(1)) * int(block_size.group(1))


def persisted_tasks(data):
    """Conservatively identify running media or scheduled tasks without following user-controlled links."""
    try:
        root = os.open(data, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return 1
    count = 0
    seen = 0
    def read_json_at(parent, name):
        descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(descriptor, "rb") as file:
            info = os.fstat(file.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_size <= 16 * MIB, "invalid_task_record")
            raw = file.read(16 * MIB + 1)
            require(len(raw) <= 16 * MIB, "invalid_task_record")
            return json.loads(raw)
    try:
        try:
            automation = read_json_at(root, "agentAutomations.json")
            require(isinstance(automation, list), "invalid_automation_record")
            for record in automation:
                task = record["task"]
                if record.get("manual") or task.get("enabled") or any(run.get("status") == "running" for run in task.get("runs", [])):
                    count += 1
        except FileNotFoundError:
            pass
        try:
            media = os.open("mediaTasks", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root)
        except FileNotFoundError:
            return count
        try:
            with os.scandir(media) as entries:
                for entry in entries:
                    if not re.fullmatch(r"workspace[a-f0-9]{64}", entry.name):
                        continue
                    folder = os.open(entry.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=media)
                    try:
                        for name in os.listdir(folder):
                            if not re.fullmatch(r"task[a-f0-9]{32}\.json", name):
                                continue
                            seen += 1
                            require(seen <= 10000, "too_many_task_records")
                            task = read_json_at(folder, name)
                            if task.get("state") not in ("succeeded", "failed", "cancelled", "interrupted"):
                                count += 1
                    finally:
                        os.close(folder)
        finally:
            os.close(media)
    except (OSError, ValueError, TypeError, KeyError, WorkerError):
        return max(1, count)
    finally:
        os.close(root)
    return count


class Runtime:
    def __init__(self, config, token, records):
        self.config = config
        self.token = token
        self.records = records
        self.root = Path(config["dataRoot"])
        self.group = grp.getgrnam(config["gatewayGroup"]).gr_gid
        self.image = config["image"]
        require(IMAGE.fullmatch(self.image), "invalid_image")
        require(re.fullmatch(r"sha256:[a-f0-9]{64}", config["imageId"]), "invalid_image_id")
        self.revision = self.image.rsplit("-", 1)[1]
        image = json.loads(run(*DOCKER, "image", "inspect", self.image))[0]
        require(image["Id"] == config["imageId"], "image_mismatch")
        require(image["Os"] == "linux" and image["Architecture"] == "amd64", "image_architecture")
        require(image["Config"]["Labels"].get("org.llmroute.integration.revision") == self.revision, "image_revision")
        self.storage = WorkspaceStorage.from_config(config)
        self.persist = None
        self.checkpoint_captured = None
        require(os.path.ismount(self.root), "dedicated_data_mount_required")
        private_directory(self.root, 0o711)
        for name in ("workspaces", "volumes", "backups"):
            private_directory(self.root / name, 0o711 if name == "workspaces" else 0o700)
        self.gateway_config = Path(config["nginxGeneratedConfig"])
        self.gateway_keys = set()

    def volume(self, record):
        return self.root / "volumes" / (instance_key(record["instanceKey"]) + ".ext4")

    def directory(self, record):
        return self.root / "workspaces" / instance_key(record["instanceKey"])

    def mount_source(self, record):
        directory = self.directory(record)
        if not os.path.ismount(directory):
            return None
        source = run("findmnt", "--noheadings", "--output", "SOURCE", "--mountpoint", str(directory))
        require(re.fullmatch(r"/dev/loop[0-9]+", source), "invalid_mount_source")
        backing = run("losetup", "--noheadings", "--output", "BACK-FILE", source)
        require(backing == str(self.volume(record)), "mount_source_mismatch")
        return source

    def mounted(self, record):
        return self.mount_source(record) is not None

    def storage_mode(self):
        return "object" if getattr(self, "storage", None) is not None else "local"

    def live_checkpoint_enabled(self):
        return self.config.get("liveCheckpoints") is True and self.storage_mode() == "object"

    def checkpoint(self, record, payload):
        require(self.live_checkpoint_enabled() and record.get("storageMode") == "object",
                "live_checkpoint_unavailable")
        operation = record["operationId"]
        quota = record["quotaBytes"]
        scratch = self.root / "checkpoints"
        private_directory(scratch)
        checkpoints = CheckpointStorage(self.storage)
        try:
            existing = capture_exists(scratch, operation)
            notify = getattr(self, "checkpoint_captured", None)
            if not existing and record.get("checkpointCaptured"):
                # Never replace a previously acknowledged version with newer
                # live edits if its immutable local copy has gone missing.
                manifest = checkpoints.committed(record, operation, quota)
                require(manifest is not None, "live_checkpoint_copy_missing")
                if notify is not None:
                    notify()
            else:
                mount = self.directory(record)
                loop = None
                if not existing:
                    require(record.get("storageAuthority") == "local" and self.check_pair(record),
                            "live_checkpoint_unavailable")
                    loop = self.mount_source(record)
                    require(loop is not None, "workspace_mount_missing")
                    self.reserve_disk(quota, byte_count(self.config["diskReserveBytes"]))
                with capture_workspace(self.volume(record), mount, loop, scratch,
                                       byte_count(self.config["diskReserveBytes"]), operation) as data:
                    if not record.get("checkpointCaptured"):
                        self.storage_update(record, checkpointCaptured=True)
                    if notify is not None:
                        notify()
                    manifest = checkpoints.committed(record, operation, quota)
                    if manifest is None:
                        manifest = checkpoints.capture(record, operation, data, quota)
        except CaptureStateUnknown as error:
            raise CheckpointRecoveryPending(str(error)) from None
        except CaptureError as error:
            raise WorkerError(str(error)) from None
        except StorageError as error:
            if str(error) in ("storage_read_failed", "storage_write_failed"):
                raise CheckpointRetry("checkpoint_storage_failed") from None
            raise WorkerError("checkpoint_storage_failed") from None
        return {"checkpointId": operation, "checkpointSha256": manifest["sha256"]}

    def cleanup_checkpoint(self, operation):
        scratch = self.root / "checkpoints"
        if scratch.exists():
            try:
                remove_capture(scratch, operation)
            except (CaptureError, OSError):
                print("Checkpoint staging cleanup unavailable", flush=True)

    def storage_update(self, record, **changes):
        # Persist authority and the exact committed snapshot before allowing a
        # writer to start or unlinking its local filesystem.
        require(callable(self.persist), "storage_journal_unavailable")
        previous = dict(record)
        record.update(changes)
        try:
            self.persist()
        except OSError:
            record.clear()
            record.update(previous)
            raise

    def storage_report(self, record):
        if record.get("storageMode") != "object":
            return {}
        value = {
            "cachePresent": self.volume(record).exists() or record.get("storageAuthority") != "committed",
        }
        if record.get("objectSnapshot"):
            value.update(objectSnapshot=record["objectSnapshot"], objectStoredBytes=str(record["objectStoredBytes"]))
        return value

    def configure_storage(self, record, payload):
        mode = payload.get("storageMode", "local")
        require(mode in ("local", "object"), "invalid_storage_mode")
        if record.get("storageMode") == "object":
            require(mode == "object", "storage_mode_changed")
        if mode == "local":
            return
        require(self.storage_mode() == "object", "object_storage_unavailable")
        expected = payload.get("objectSnapshot")
        known = record.get("objectSnapshot")
        if known:
            require(expected == known, "object_snapshot_mismatch")
        if expected and not known:
            require(not self.volume(record).exists() or record["kind"] == "restore",
                    "unregistered_storage")
            manifest = self.load_object_manifest(record, int(payload["quotaBytes"]), expected)
            self.storage_update(record, storageMode=mode, objectSnapshot=expected,
                                objectStoredBytes=manifest["usedBytes"], storageAuthority="committed")
        elif record.get("storageMode") != "object":
            # A legacy or local workspace can be converted using its existing
            # volume. Explicit initialization is limited to new workspace IDs.
            if self.volume(record).exists():
                authority = "local"
            else:
                require(record["instanceKey"].startswith("w") and payload.get("allowInitialize") is True,
                        "workspace_storage_missing")
                authority = "initializing"
            self.storage_update(record, storageMode=mode, storageAuthority=authority)

    def load_object_manifest(self, record, quota, expected):
        require(self.storage_mode() == "object", "object_storage_unavailable")
        try:
            manifest = self.storage.load_manifest(record, quota, expected_snapshot=expected)
        except StorageError:
            raise WorkerError("object_storage_unavailable") from None
        require(manifest is not None and manifest["sha256"] == expected, "object_snapshot_missing")
        return manifest

    def remove_cached_volume(self, record):
        require(not self.running(record) and not self.mounted(record), "workspace_cache_busy")
        volume = self.volume(record)
        if volume.exists():
            self.image_file(volume)
            volume.unlink()
            parent = os.open(volume.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(parent)
            finally:
                os.close(parent)

    def ensure_workspace_data(self, record, quota, reserve):
        if record.get("storageMode") != "object":
            self.ensure_mount(record, quota, reserve)
            return
        require(self.storage_mode() == "object", "object_storage_unavailable")
        authority = record.get("storageAuthority")
        require(authority in ("initializing", "local", "committed", "restoring"), "storage_authority_missing")
        if authority == "local":
            require(self.volume(record).exists(), "workspace_storage_missing")
        if authority == "restoring" or (authority == "committed" and not self.volume(record).exists()):
            # An incomplete restore contains no authoritative edits. Verify the
            # pinned remote snapshot before discarding that incomplete cache.
            manifest = self.load_object_manifest(record, quota, record["objectSnapshot"])
            require(not self.running(record), "workspace_cache_busy")
            if authority == "restoring":
                self.unmount_workspace(record)
                self.remove_cached_volume(record)
            self.storage_update(record, storageAuthority="restoring")
            self.ensure_mount(record, quota, reserve)
            try:
                self.storage.restore(record, self.directory(record) / "data", quota, manifest)
            except StorageError:
                raise WorkerError("object_restore_failed") from None
        else:
            self.ensure_mount(record, quota, reserve)
        self.storage_update(record, storageAuthority="local")

    def commit_workspace_data(self, record):
        if record.get("storageMode") != "object":
            return
        require(self.storage_mode() == "object", "object_storage_unavailable")
        require(not self.running(record), "workspace_cache_busy")
        authority = record.get("storageAuthority")
        quota = record["quotaBytes"]
        if authority == "committed":
            self.load_object_manifest(record, quota, record["objectSnapshot"])
            self.storage_update(record, storageAuthority="committed")
            return
        require(authority == "local" and self.volume(record).exists(), "workspace_storage_missing")
        self.ensure_mount(record, quota, byte_count(self.config["diskReserveBytes"]))
        try:
            manifest = self.storage.snapshot(record, self.directory(record) / "data", quota)
            verified = self.storage.load_manifest(record, quota, expected_snapshot=manifest["sha256"])
        except StorageError:
            raise WorkerError("object_snapshot_failed") from None
        require(verified == manifest, "object_snapshot_mismatch")
        self.storage_update(record, storageAuthority="committed", objectSnapshot=manifest["sha256"],
                            objectStoredBytes=manifest["usedBytes"])

    def image_file(self, path):
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o077, "unsafe_volume_file")
        return info

    def disk_headroom(self):
        info = os.statvfs(self.root)
        outstanding = 0
        for path in (self.root / "volumes").glob("*.ext4"):
            instance_key(path.stem)
            entry = self.image_file(path)
            outstanding += max(0, entry.st_size - entry.st_blocks * 512)
        # A retained reflink may incur copy-on-write allocation anywhere in
        # its logical range. Reserve that range until the capture is removed.
        for path in (self.root / "checkpoints").glob("*/snapshot.*"):
            outstanding += self.image_file(path).st_size
        # Sparse files reserve logical capacity but allocate physical blocks on write.
        return max(0, info.f_bavail * info.f_frsize - outstanding)

    def reserve_disk(self, increase, reserve):
        require(self.disk_headroom() - increase >= max(reserve, byte_count(self.config["diskReserveBytes"])), "disk_capacity")

    def ensure_mount(self, record, quota, reserve):
        quota = quota // 4096 * 4096
        volume = self.volume(record)
        directory = self.directory(record)
        private_directory(directory)
        if not volume.exists():
            require(not self.mounted(record) and not any(directory.iterdir()), "unregistered_storage")
            self.reserve_disk(quota, reserve)
            partial = volume.with_suffix(".partial")
            if partial.exists():
                self.image_file(partial)
                partial.unlink()
            descriptor = os.open(partial, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            with os.fdopen(descriptor, "wb") as file:
                file.truncate(quota)
                os.fsync(file.fileno())
            run("mkfs.ext4", "-m", "0", "-F", str(partial), timeout=600)
            os.replace(partial, volume)
        size = self.image_file(volume).st_size
        require(quota >= size, "quota_shrink_refused")
        if quota > size:
            self.reserve_disk(quota - size, reserve)
            require(not self.mounted(record), "resize_requires_unmount")
            with volume.open("r+b") as file:
                file.truncate(quota)
                os.fsync(file.fileno())
        if not self.mounted(record):
            require(not any(directory.iterdir()), "unregistered_storage")
            # Reconcile a crash between growing the backing file and resizing the filesystem.
            run("e2fsck", "-p", str(volume), allowed=(0, 1), timeout=600)
            fs_bytes = filesystem_bytes(volume)
            require(fs_bytes <= quota, "filesystem_size_mismatch")
            if fs_bytes < quota:
                # A clean filesystem restored from backup may still require a
                # complete consistency check before resize2fs accepts it.
                run("e2fsck", "-f", "-p", str(volume), allowed=(0, 1), timeout=600)
                run("resize2fs", str(volume), timeout=600)
            run("mount", "-o", "loop,nodev,nosuid", str(volume), str(directory))
        require(self.mounted(record), "workspace_mount_missing")
        os.chown(directory, 0, self.group)
        os.chmod(directory, 0o710)
        data = directory / "data"
        gateway = directory / "gateway"
        for path, owner, group, mode in ((data, 1000, 1000, 0o700), (gateway, 1000, self.group, 0o2750)):
            path.mkdir(mode=mode, exist_ok=True)
            require(stat.S_ISDIR(path.lstat().st_mode) and not path.is_symlink(), "unsafe_data_directory")
            os.chown(path, owner, group)
            os.chmod(path, mode)

    def compose(self, record, *args, timeout=180):
        key = instance_key(record["instanceKey"])
        env = {
            "PATH": os.defpath + ":/usr/local/bin:/usr/sbin:/sbin",
            "TOONFLOW_TENANT": key,
            "TOONFLOW_PILOT_DIR": str(self.directory(record)),
            "TOONFLOW_IMAGE": self.image,
            "TOONFLOW_LLMROUTE_HOSTED": "true",
            "TOONFLOW_CPUS": str(record["cpuMillis"] / 1000),
            "TOONFLOW_MEMORY": str(record["memoryBytes"]),
        }
        return run(*DOCKER, "compose", "--env-file", "/dev/null", "-p", "toonflow-" + key,
                   "-f", str(BASE / "compose.pilot.yaml"), "-f", str(BASE / "worker/compose.worker.yaml"),
                   *args, timeout=timeout, env=env)

    def pair(self, record):
        name = "toonflow-" + instance_key(record["instanceKey"])
        rows = []
        for container in (name, name + "-relay"):
            raw = run(*DOCKER, "ps", "-a", "--filter", f"name=^/{container}$", "--format", "{{.ID}}")
            if raw:
                rows.append(json.loads(run(*DOCKER, "inspect", raw))[0])
        return rows

    def running(self, record):
        return any(container["State"]["Running"] for container in self.pair(record))

    def check_pair(self, record):
        rows = self.pair(record)
        if len(rows) != 2 or not all(row["State"]["Running"] for row in rows):
            return False
        studio, relay = rows
        directory = self.directory(record)
        require(self.mounted(record), "workspace_mount_missing")
        require(studio["HostConfig"]["NetworkMode"] == "none", "workspace_network")
        require(relay["HostConfig"]["NetworkMode"] == "container:" + studio["Id"], "relay_network")
        expected_mounts = [
            {"/app/data": str(directory / "data")},
            {"/run/toonflow": str(directory / "gateway"),
             "/etc/toonflow/pilot-relay.cjs": str(BASE / "pilot-relay.cjs"),
             "/etc/toonflow/worker-relay.cjs": str(BASE / "worker/relay.cjs")},
        ]
        for row, expected in zip(rows, expected_mounts):
            host = row["HostConfig"]
            require(not host["PortBindings"] and host["ReadonlyRootfs"] and not host["Privileged"], "workspace_privileges")
            require("ALL" in (host["CapDrop"] or []) and not host["CapAdd"], "workspace_capabilities")
            require(row["Config"]["User"] == "1000:1000" and row["Image"] == self.config["imageId"], "workspace_image")
            actual = {mount["Destination"]: mount["Source"] for mount in row["Mounts"] if mount["Type"] == "bind"}
            require(actual == expected and len(row["Mounts"]) == len(expected), "workspace_mounts")
        return True

    def control(self, record, action="inspect"):
        path = str(self.directory(record) / "gateway/control.sock")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(1)
            client.connect(path)
            client.sendall((action + "\n").encode())
            response = client.recv(2048)
        data = json.loads(response)
        integer(data["activeOperations"])
        require(isinstance(data["lastActivityAt"], str) and type(data["draining"]) is bool, "invalid_relay_state")
        return data

    def sync_gateway(self, keys):
        keys = set(keys)
        content = render(self.config, self.token, keys).encode()
        previous = self.gateway_config.read_bytes() if self.gateway_config.exists() else None
        if content != previous:
            atomic_write(self.gateway_config, content)
            try:
                run("nginx", "-t")
                run("nginx", "-s", "reload")
                for key in keys:
                    path = self.root / "workspaces" / key / "gateway/model-api.sock"
                    for _ in range(40):
                        if path.exists() and stat.S_ISSOCK(path.lstat().st_mode):
                            break
                        time.sleep(0.25)
                    require(path.exists() and stat.S_ISSOCK(path.lstat().st_mode), "model_socket_missing")
                    os.chown(path, 0, 1000)
                    os.chmod(path, 0o660)
            except (OSError, WorkerError, subprocess.SubprocessError):
                if previous is None:
                    self.gateway_config.unlink(missing_ok=True)
                else:
                    atomic_write(self.gateway_config, previous)
                run("nginx", "-t")
                run("nginx", "-s", "reload")
                raise
        self.gateway_keys = keys

    def capacity(self):
        running = [record for record in self.records.values() if self.running(record)]
        cpu = min(os.cpu_count() * 1000, self.config["maxCpuMillis"])
        memory = min(memory_available(), max(0, byte_count(self.config["maxMemoryBytes"]) - sum(int(row["memoryBytes"]) + 128 * MIB for row in running)))
        reserved_cpu = sum(row["cpuMillis"] + 250 for row in running)
        return max(0, cpu - reserved_cpu), memory, self.disk_headroom(), len(running)

    def start(self, record, payload):
        quota = byte_count(payload["quotaBytes"], 128 * MIB, byte_count(self.config["maxQuotaBytes"]))
        memory = byte_count(payload["memoryBytes"], 128 * MIB, byte_count(self.config["maxMemoryBytes"]))
        cpu = integer(payload["cpuMillis"], 100, self.config["maxCpuMillis"])
        reserve = byte_count(payload["diskReserveBytes"])
        if payload.get("storageMode", "local") == "local" and not record["instanceKey"].startswith("w"):
            require(self.volume(record).exists(), "legacy_storage_missing")
        self.configure_storage(record, payload)
        if self.running(record) and not self.check_pair(record):
            # A start can be interrupted after exactly one service was created.
            # Only reconcile containers owned by this workspace's Compose project.
            project = 'toonflow-' + record['instanceKey']
            require(all(row['Config']['Labels'].get('com.docker.compose.project') == project for row in self.pair(record)), "foreign_runtime")
            require(not self.mounted(record) or persisted_tasks(self.directory(record) / 'data') == 0, 'workspace_busy')
            self.compose(record, 'stop', 'relay', 'studio')
        if self.running(record):
            require(record.get("storageMode") != "object" or record.get("storageAuthority") == "local",
                    "storage_authority_mismatch")
            studio = self.pair(record)[0]["HostConfig"]
            require(self.image_file(self.volume(record)).st_size == quota // 4096 * 4096
                    and studio["NanoCpus"] == cpu * 1000000 and studio["Memory"] == memory, "running_policy_changed")
            record.update(quotaBytes=quota, cpuMillis=cpu, memoryBytes=memory)
        else:
            available_cpu, available_memory, _, running = self.capacity()
            require(cpu + 250 <= available_cpu and memory + 128 * MIB <= available_memory and running < self.config["maxRunning"], "compute_capacity")
            record.update(quotaBytes=quota, cpuMillis=cpu, memoryBytes=memory)
            self.ensure_workspace_data(record, quota, reserve)
            self.sync_gateway(self.gateway_keys | {record["instanceKey"]})
            self.compose(record, "up", "-d", "--no-build", "--pull", "never", "--force-recreate", "studio", "relay")
        for _ in range(80):
            if self.check_pair(record):
                try:
                    self.control(record, "resume")
                    response = run("curl", "--fail", "--silent", "--max-time", "2", "--output", "/dev/null", "--write-out", "%{http_code}", "--unix-socket", str(self.directory(record) / "gateway/studio.sock"), "http://localhost/")
                    if response == "200":
                        record["state"] = "ready"
                        return {}
                except (OSError, WorkerError, ValueError):
                    pass
            time.sleep(0.5)
        raise WorkerError("workspace_unhealthy")

    def unmount_workspace(self, record):
        if self.mounted(record):
            # Old nginx workers can hold the model socket briefly after the
            # reload, so wait for the real mount to become idle.
            for attempt in range(40):
                try:
                    run("umount", str(self.directory(record)))
                except WorkerError:
                    if not self.mounted(record):
                        break
                    if attempt == 39:
                        raise
                    time.sleep(0.25)
                else:
                    break
            require(not self.mounted(record), "workspace_unmount_failed")

    def stop(self, record, payload):
        if self.running(record):
            require(self.check_pair(record), "partial_runtime_requires_reconcile")
            activity = self.control(record, "drain")
            try:
                require(activity["draining"] and activity["activeOperations"] == 0, "workspace_busy")
                require(persisted_tasks(self.directory(record) / "data") == 0, "workspace_busy")
                self.compose(record, "stop", "relay", "studio")
                require(not self.running(record), "workspace_stop_failed")
            except (OSError, WorkerError, subprocess.SubprocessError):
                try:
                    self.control(record, "resume")
                except OSError:
                    pass
                raise
        self.sync_gateway(self.gateway_keys - {record["instanceKey"]})
        try:
            self.commit_workspace_data(record)
            if self.mounted(record):
                record["storageUsedBytes"] = self.used(record)
        finally:
            self.unmount_workspace(record)
        if record.get("storageMode") == "object":
            self.remove_cached_volume(record)
        record["state"] = "stopped"
        return {}

    def used(self, record):
        if record.get("storageAuthority") == "committed":
            return record["objectStoredBytes"]
        if self.mounted(record):
            info = os.statvfs(self.directory(record))
            return (info.f_blocks - info.f_bfree) * info.f_frsize
        return record.get("storageUsedBytes", 0)

    def report(self, record):
        active = self.running(record)
        state = "stopped" if not active else "failed"
        operations = 0
        tasks = 0
        activity_time = record.get("lastActivityAt", now_iso())
        if active:
            try:
                if self.check_pair(record):
                    activity = self.control(record)
                    operations = activity["activeOperations"]
                    tasks = persisted_tasks(self.directory(record) / "data")
                    activity_time = activity["lastActivityAt"]
                    state = "ready"
            except (OSError, WorkerError, ValueError, KeyError):
                operations = 1
        if record.get("state") == "failed" and not active:
            state = "failed"
        if record.get("storageMode") == "object" and (record.get("storageAuthority") == "restoring"
                or (not self.volume(record).exists() and record.get("storageAuthority") == "local")):
            state = "failed"
        return {"instanceKey": record["instanceKey"], "generation": record["generation"], "state": state,
                "storageUsedBytes": str(self.used(record)), "activeOperations": operations, "activeTasks": tasks,
                "lastActivityAt": activity_time, **self.storage_report(record)}

    def backup(self, record, payload):
        require(not self.running(record) and not self.mounted(record), "backup_requires_stopped_workspace")
        if record.get("storageMode") == "object":
            try:
                self.ensure_workspace_data(record, record["quotaBytes"], byte_count(self.config["diskReserveBytes"]))
            finally:
                self.unmount_workspace(record)
        source = self.volume(record)
        size = self.image_file(source).st_size
        backup_id = uuid(record["operationId"])
        target = self.root / "backups" / (backup_id + ".ext4")
        manifest = target.with_suffix(".json")
        if not target.exists():
            self.reserve_disk(size, 0)
            partial = target.with_suffix(".partial")
            if partial.exists():
                self.image_file(partial)
                partial.unlink()
            run("cp", "--sparse=always", "--reflink=auto", str(source), str(partial), timeout=3600)
            os.chmod(partial, 0o600)
            os.replace(partial, target)
        checksum = digest(target)
        require(checksum == digest(source), "backup_checksum_mismatch")
        values = {"workspaceId": record["workspaceId"], "instanceKey": record["instanceKey"], "quotaBytes": str(size), "backupSha256": checksum}
        if manifest.exists():
            require(json.loads(read_regular(manifest, 4096)) == values, "backup_manifest_mismatch")
        else:
            atomic_write(manifest, json.dumps(values).encode())
        return {"backupId": backup_id, "backupSha256": checksum}

    def restore(self, record, payload):
        require(not self.running(record) and not self.mounted(record), "restore_requires_stopped_workspace")
        backup_id = uuid(payload["backupId"])
        source = self.root / "backups" / (backup_id + ".ext4")
        manifest = json.loads(read_regular(source.with_suffix(".json"), 4096))
        size = self.image_file(source).st_size
        quota = byte_count(payload["quotaBytes"], 128 * MIB, byte_count(self.config["maxQuotaBytes"]))
        checksum = payload["backupSha256"]
        require(re.fullmatch(r"[a-f0-9]{64}", checksum) and manifest == {"workspaceId": record["workspaceId"], "instanceKey": record["instanceKey"], "quotaBytes": str(size), "backupSha256": checksum}, "restore_manifest_mismatch")
        require(size <= quota and digest(source) == checksum, "restore_checksum_mismatch")
        target = self.volume(record)
        if target.exists():
            # Idempotent replay accepts exactly the already restored backup. Never overwrite an existing workspace.
            self.image_file(target)
            require(digest(target) == checksum, "restore_target_exists")
        else:
            self.reserve_disk(quota, byte_count(payload.get("diskReserveBytes", "0")))
            partial = target.with_suffix(".restore")
            if partial.exists():
                self.image_file(partial)
                partial.unlink()
            run("cp", "--sparse=always", "--reflink=auto", str(source), str(partial), timeout=3600)
            os.chmod(partial, 0o600)
            require(digest(partial) == checksum, "restore_copy_mismatch")
            os.replace(partial, target)
        record.update(state="stopped", quotaBytes=quota, cpuMillis=integer(payload["cpuMillis"], 100), memoryBytes=byte_count(payload["memoryBytes"]))
        self.configure_storage(record, payload)
        if record.get("storageMode") == "object":
            self.storage_update(record, storageAuthority="local")
        return {}

    def resize(self, record, payload):
        require(not self.running(record) and not self.mounted(record), "resize_requires_stopped_workspace")
        quota = byte_count(payload["quotaBytes"], 128 * MIB, byte_count(self.config["maxQuotaBytes"]))
        if record.get("storageMode") == "object":
            try:
                self.ensure_workspace_data(record, quota, byte_count(payload["diskReserveBytes"]))
                record["storageUsedBytes"] = self.used(record)
            finally:
                self.unmount_workspace(record)
        else:
            require(self.volume(record).exists(), "workspace_storage_missing")
            self.ensure_mount(record, quota, byte_count(payload["diskReserveBytes"]))
            record["storageUsedBytes"] = self.used(record)
            self.unmount_workspace(record)
        record.update(state="stopped", quotaBytes=quota)
        return {}

    def inspect(self, record, payload):
        return {"storageUsedBytes": str(self.used(record))}
