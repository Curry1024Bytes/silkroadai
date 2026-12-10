#!/usr/bin/env python3
"""Plan or apply conservative COS cleanup while a workspace is safely stopped.

The operator disables global Studio scheduling and stops the owning worker
service before running this command. The worker lock and scheduler policy row
lock are held throughout registry validation, inventory, and each bounded batch.
The normal worker credential never needs listing or deletion permissions.
"""

import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat

from gateway import file_name, instance_key, uuid
from checkpoint import CheckpointStorage, checkpoint_record
from object_store import CosBackend, MAX_MANIFEST_BYTES, SHA256, StorageError, WorkspaceStorage, bounded_read, canonical_json, require
from runtime import Runtime, WorkerError
from worker import load_config, load_private_json

GRACE = timedelta(days=7)
MAX_BATCH = 20
MAX_OBJECTS = 100000
MAX_GENERATIONS = 2000
GENERATION_KEY = re.compile(r"generations/([1-9][0-9]{0,9})\.json\Z")
CHECKPOINT_GENERATION_KEY = re.compile(r"generations/([1-9][0-9]{0,38})\.json\Z")
SNAPSHOT_KEY = re.compile(r"snapshots/([0-9a-f]{64})\.json\Z")
BLOB_KEY = re.compile(r"blobs/([0-9a-f]{64})\Z")


def timestamp(value):
    require(isinstance(value, str), "retention_invalid_timestamp")
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        try:
            dt = parsedate_to_datetime(value)
        except (ValueError, TypeError):
            raise StorageError("retention_invalid_timestamp") from None
    require(dt.tzinfo is not None, "retention_invalid_timestamp")
    return dt.astimezone(timezone.utc).replace(microsecond=0)


def object_entry(key, size, modified, etag):
    require(isinstance(key, str) and isinstance(etag, str) and 1 <= len(etag.strip('"')) <= 128,
            "retention_invalid_inventory")
    try:
        size = int(size)
    except (TypeError, ValueError):
        raise StorageError("retention_invalid_inventory") from None
    require(0 <= size <= 5 * 1024**3, "retention_invalid_inventory")
    return {"key": key, "sizeBytes": size, "lastModified": timestamp(modified).isoformat(),
            "etag": etag.strip('"')}


class CosMaintenanceBackend(CosBackend):
    """Object inventory and single-object deletion using operator credentials."""

    def __init__(self, config):
        super().__init__(config)
        prefix = config.get("prefix")
        require(isinstance(prefix, str) and re.fullmatch(r"[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-]+)*", prefix),
                "retention_invalid_prefix")
        self.authorized_prefix = prefix + "/"

    def ensure_versioning_disabled(self):
        try:
            value = self.client.get_bucket_versioning(Bucket=self.bucket)
        except Exception:
            raise StorageError("retention_versioning_unverified") from None
        require(isinstance(value, dict) and value.get("Status") in (None, ""), "retention_versioning_enabled")

    def inventory(self, prefix):
        require(isinstance(prefix, str) and prefix.startswith(self.authorized_prefix),
                "retention_scope_mismatch")
        values = []
        marker = ""
        while True:
            try:
                # CAM restricts this maintenance identity to the exact managed
                # root prefix. List that scope and filter the workspace locally.
                page = self.client.list_objects(Bucket=self.bucket, Prefix=self.authorized_prefix,
                                                Marker=marker, MaxKeys=1000)
                entries = page.get("Contents", [])
                require(isinstance(entries, list), "retention_invalid_inventory")
                last_key = None
                for row in entries:
                    entry = object_entry(row["Key"], row["Size"], row["LastModified"], row["ETag"])
                    key = entry["key"]
                    require(key.startswith(self.authorized_prefix)
                            and key > marker and (last_key is None or key > last_key),
                            "retention_scope_mismatch")
                    last_key = key
                    if key.startswith(prefix):
                        values.append(entry)
                truncated = page.get("IsTruncated")
                require(truncated in ("true", "false", True, False), "retention_invalid_inventory")
                require(len(values) <= MAX_OBJECTS, "retention_inventory_limit")
                if truncated in ("false", False):
                    return values
                next_marker = page.get("NextMarker", last_key)
                require(last_key is not None and isinstance(next_marker, str) and next_marker == last_key
                        and next_marker > marker
                        and next_marker.startswith(self.authorized_prefix),
                        "retention_invalid_inventory")
                marker = next_marker
            except StorageError:
                raise
            except Exception:
                raise StorageError("retention_list_failed") from None

    def describe(self, key):
        try:
            headers = {name.lower(): value for name, value in self.client.head_object(Bucket=self.bucket, Key=key).items()}
            return object_entry(key, headers["content-length"], headers["last-modified"], headers["etag"])
        except self.service_error as error:
            if error.get_status_code() == 404:
                return None
            raise StorageError("retention_head_failed") from None
        except StorageError:
            raise
        except Exception:
            raise StorageError("retention_head_failed") from None

    def remove(self, key):
        try:
            self.client.delete_object(Bucket=self.bucket, Key=key)
        except Exception:
            raise StorageError("retention_delete_failed") from None


@contextmanager
def locked_registry(dsn, workspace_id):
    """Use the same PostgreSQL row lock used by every scheduler transition."""
    try:
        import psycopg
        from psycopg.rows import dict_row
    except ImportError:
        raise StorageError("retention_postgres_client_missing") from None
    try:
        with psycopg.connect(dsn, connect_timeout=5, row_factory=dict_row) as connection:
            with connection.transaction():
                connection.execute("SET LOCAL lock_timeout = '5s'")
                connection.execute("SET LOCAL statement_timeout = '10s'")
                # Keep this fence even when COS requests are slow. A connection
                # loss causes subsequent checks to fail before any new delete.
                connection.execute("SET LOCAL idle_in_transaction_session_timeout = 0")
                policy = connection.execute("SELECT enabled FROM toonflow_resource_policies WHERE id = 'global' FOR UPDATE").fetchone()
                require(policy is not None and policy["enabled"] is False, "retention_disable_scheduling_first")

                def read():
                    row = connection.execute("""
                        SELECT id::text, node_id::text, instance_key, generation, state, storage_mode,
                               cache_present, object_snapshot, object_stored_bytes, storage_quota_bytes,
                               active_operations, active_tasks, runtime_active_operations, runtime_active_tasks,
                               last_error_code
                        FROM toonflow_workspaces WHERE id = %s::uuid
                    """, (workspace_id,)).fetchone()
                    require(row is not None, "retention_workspace_missing")
                    operations = connection.execute("""
                        SELECT id::text, node_id::text, kind, generation, state,
                               CASE WHEN kind = 'checkpoint' THEN payload END AS payload
                        FROM toonflow_workspace_operations WHERE workspace_id = %s::uuid
                        ORDER BY generation DESC LIMIT %s
                    """, (workspace_id, MAX_GENERATIONS + 1)).fetchall()
                    require(len(operations) <= MAX_GENERATIONS, "retention_generation_limit")
                    return row, operations

                yield read
    except StorageError:
        raise
    except Exception:
        raise StorageError("retention_registry_unavailable") from None


def validate_registry(row, operations, record, node_id):
    require(row["state"] == "stopped" and row["storage_mode"] == "object" and row["cache_present"] is False
            and row["node_id"] == node_id and row["object_snapshot"] and SHA256.fullmatch(row["object_snapshot"])
            and row["last_error_code"] is None, "retention_workspace_not_safe")
    require(all(row[name] == 0 for name in ("active_operations", "active_tasks", "runtime_active_operations",
                                          "runtime_active_tasks")), "retention_workspace_not_safe")
    require(operations and all(op["state"] in ("succeeded", "failed", "cancelled") for op in operations),
            "retention_operation_uncertain")
    latest = operations[0]
    require(latest["kind"] == "stop" and latest["state"] == "succeeded" and latest["generation"] == row["generation"]
            and latest["node_id"] == node_id, "retention_operation_uncertain")
    require(record["workspaceId"] == row["id"] and record["instanceKey"] == row["instance_key"]
            and record["generation"] == row["generation"] and record["operationId"] == latest["id"]
            and record["kind"] == "stop" and record["state"] == "stopped" and record["storageMode"] == "object"
            and record["storageAuthority"] == "committed" and record["objectSnapshot"] == row["object_snapshot"]
            and record["objectStoredBytes"] == row["object_stored_bytes"]
            and record["quotaBytes"] == row["storage_quota_bytes"]
            and record.get("result", {}).get("outcome") == "succeeded"
            and record["result"].get("cachePresent") is False, "retention_journal_mismatch")
    require(0 <= row["object_stored_bytes"] <= row["storage_quota_bytes"], "retention_invalid_quota")


class Retention:
    generation_key = GENERATION_KEY

    def __init__(self, store, record, quota, pin, stop_generations):
        self.store = store
        self.backend = store.backend
        self.record = record
        self.quota = quota
        self.pin = pin
        self.stop_generations = set(stop_generations)
        self.prefix = store.base_key(record) + "/"

    def inventory(self):
        rows = self.backend.inventory(self.prefix)
        values = {}
        require(len(rows) <= MAX_OBJECTS, "retention_inventory_limit")
        for row in rows:
            key = row["key"]
            require(key.startswith(self.prefix) and key not in values, "retention_scope_mismatch")
            relative = key[len(self.prefix):]
            require(any(regex.fullmatch(relative) for regex in (self.generation_key, SNAPSHOT_KEY, BLOB_KEY)),
                    "retention_unknown_object")
            values[key] = row
        return values

    def validate_commit(self, generation, manifest):
        require(manifest["generation"] == generation, "retention_invalid_commit")

    def validate_orphan(self, value, digest):
        manifest = self.store.validate_manifest(self.record, value, self.quota, digest)
        require(manifest["generation"] in self.stop_generations, "retention_unknown_generation")
        return manifest

    def protect_commits(self, committed, manifests):
        require(committed.get(self.record["generation"]) == self.pin, "retention_current_snapshot_missing")
        require(manifests[self.pin]["nodeId"] == self.store.node_id, "retention_current_snapshot_identity")
        protected_generations = set(sorted(committed, reverse=True)[:2])
        protected_digests = {committed[generation] for generation in protected_generations}
        require(self.pin in protected_digests, "retention_current_snapshot_missing")
        return protected_generations, protected_digests

    def plan(self, now, limit=MAX_BATCH, verify_contents=False):
        require(type(limit) is int and 1 <= limit <= MAX_BATCH, "retention_invalid_batch")
        self.backend.ensure_versioning_disabled()
        first = self.inventory()
        cutoff = now - GRACE
        manifests = {}
        committed = {}
        # Listing consistency is not sufficient to establish a protected root.
        # Inspect every historical stop generation directly using PostgreSQL's
        # operation history. A deleted marker can be absent after earlier GC.
        for generation in sorted(self.stop_generations, reverse=True):
            generation_key = self.prefix + f"generations/{generation}.json"
            marker = self.store.get_json(generation_key, 4096)
            if marker is None:
                continue
            require(isinstance(marker, dict) and set(marker) == {"sha256"}
                    and isinstance(marker["sha256"], str) and SHA256.fullmatch(marker["sha256"]),
                    "retention_invalid_commit")
            digest = marker["sha256"]
            manifest = self.store.load_manifest({**self.record, "generation": generation}, self.quota, digest)
            self.validate_commit(generation, manifest)
            committed[generation] = digest
            manifests[digest] = manifest
        protected_generations, protected_digests = self.protect_commits(committed, manifests)
        # Validate all listed metadata. A fresh orphan manifest is retained and
        # protects its referenced blobs as well. No unknown generation can be
        # assigned a retention decision without a known stop operation.
        for key, item in first.items():
            relative = key[len(self.prefix):]
            generation_match = self.generation_key.fullmatch(relative)
            snapshot_match = SNAPSHOT_KEY.fullmatch(relative)
            if generation_match:
                generation = int(generation_match.group(1))
                require(generation in self.stop_generations, "retention_unknown_generation")
                if generation not in committed:
                    raise StorageError("retention_inventory_changed")
                if timestamp(item["lastModified"]) >= cutoff:
                    protected_generations.add(generation)
                    protected_digests.add(committed[generation])
            elif snapshot_match:
                digest = snapshot_match.group(1)
                if digest not in manifests:
                    value = self.store.get_json(key, MAX_MANIFEST_BYTES)
                    require(value is not None, "retention_inventory_changed")
                    manifests[digest] = self.validate_orphan(value, digest)
                if timestamp(item["lastModified"]) >= cutoff:
                    protected_digests.add(digest)
        require(first == self.inventory(), "retention_inventory_changed")
        # Delete markers first, then unreachable manifests, then unreferenced
        # blobs. Each invocation operates in one phase only. An interrupted
        # batch cannot remove any blob still referenced by surviving metadata.
        candidates = []
        phase = "generations"
        for generation, digest in committed.items():
            key = self.prefix + f"generations/{generation}.json"
            row = first.get(key)
            if generation not in protected_generations and digest not in protected_digests and row is not None:
                if timestamp(row["lastModified"]) < cutoff:
                    candidates.append(row)
        if not candidates:
            phase = "snapshots"
            for digest in manifests:
                key = self.prefix + f"snapshots/{digest}.json"
                row = first.get(key)
                if digest not in committed.values() and digest not in protected_digests and row is not None:
                    if timestamp(row["lastModified"]) < cutoff:
                        candidates.append(row)
        if not candidates:
            phase = "blobs"
            # Every surviving manifest, including an orphan inside the grace
            # period, protects every referenced blob. Additionally protect
            # directly fetched committed manifests missing from the list.
            referenced = {entry["sha256"] for manifest in manifests.values() for entry in manifest["files"]}
            for key, row in first.items():
                match = BLOB_KEY.fullmatch(key[len(self.prefix):])
                if match and match.group(1) not in referenced and timestamp(row["lastModified"]) < cutoff:
                    candidates.append(row)
        # Current and retained previous snapshots must still be readable before
        # any deletion, including their content-addressed data.
        checked = {}
        for digest in protected_digests:
            for entry in manifests[digest]["files"]:
                checksum = entry["sha256"]
                if checksum in checked:
                    require(checked[checksum] == entry["size"], "retention_protected_blob_size")
                    continue
                key = self.prefix + "blobs/" + checksum
                head = self.backend.describe(key)
                require(head is not None and head["sizeBytes"] == entry["size"], "retention_protected_blob_missing")
                if verify_contents:
                    with self.backend.read(key) as stream:
                        require(stream is not None and bounded_read(stream, entry["size"]) == (entry["size"], checksum),
                                "retention_protected_blob_checksum")
                checked[checksum] = entry["size"]
        candidates = sorted(candidates, key=lambda row: row["key"])[:limit]
        plan = {"workspaceId": self.record["workspaceId"], "generation": self.record["generation"],
                "snapshot": self.pin, "phase": phase, "protectedSnapshots": sorted(protected_digests),
                "inventoryObjects": len(first), "inventoryBytes": sum(row["sizeBytes"] for row in first.values()),
                "inventorySha256": hashlib.sha256(canonical_json(sorted(first.values(), key=lambda row: row["key"]))).hexdigest(),
                "objects": candidates, "candidateBytes": sum(row["sizeBytes"] for row in candidates)}
        plan["planSha256"] = hashlib.sha256(canonical_json(plan)).hexdigest()
        return plan

    def apply(self, expected_plan, now, revalidate, receipt):
        require(isinstance(expected_plan, dict) and len(expected_plan.get("objects", [])) <= MAX_BATCH,
                "retention_invalid_plan")
        revalidate()
        current = self.plan(now, max(1, len(expected_plan["objects"])), verify_contents=True)
        require(current == expected_plan, "retention_plan_changed")
        for item in current["objects"]:
            revalidate()
            key = item["key"]
            require(key.startswith(self.prefix) and self.backend.describe(key) == item, "retention_object_changed")
            # Delete results are reconciled by an authoritative direct read.
            self.backend.remove(key)
            with self.backend.read(key) as data:
                require(data is None, "retention_delete_unconfirmed")
            receipt({"key": key, "sizeBytes": item["sizeBytes"], "etag": item["etag"],
                     "deletedAt": datetime.now(timezone.utc).isoformat()})
        return len(current["objects"])


class CheckpointRetention(Retention):
    """Retain the latest two successful save receipts and recent objects."""

    generation_key = CHECKPOINT_GENERATION_KEY

    def __init__(self, store, record, quota, operations):
        self.operations = {}
        successful = []
        for operation in sorted(operations, key=lambda op: op["generation"], reverse=True):
            if operation["kind"] != "checkpoint":
                continue
            checkpoint = checkpoint_record(record, operation["id"])["generation"]
            require(checkpoint not in self.operations and operation["state"] in ("succeeded", "failed", "cancelled"),
                    "retention_operation_uncertain")
            self.operations[checkpoint] = operation
            if operation["state"] == "succeeded":
                payload = operation["payload"]
                require(isinstance(payload, dict) and payload.get("checkpointId") == operation["id"]
                        and isinstance(payload.get("checkpointSha256"), str)
                        and SHA256.fullmatch(payload["checkpointSha256"]), "retention_invalid_checkpoint_receipt")
                successful.append(checkpoint)
        self.retained = successful[:2]
        pin = self.operations[self.retained[0]]["payload"]["checkpointSha256"] if self.retained else None
        super().__init__(CheckpointStorage(store)._storage, record, quota, pin, self.operations)

    def validate_commit(self, generation, manifest):
        super().validate_commit(generation, manifest)
        operation = self.operations[generation]
        require(manifest["nodeId"] == operation["node_id"], "retention_invalid_checkpoint_receipt")
        if operation["state"] == "succeeded":
            require(manifest["sha256"] == operation["payload"]["checkpointSha256"],
                    "retention_invalid_checkpoint_receipt")

    def validate_orphan(self, value, digest):
        require(isinstance(value, dict) and type(value.get("generation")) is int
                and value["generation"] in self.operations, "retention_unknown_generation")
        generation = value["generation"]
        manifest = self.store.validate_manifest({**self.record, "generation": generation}, value, self.quota, digest)
        # A failed capture or a conflicting partial upload may have produced an
        # additional manifest. Keep it during the grace period, and only remove
        # its blobs after the manifest itself has been deleted.
        require(manifest["nodeId"] == self.operations[generation]["node_id"], "retention_invalid_checkpoint_receipt")
        return manifest

    def protect_commits(self, committed, manifests):
        retained = set(self.retained)
        for generation in retained:
            require(committed.get(generation) == self.operations[generation]["payload"]["checkpointSha256"],
                    "retention_checkpoint_missing")
        # A prior batch may have removed an old marker before its manifest.
        # Directly check the known receipt even if the listing omits the object.
        for generation, operation in self.operations.items():
            if operation["state"] != "succeeded" or generation in committed:
                continue
            digest = operation["payload"]["checkpointSha256"]
            value = self.store.get_json(self.prefix + f"snapshots/{digest}.json", MAX_MANIFEST_BYTES)
            if value is not None:
                manifest = self.validate_orphan(value, digest)
                self.validate_commit(generation, manifest)
                manifests[digest] = manifest
        return retained, {committed[generation] for generation in retained}

    def plan(self, now, limit=MAX_BATCH, verify_contents=False):
        plan = super().plan(now, limit, verify_contents)
        plan.pop("planSha256")
        plan["namespace"] = "checkpoints"
        plan["retainedCheckpointIds"] = [self.operations[generation]["id"] for generation in self.retained]
        plan["planSha256"] = hashlib.sha256(canonical_json(plan)).hexdigest()
        return plan


@contextmanager
def receipt_writer(path):
    # The journal contains no customer filenames or credentials. Each receipt
    # is durable before moving to the next deletion.
    descriptor = os.open(file_name(path), os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(descriptor, "ab", buffering=0) as file:
        info = os.fstat(file.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_mode & 0o777 == 0o600,
                "retention_unsafe_receipts")

        def append(value):
            file.write(canonical_json(value) + b"\n")
            os.fsync(file.fileno())

        yield append


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, help="Owning worker configuration")
    parser.add_argument("--registry-config", required=True, help="Root-private JSON containing dsn")
    parser.add_argument("--maintenance-credentials", required=True, help="Separate COS maintenance credential JSON")
    parser.add_argument("--workspace", required=True, help="Registered workspace UUID")
    parser.add_argument("--plan", required=True, help="Root-private approved plan JSON path")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--checkpoints", action="store_true", help="Clean independent live-save checkpoint storage")
    parser.add_argument("--receipts", help="Root-private JSONL deletion receipts; required with --apply")
    args = parser.parse_args()
    os.umask(0o077)
    require(os.geteuid() == 0 and (not args.apply or args.receipts), "retention_root_required")
    workspace_id = uuid(args.workspace)
    config, token = load_config(args.config)
    storage_config = config.get("objectStorage")
    require(isinstance(storage_config, dict) and storage_config["provider"] == "cos", "retention_storage_unavailable")
    require(file_name(args.maintenance_credentials) != storage_config["credentialsFile"], "retention_separate_credentials")
    db = load_private_json(file_name(args.registry_config), 65536)
    require(set(db) == {"dsn"} and isinstance(db["dsn"], str), "retention_invalid_registry_config")
    state_root = Path(file_name(config["stateRoot"]))
    require(state_root.exists(), "retention_worker_journal_missing")
    with (state_root / "worker.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        records = load_private_json(state_root / "workspaces.json", 16 * 1024 * 1024)
        runtime = Runtime(config, token, records)
        with locked_registry(db["dsn"], workspace_id) as read_registry:
            row, operations = read_registry()
            key = instance_key(row["instance_key"])
            record = records[key]
            initial = (row, operations)

            def revalidate():
                require(read_registry() == initial, "retention_registry_changed")
                validate_registry(row, operations, record, config["nodeId"])
                require(not runtime.running(record) and not runtime.mounted(record) and not runtime.volume(record).exists(),
                        "retention_workspace_cache_present")

            revalidate()
            backend = CosMaintenanceBackend({**storage_config, "credentialsFile": args.maintenance_credentials})
            store = WorkspaceStorage(backend, storage_config["prefix"], config["nodeId"])
            if args.checkpoints:
                retention = CheckpointRetention(store, record, row["storage_quota_bytes"], operations)
            else:
                retention = Retention(store, record, row["storage_quota_bytes"], row["object_snapshot"],
                                      [op["generation"] for op in operations if op["kind"] == "stop"])
            now = datetime.now(timezone.utc)
            if args.apply:
                plan = load_private_json(file_name(args.plan), 1024 * 1024)
                with receipt_writer(args.receipts) as receipt:
                    count = retention.apply(plan, now, revalidate, receipt)
                print(json.dumps({"deletedObjects": count}))
            else:
                plan = retention.plan(now)
                # Refuse to overwrite the previous plan. Every new phase needs
                # a newly reviewed, exact plan.
                descriptor = os.open(file_name(args.plan), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                with os.fdopen(descriptor, "wb") as file:
                    file.write(canonical_json(plan) + b"\n")
                    file.flush()
                    os.fsync(file.fileno())
                print(json.dumps({"planSha256": plan["planSha256"], "phase": plan["phase"],
                                  "candidateObjects": len(plan["objects"]), "candidateBytes": plan["candidateBytes"],
                                  "inventoryBytes": plan["inventoryBytes"]}))


if __name__ == "__main__":
    try:
        main()
    except StorageError as error:
        raise SystemExit(str(error)) from None
    except (OSError, WorkerError, ValueError, KeyError, TypeError):
        raise SystemExit("retention_maintenance_failed") from None
