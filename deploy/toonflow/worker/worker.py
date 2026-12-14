#!/usr/bin/env python3
"""Poll the LLmRoute private control plane and reconcile local workspaces."""

import argparse
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
import fcntl
import json
import os
import re
import signal
import ssl
import stat
import subprocess
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, HTTPSHandler, ProxyHandler, Request, build_opener

from gateway import instance_key, uuid, file_name, https_origin, render
from runtime import Runtime, WorkerError, CheckpointRetry, CheckpointRecoveryPending, atomic_write, byte_count, integer, read_regular, private_directory, now_iso, require
from object_store import StorageError


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


class ControlPlane:
    def __init__(self, config, secret):
        self.prefix = https_origin(config["portalOrigin"]) + "/api/internal/toonflow/node/" + uuid(config["nodeId"]) + "/"
        self.secret = secret
        context = ssl.create_default_context(cafile=config["portalCA"])
        context.load_cert_chain(config["portalClientCertificate"], config["portalClientPrivateKey"])
        self.opener = build_opener(ProxyHandler({}), HTTPSHandler(context=context), NoRedirect())

    def post(self, endpoint, body):
        require(endpoint in ("poll", "complete"), "invalid_endpoint")
        payload = json.dumps(body).encode()
        require(len(payload) <= 256 * 1024, "report_too_large")
        request = Request(self.prefix + endpoint, data=payload, headers={
            "Content-Type": "application/json", "Authorization": "Bearer " + self.secret,
        }, method="POST")
        with self.opener.open(request, timeout=20) as response:
            raw = response.read(256 * 1024 + 1)
            require(len(raw) <= 256 * 1024, "control_response_too_large")
            return json.loads(raw)


def load_private_json(path, limit):
    info = Path(path).lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o077, "unsafe_configuration")
    return json.loads(read_regular(path, limit))


def load_config(path):
    config = load_private_json(path, 65536)
    token_path = file_name(config["nodeTokenFile"])
    info = Path(token_path).lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o077, "unsafe_node_token")
    token = read_regular(token_path, 256).decode().strip()
    require(re.fullmatch(r"[A-Za-z0-9_-]{43}", token), "invalid_node_token")
    # Validate all local and network configuration before changing host state.
    render(config, token, [])
    file_name(config["stateRoot"])
    file_name(config["nginxGeneratedConfig"])
    integer(config["maxCpuMillis"], 100)
    integer(config["maxRunning"], 0, 500)
    if config["maxRunning"] == 0:
        require(config.get("computeCgroup") == "toonflow.slice", "compute_slice_required")
    integer(config.get("hostCpuReserveMillis", 2000), 0)
    byte_count(config.get("hostMemoryReserveBytes", str(4 * 1024 * 1024 * 1024)))
    byte_count(config["maxMemoryBytes"], 128 * 1024 * 1024)
    byte_count(config["maxQuotaBytes"], 128 * 1024 * 1024)
    byte_count(config["diskReserveBytes"])
    integer(config.get("pollSeconds", 5), 1, 60)
    require(type(config.get("liveCheckpoints", False)) is bool, "invalid_live_checkpoint_config")
    return config, token


class Worker:
    def __init__(self, runtime, control, records, save, poll_seconds=5):
        self.runtime = runtime
        self.control = control
        self.records = records
        self.save = save
        self.runtime.persist = save
        self.poll_seconds = poll_seconds
        self.object_budget_warning = None

    def budget_report(self):
        if self.runtime.storage_mode() != "object":
            return {}
        status = self.runtime.storage.budget_status()
        warning = status["warning"]
        if warning != self.object_budget_warning:
            print("Object storage budget warning" if warning else "Object storage budget within threshold", flush=True)
            self.object_budget_warning = warning
        return {"objectBudget": status}

    def validate_operation(self, op):
        require(isinstance(op, dict) and isinstance(op.get("payload"), dict), "invalid_operation")
        uuid(op["id"])
        uuid(op["workspaceId"])
        key = instance_key(op["instanceKey"])
        integer(op["generation"], 1)
        require(re.fullmatch(r"[A-Za-z0-9_-]{43}", op["claimToken"]), "invalid_claim")
        require(op["kind"] in ("start", "stop", "inspect", "resize", "backup", "restore", "checkpoint"), "invalid_operation_kind")
        if key.startswith("w"):
            require(key == "w" + op["workspaceId"].replace("-", ""), "workspace_identity_mismatch")
        fields = {
            "start": {"quotaBytes", "cpuMillis", "memoryBytes", "diskReserveBytes"},
            "stop": set(), "inspect": set(), "checkpoint": set(), "resize": {"quotaBytes", "diskReserveBytes"},
            "backup": set(), "restore": {"backupId", "backupSha256", "quotaBytes", "cpuMillis", "memoryBytes", "diskReserveBytes"},
        }
        payload = op["payload"]
        required = fields[op["kind"]]
        optional = {"storageMode", "objectSnapshot"} if op["kind"] in ("start", "restore") else set()
        if op["kind"] == "start":
            optional.add("allowInitialize")
        require(required <= set(payload) <= required | optional, "invalid_operation_payload")
        mode = payload.get("storageMode", "local")
        require(mode in ("local", "object"), "invalid_storage_mode")
        if mode == "object":
            if "objectSnapshot" in payload:
                require(isinstance(payload["objectSnapshot"], str)
                        and re.fullmatch(r"[a-f0-9]{64}", payload["objectSnapshot"]), "invalid_object_snapshot")
            if "allowInitialize" in payload:
                require(type(payload["allowInitialize"]) is bool and not (
                    payload["allowInitialize"] and "objectSnapshot" in payload), "invalid_storage_initialization")
        else:
            require(not ({"objectSnapshot", "allowInitialize"} & set(payload)), "invalid_operation_payload")

    def checkpoint_captured(self, result):
        if self.control is None:
            return
        try:
            response = self.control.post("complete", {**result, "outcome": "captured"})
            if response.get("accepted") is not True:
                raise CheckpointRetry("checkpoint_progress_failed")
        except (URLError, OSError, ValueError, TypeError, AttributeError):
            raise CheckpointRetry("checkpoint_progress_failed") from None

    def execute(self, op):
        self.validate_operation(op)
        key = op["instanceKey"]
        previous = self.records.get(key)
        result = {"id": op["id"], "generation": op["generation"], "claimToken": op["claimToken"]}
        if previous and previous["workspaceId"] != op["workspaceId"]:
            return {**result, "outcome": "failed", "errorCode": "workspace_identity_mismatch"}
        if previous and previous["generation"] > op["generation"]:
            return {**result, "outcome": "failed", "errorCode": "stale_operation"}
        if previous and previous["generation"] == op["generation"]:
            if previous["operationId"] != op["id"] or previous["kind"] != op["kind"] or previous["payload"] != op["payload"]:
                return {**result, "outcome": "failed", "errorCode": "stale_operation"}
            if previous.get("result"):
                if op["kind"] == "checkpoint" and isinstance(self.runtime, Runtime):
                    # A prior journal write may have failed in this process.
                    self.save()
                    self.runtime.cleanup_checkpoint(op["id"])
                return {**result, **previous["result"]}
        if previous is None and op["kind"] not in ("start", "restore"):
            return {**result, "outcome": "failed", "errorCode": "workspace_not_registered"}
        record = previous or {
            "workspaceId": op["workspaceId"], "instanceKey": key, "state": "stopped",
            "quotaBytes": 0, "cpuMillis": 0, "memoryBytes": 0, "storageUsedBytes": 0, "lastActivityAt": now_iso(),
        }
        if previous and previous["generation"] != op["generation"]:
            if previous["kind"] == "checkpoint" and previous.get("result") and isinstance(self.runtime, Runtime):
                self.runtime.cleanup_checkpoint(previous["operationId"])
            record.pop("checkpointFailures", None)
            record.pop("checkpointFailureCode", None)
            record.pop("checkpointCaptured", None)
        record.update(generation=op["generation"], operationId=op["id"], kind=op["kind"], payload=op["payload"], result=None)
        # The operation and its parameters are durable before invoking host operations.
        self.records[key] = record
        self.save()
        if op["kind"] == "checkpoint":
            self.runtime.checkpoint_captured = lambda: self.checkpoint_captured(result)
        try:
            method = getattr(self.runtime, op["kind"])
            while True:
                if op["kind"] == "checkpoint" and record.get("checkpointFailures", 0) >= 3:
                    raise WorkerError(record.get("checkpointFailureCode", "checkpoint_storage_failed"))
                try:
                    details = method(record, op["payload"])
                    break
                except CheckpointRetry as error:
                    failures = record.get("checkpointFailures", 0) + 1
                    record["checkpointFailures"] = failures
                    record["checkpointFailureCode"] = str(error)
                    self.save()
                    if failures >= 3:
                        raise WorkerError(str(error)) from None
                    time.sleep(failures)
            record["storageUsedBytes"] = self.runtime.used(record)
            outcome = {"outcome": "succeeded", "storageUsedBytes": str(record["storageUsedBytes"]), **details}
        except CheckpointRecoveryPending:
            # An unknown helper state must keep the generation pinned. Once
            # the lease expires the scheduler will claim the same operation.
            raise
        except WorkerError as error:
            if str(error) != "workspace_busy" and op["kind"] != "checkpoint":
                record["state"] = "failed"
            outcome = {"outcome": "failed", "errorCode": str(error)}
        except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, StorageError):
            if op["kind"] != "checkpoint":
                record["state"] = "failed"
            outcome = {"outcome": "failed", "errorCode": "node_operation_failed"}
        finally:
            if op["kind"] == "checkpoint":
                self.runtime.checkpoint_captured = None
        if isinstance(self.runtime, Runtime):
            outcome.update(self.runtime.storage_report(record))
        record["lastActivityAt"] = now_iso()
        record["result"] = outcome
        self.save()
        if op["kind"] == "checkpoint" and isinstance(self.runtime, Runtime):
            self.runtime.cleanup_checkpoint(op["id"])
        return {**result, **outcome}

    def report(self):
        reports = []
        keys = set()
        for key, record in self.records.items():
            item = self.runtime.report(record)
            reports.append(item)
            if item["state"] == "ready":
                keys.add(key)
            record["storageUsedBytes"] = int(item["storageUsedBytes"])
            record["lastActivityAt"] = item["lastActivityAt"]
        self.runtime.sync_gateway(keys)
        self.save()
        if isinstance(self.runtime, Runtime):
            # A completed operation may be replayed after a process crash or a
            # temporary staging cleanup failure. Its result is now durable.
            for record in self.records.values():
                if record.get("kind") == "checkpoint" and record.get("result"):
                    self.runtime.cleanup_checkpoint(record["operationId"])
        cpu, memory, _, _ = self.runtime.capacity()
        disk = os.statvfs(self.runtime.root)
        return {"cpuMillis": cpu, "memoryBytes": str(memory), "diskBytes": str(disk.f_bavail * disk.f_frsize),
                "imageRevision": self.runtime.revision, "storageMode": self.runtime.storage_mode(), "workspaces": reports,
                **({"capacityMode": "dynamic"} if self.dynamic_capacity() else {}),
                **self.budget_report()}

    def dynamic_capacity(self):
        return getattr(self.runtime, "config", {}).get("maxRunning") == 0

    def step(self):
        response = self.control.post("poll", self.report())
        operation = response["operation"]
        if operation is None:
            return
        self.validate_operation(operation)
        # Long host operations can exceed one heartbeat interval. Report the
        # unaffected workspaces without touching the journal or gateway while
        # the operation owns the mutable runtime state.
        unaffected = [dict(record) for key, record in self.records.items() if key != operation["instanceKey"]]
        with ThreadPoolExecutor(max_workers=1) as executor:
            future = executor.submit(self.execute, operation)
            while True:
                try:
                    completion = future.result(timeout=self.poll_seconds)
                    break
                except FutureTimeout:
                    reports = []
                    for record in unaffected:
                        try:
                            reports.append(self.runtime.report(record))
                        except (OSError, WorkerError, subprocess.SubprocessError, ValueError, TypeError, KeyError):
                            continue
                    try:
                        self.control.post("poll", {
                            "busy": True,
                            "cpuMillis": 0, "memoryBytes": "0", "diskBytes": "0",
                            "imageRevision": self.runtime.revision, "storageMode": self.runtime.storage_mode(),
                            **({"capacityMode": "dynamic"} if self.dynamic_capacity() else {}),
                            "workspaces": reports, **self.budget_report(),
                        })
                    except (URLError, WorkerError, OSError, ValueError, StorageError):
                        print("Worker operation heartbeat unavailable", flush=True)
        result = self.control.post("complete", completion)
        require(result.get("accepted") is True, "completion_not_accepted")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True)
    args = parser.parse_args()
    os.umask(0o077)
    require(os.geteuid() == 0, "root_worker_required")
    config, token = load_config(args.config)
    require(not config.get("sharedRuntime"), "dedicated_worker_required")
    state_root = Path(config["stateRoot"])
    private_directory(state_root)
    with (state_root / "worker.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        journal = state_root / "workspaces.json"
        records = load_private_json(journal, 16 * 1024 * 1024) if journal.exists() else {}
        require(isinstance(records, dict) and len(records) <= 500, "invalid_journal")
        for key, record in records.items():
            require(instance_key(key) == record["instanceKey"], "invalid_journal")
            uuid(record["workspaceId"])
        runtime = Runtime(config, token, records)
        control = ControlPlane(config, token)
        worker = Worker(runtime, control, records, lambda: atomic_write(journal, json.dumps(records).encode()), config.get("pollSeconds", 5))
        stopping = False
        def stop(_signal, _frame):
            nonlocal stopping
            stopping = True
        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGINT, stop)
        while not stopping:
            try:
                worker.step()
            except HTTPError as error:
                print(f"Worker control HTTP {error.code}", flush=True)
            except (URLError, WorkerError, OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, StorageError):
                print("Worker operation or control connection unavailable", flush=True)
            time.sleep(config.get("pollSeconds", 5))


if __name__ == "__main__":
    main()
