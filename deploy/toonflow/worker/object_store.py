"""Private, immutable workspace snapshots backed by object storage.

Call snapshot only after all workspace writers have stopped. The scheduler pins
one generation's manifest digest before the worker releases its local copy.
"""

import hashlib
import io
import json
import logging
import os
import re
import shutil
import stat
import tempfile
from contextlib import contextmanager
from pathlib import Path, PurePosixPath

from gateway import file_name, instance_key, uuid

CHUNK_BYTES = 4 * 1024 * 1024
MAX_FILE_BYTES = 5 * 1024**3
MAX_MANIFEST_BYTES = 32 * 1024**2
MAX_ENTRIES = 100000
MAX_PATH_DEPTH = 128
SHA256 = re.compile(r"[0-9a-f]{64}\Z")
PREFIX = re.compile(r"[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-]+)*\Z")


class StorageError(Exception):
    """An error code safe to report to the central scheduler."""


def require(condition, code):
    if not condition:
        raise StorageError(code)


def canonical_json(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii")


def manifest_digest(manifest):
    return hashlib.sha256(canonical_json({key: value for key, value in manifest.items() if key != "sha256"})).hexdigest()


def validate_relative_path(value):
    require(isinstance(value, str) and bool(value), "storage_invalid_path")
    path = PurePosixPath(value)
    try:
        require(not path.is_absolute() and 0 < len(path.parts) <= MAX_PATH_DEPTH
                and path.as_posix() == value and len(value.encode("utf-8")) <= 4096
                and all(part not in (".", "..") and "\x00" not in part
                        and len(part.encode("utf-8")) <= 255 for part in path.parts), "storage_invalid_path")
    except UnicodeError:
        raise StorageError("storage_invalid_path") from None
    return path


def bounded_read(stream, maximum, destination=None):
    """Hash the exact bytes read and enforce the size before writing them."""
    checksum = hashlib.sha256()
    size = 0
    while True:
        chunk = stream.read(min(CHUNK_BYTES, maximum - size + 1))
        if not chunk:
            break
        size += len(chunk)
        require(size <= maximum, "storage_object_too_large")
        checksum.update(chunk)
        if destination is not None:
            destination.write(chunk)
    return size, checksum.hexdigest()


def secret_file(path):
    try:
        descriptor = os.open(file_name(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, "rb") as file:
            info = os.fstat(file.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_mode & 0o777 == 0o600
                    and info.st_size <= 8192, "storage_unsafe_credentials")
            raw = file.read(8193)
    except (OSError, ValueError, TypeError):
        raise StorageError("storage_unsafe_credentials") from None
    require(len(raw) <= 8192, "storage_unsafe_credentials")
    try:
        value = json.loads(raw)
    except (ValueError, UnicodeError):
        raise StorageError("storage_invalid_credentials") from None
    require(isinstance(value, dict) and set(value) == {"secretId", "secretKey"}
            and all(isinstance(item, str) and 16 <= len(item) <= 256 and item.isascii()
                    and not any(character.isspace() for character in item) for item in value.values()),
            "storage_invalid_credentials")
    return value


class CosBackend:
    """COS private bucket transport. Versioning must be disabled for create-only PUTs."""

    def __init__(self, config):
        region = config.get("region")
        bucket = config.get("bucket")
        require(isinstance(region, str) and re.fullmatch(r"[a-z]{2}-[a-z0-9]+(?:-[a-z0-9]+)*", region)
                and isinstance(bucket, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,49}-[0-9]{5,20}", bucket),
                "storage_invalid_cos_config")
        credentials = secret_file(config.get("credentialsFile"))
        try:
            from qcloud_cos import CosConfig, CosS3Client, CosServiceError
            import requests
        except ImportError:
            raise StorageError("storage_cos_sdk_missing") from None
        # COS SDK exceptions can contain response metadata and credentials.
        # Report only local error codes, and never emit the SDK's request logs.
        logging.getLogger("qcloud_cos").setLevel(logging.CRITICAL + 1)
        session = requests.Session()
        session.trust_env = False
        self.service_error = CosServiceError
        self.bucket = bucket
        try:
            self.client = CosS3Client(CosConfig(
                Region=region, SecretId=credentials["secretId"], SecretKey=credentials["secretKey"],
                Scheme="https", VerifySSL=True, Timeout=30, AllowRedirects=False, Proxies={},
                EnableInternalDomain=False, AutoSwitchDomainOnRetry=False,
            ), session=session, retry=2)
        except Exception:
            raise StorageError("storage_invalid_cos_config") from None

    @contextmanager
    def read(self, key):
        """Yield a raw bounded-readable stream, or None if the object is absent."""
        stream = None
        try:
            response = self.client.get_object(Bucket=self.bucket, Key=key)
            stream = response["Body"].get_raw_stream()
        except self.service_error as error:
            if error.get_status_code() != 404:
                raise StorageError("storage_read_failed") from None
        except Exception:
            raise StorageError("storage_read_failed") from None
        if stream is None:
            yield None
            return
        try:
            yield stream
        except StorageError:
            raise
        except Exception:
            raise StorageError("storage_read_failed") from None
        finally:
            stream.close()

    def create(self, key, body):
        """Create-only upload. Conflicts are checked by the snapshot layer."""
        try:
            self.client.put_object(Bucket=self.bucket, Key=key, Body=body, EnableMD5=True,
                                   ContentType="application/octet-stream", ForbidOverwrite="true")
            return True
        except self.service_error as error:
            if error.get_status_code() == 409:
                return False
            raise StorageError("storage_write_failed") from None
        except Exception:
            raise StorageError("storage_write_failed") from None

    def presign_get(self, key, expires=900):
        """Create a short-lived GET capability for one already-authorized object."""
        require(isinstance(expires, int) and 60 <= expires <= 1800, "storage_invalid_expiry")
        try:
            return self.client.get_presigned_url(
                Bucket=self.bucket,
                Key=key,
                Method="GET",
                Expired=expires,
            )
        except Exception:
            raise StorageError("storage_sign_failed") from None


class WorkspaceStorage:
    def __init__(self, backend, prefix, node_id, owner=(1000, 1000), budget=None):
        require(isinstance(prefix, str) and PREFIX.fullmatch(prefix) and len(prefix) <= 128,
                "storage_invalid_prefix")
        self.backend = backend
        self.prefix = prefix
        try:
            self.node_id = uuid(node_id)
        except (ValueError, TypeError):
            raise StorageError("storage_invalid_node") from None
        self.owner = owner
        self.budget = budget

    @classmethod
    def from_config(cls, config):
        value = config.get("objectStorage")
        if value is None:
            return None
        require(isinstance(value, dict) and value.get("provider") == "cos", "storage_invalid_provider")
        required = {"provider", "region", "bucket", "credentialsFile", "prefix", "budgetFile", "budgetBytes"}
        require(required <= set(value) <= required | {"warningPercent"},
                "storage_invalid_config")
        from storage_budget import StorageBudget
        owner = config["nodeId"]
        if config.get("sharedRuntime") is True:
            owner = uuid(config.get("budgetOwnerNodeId", owner))
        budget = StorageBudget(value["budgetFile"], value["bucket"], value["prefix"], owner,
                               value["budgetBytes"], value.get("warningPercent", 80))
        return cls(CosBackend(value), value.get("prefix"), config.get("nodeId"), budget=budget)

    def budget_status(self):
        return self.budget.status() if self.budget else None

    def reserve_object(self, key, size):
        if self.budget:
            self.budget.reserve(key, size)

    def observe_object(self, key, size):
        if self.budget:
            self.budget.observe(key, size)

    def base_key(self, record):
        try:
            identity = uuid(record["workspaceId"])
            instance_key(record["instanceKey"])
        except (KeyError, TypeError, ValueError):
            raise StorageError("storage_invalid_workspace") from None
        return f"{self.prefix}/{identity.replace('-', '')}"

    def get_bytes(self, key, limit):
        with self.backend.read(key) as stream:
            if stream is None:
                return None
            buffer = io.BytesIO()
            bounded_read(stream, limit, buffer)
            return buffer.getvalue()

    def create_bytes(self, key, content, limit):
        require(len(content) <= limit, "storage_manifest_too_large")
        existing = self.get_bytes(key, limit)
        if existing is None:
            self.reserve_object(key, len(content))
            self.backend.create(key, content)
            existing = self.get_bytes(key, limit)
        require(existing == content, "storage_generation_conflict")
        self.observe_object(key, len(content))

    def get_json(self, key, maximum):
        content = self.get_bytes(key, maximum)
        if content is None:
            return None
        try:
            value = json.loads(content)
            require(canonical_json(value) == content, "storage_invalid_manifest")
        except (ValueError, TypeError, UnicodeError, RecursionError):
            raise StorageError("storage_invalid_manifest") from None
        return value

    def validate_manifest(self, record, manifest, quota_bytes, expected_snapshot=None):
        require(isinstance(manifest, dict) and set(manifest) == {
            "version", "workspaceId", "instanceKey", "nodeId", "generation", "usedBytes", "files", "directories", "sha256"
        }, "storage_invalid_manifest")
        require(manifest["version"] == 1 and manifest["workspaceId"] == record["workspaceId"]
                and manifest["instanceKey"] == record["instanceKey"]
                and type(manifest["generation"]) is int and 0 < manifest["generation"] <= record["generation"]
                and isinstance(manifest["sha256"], str) and SHA256.fullmatch(manifest["sha256"])
                and (expected_snapshot is None or expected_snapshot == manifest["sha256"]), "storage_manifest_identity")
        try:
            uuid(manifest["nodeId"])
        except (ValueError, TypeError):
            raise StorageError("storage_manifest_identity") from None
        used = manifest["usedBytes"]
        require(type(used) is int and 0 <= used <= quota_bytes, "storage_quota_exceeded")
        files, directories = manifest["files"], manifest["directories"]
        require(isinstance(files, list) and isinstance(directories, list) and len(files) + len(directories) <= MAX_ENTRIES,
                "storage_invalid_manifest")
        seen = set()
        folders = set()
        measured = 0
        for entries, is_file in ((directories, False), (files, True)):
            for entry in entries:
                keys = {"path", "mode", "mtimeNs", "size", "sha256"} if is_file else {"path", "mode", "mtimeNs"}
                require(isinstance(entry, dict) and set(entry) == keys, "storage_invalid_manifest")
                path = validate_relative_path(entry["path"])
                require(path not in seen, "storage_duplicate_path")
                seen.add(path)
                require(type(entry["mode"]) is int and 0 <= entry["mode"] <= 0o777
                        and type(entry["mtimeNs"]) is int and -(2**63) <= entry["mtimeNs"] < 2**63,
                        "storage_invalid_manifest")
                if is_file:
                    require(type(entry["size"]) is int and 0 <= entry["size"] <= MAX_FILE_BYTES
                            and isinstance(entry["sha256"], str) and SHA256.fullmatch(entry["sha256"]),
                            "storage_invalid_manifest")
                    measured += entry["size"]
                    require(measured <= quota_bytes, "storage_quota_exceeded")
                else:
                    folders.add(path)
        require(all(path.parent == PurePosixPath(".") or path.parent in folders for path in seen),
                "storage_manifest_parent_missing")
        require(measured == used and manifest_digest(manifest) == manifest["sha256"], "storage_manifest_checksum")
        return manifest

    def load_manifest(self, record, quota_bytes, expected_snapshot=None):
        base = self.base_key(record)
        if expected_snapshot is None:
            commit = self.get_json(f"{base}/generations/{record['generation']}.json", 4096)
            if commit is None:
                return None
            require(isinstance(commit, dict) and set(commit) == {"sha256"}, "storage_invalid_manifest")
            expected_snapshot = commit["sha256"]
            generation = record["generation"]
        else:
            generation = None
        require(isinstance(expected_snapshot, str) and SHA256.fullmatch(expected_snapshot), "storage_manifest_identity")
        value = self.get_json(f"{base}/snapshots/{expected_snapshot}.json", MAX_MANIFEST_BYTES)
        require(value is not None, "storage_snapshot_missing")
        manifest = self.validate_manifest(record, value, quota_bytes, expected_snapshot)
        if generation is not None:
            require(manifest["generation"] == generation, "storage_generation_conflict")
        else:
            commit = self.get_json(f"{base}/generations/{manifest['generation']}.json", 4096)
            require(commit == {"sha256": expected_snapshot}, "storage_snapshot_uncommitted")
        return manifest

    def ensure_blob(self, key, file, size, checksum):
        with self.backend.read(key) as remote:
            if remote is not None:
                require(bounded_read(remote, size) == (size, checksum), "storage_blob_checksum")
                self.observe_object(key, size)
                return
        file.seek(0)
        self.reserve_object(key, size)
        self.backend.create(key, file)
        with self.backend.read(key) as remote:
            require(remote is not None and bounded_read(remote, size) == (size, checksum), "storage_blob_checksum")
        self.observe_object(key, size)

    def snapshot(self, record, data_dir, quota_bytes):
        """Copy immutable blobs, verify them, then publish a generation's commit."""
        if self.budget:
            self.budget.verify_owner(self.backend)
        base = self.base_key(record)
        generation = record.get("generation")
        require(type(generation) is int and generation > 0, "storage_invalid_generation")
        files = []
        directories = []
        verified_blobs = set()
        used = 0
        manifest_size = 1024
        root = os.open(data_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        device = os.fstat(root).st_dev

        def append_entry(entries, entry):
            nonlocal manifest_size
            manifest_size += len(canonical_json(entry)) + 1
            require(manifest_size <= MAX_MANIFEST_BYTES, "storage_manifest_too_large")
            entries.append(entry)

        def walk(directory, parent):
            nonlocal used
            for name in sorted(os.listdir(directory)):
                path = validate_relative_path((parent / name).as_posix())
                require(len(files) + len(directories) < MAX_ENTRIES, "storage_too_many_files")
                info = os.stat(name, dir_fd=directory, follow_symlinks=False)
                require(info.st_dev == device, "storage_unsafe_file")
                entry = {"path": path.as_posix(), "mode": stat.S_IMODE(info.st_mode) & 0o777, "mtimeNs": info.st_mtime_ns}
                if stat.S_ISDIR(info.st_mode):
                    child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
                    try:
                        before = os.fstat(child)
                        require(before.st_dev == device and before.st_ino == info.st_ino, "storage_tree_changed")
                        append_entry(directories, entry)
                        walk(child, path)
                        require(before.st_mtime_ns == os.fstat(child).st_mtime_ns, "storage_tree_changed")
                    finally:
                        os.close(child)
                else:
                    require(stat.S_ISREG(info.st_mode) and info.st_size <= MAX_FILE_BYTES, "storage_unsafe_file")
                    used += info.st_size
                    require(used <= quota_bytes, "storage_quota_exceeded")
                    descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
                    with os.fdopen(descriptor, "rb") as file:
                        before = os.fstat(file.fileno())
                        require(stat.S_ISREG(before.st_mode) and before.st_ino == info.st_ino
                                and before.st_dev == device and before.st_size == info.st_size,
                                "storage_tree_changed")
                        size, checksum = bounded_read(file, info.st_size)
                        require(size == info.st_size, "storage_tree_changed")
                        if checksum not in verified_blobs:
                            self.ensure_blob(f"{base}/blobs/{checksum}", file, size, checksum)
                            verified_blobs.add(checksum)
                        after = os.fstat(file.fileno())
                        require((before.st_size, before.st_mtime_ns, before.st_ctime_ns)
                                == (after.st_size, after.st_mtime_ns, after.st_ctime_ns), "storage_tree_changed")
                    entry.update(size=size, sha256=checksum)
                    append_entry(files, entry)

        try:
            before_root = os.fstat(root)
            walk(root, PurePosixPath("."))
            require(before_root.st_mtime_ns == os.fstat(root).st_mtime_ns, "storage_tree_changed")
        finally:
            os.close(root)
        manifest = {"version": 1, "workspaceId": record["workspaceId"], "instanceKey": record["instanceKey"],
                    "nodeId": self.node_id, "generation": generation, "usedBytes": used,
                    "files": files, "directories": directories}
        checksum = manifest_digest(manifest)
        manifest["sha256"] = checksum
        self.validate_manifest(record, manifest, quota_bytes)
        self.create_bytes(f"{base}/snapshots/{checksum}.json", canonical_json(manifest), MAX_MANIFEST_BYTES)
        self.create_bytes(f"{base}/generations/{generation}.json", canonical_json({"sha256": checksum}), 4096)
        return manifest

    def restore(self, record, data_dir, quota_bytes, manifest=None):
        """Restore a committed manifest through a temporary sibling on the same volume."""
        destination = Path(data_dir)
        require(stat.S_ISDIR(destination.lstat().st_mode) and not any(destination.iterdir()), "storage_restore_target_exists")
        if manifest is None:
            manifest = self.load_manifest(record, quota_bytes)
        else:
            manifest = self.load_manifest(record, quota_bytes, manifest.get("sha256"))
        require(manifest is not None, "storage_snapshot_missing")
        base = self.base_key(record)
        staging = Path(tempfile.mkdtemp(prefix=".cloud-restore-", dir=destination.parent))
        try:
            for entry in sorted(manifest["directories"], key=lambda item: len(PurePosixPath(item["path"]).parts)):
                (staging / entry["path"]).mkdir(mode=0o700)
            for entry in manifest["files"]:
                target = staging / entry["path"]
                with self.backend.read(f"{base}/blobs/{entry['sha256']}") as stream:
                    require(stream is not None, "storage_blob_missing")
                    with target.open("xb") as output:
                        require(bounded_read(stream, entry["size"], output) == (entry["size"], entry["sha256"]),
                                "storage_blob_checksum")
                        output.flush()
                        os.fchown(output.fileno(), *self.owner)
                        os.fchmod(output.fileno(), entry["mode"])
                        os.utime(output.fileno(), ns=(entry["mtimeNs"], entry["mtimeNs"]))
                        os.fsync(output.fileno())
            for entry in sorted(manifest["directories"], key=lambda item: len(PurePosixPath(item["path"]).parts), reverse=True):
                target = staging / entry["path"]
                descriptor = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                try:
                    os.fchown(descriptor, *self.owner)
                    os.fchmod(descriptor, entry["mode"])
                    os.utime(descriptor, ns=(entry["mtimeNs"], entry["mtimeNs"]))
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
            descriptor = os.open(staging, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fchown(descriptor, *self.owner)
                os.fchmod(descriptor, 0o700)
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
            require(stat.S_ISDIR(destination.lstat().st_mode) and not any(destination.iterdir()), "storage_restore_target_exists")
            os.replace(staging, destination)
            parent = os.open(destination.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(parent)
            finally:
                os.close(parent)
            return manifest
        finally:
            if staging.exists():
                shutil.rmtree(staging)
