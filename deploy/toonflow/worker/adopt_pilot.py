#!/usr/bin/env python3
"""Prepare a verified, stopped legacy pilot volume before Portal registration."""

import argparse
import fcntl
import hashlib
import os
from pathlib import Path, PurePosixPath
import re
import stat
import tarfile
from uuid import uuid4

from gateway import instance_key
from runtime import Runtime, WorkerError, MIB, byte_count, digest, private_directory, require, run
from worker import load_config, load_private_json


def archive_members(archive, quota):
    entries = {}
    total = 0
    for member in archive:
        path = PurePosixPath(member.name)
        require(path.parts and path.parts[0] == "data" and ".." not in path.parts
                and path.as_posix() == member.name.rstrip("/")
                and (member.isdir() or member.isreg()) and member.uid == 1000 and member.gid == 1000,
                "invalid_pilot_archive_entry")
        require(path not in entries, "duplicate_pilot_archive_entry")
        entries[path] = member
        total += member.size
        require(total <= quota and len(entries) <= 100000, "pilot_archive_too_large")
    require(PurePosixPath("data") in entries and entries[PurePosixPath("data")].isdir(), "pilot_data_directory_missing")
    for path in entries:
        if path != PurePosixPath("data"):
            require(path.parent in entries and entries[path.parent].isdir(), "pilot_archive_parent_missing")
    return entries


def restore_or_verify(archive, entries, directory, restore):
    files = 0
    written = 0
    for path, member in sorted(entries.items(), key=lambda item: len(item[0].parts)):
        target = directory.joinpath(*path.parts)
        if member.isdir():
            if restore:
                target.mkdir(exist_ok=True)
                os.chown(target, 1000, 1000)
                os.chmod(target, member.mode & 0o777)
            require(stat.S_ISDIR(target.lstat().st_mode), "pilot_directory_mismatch")
            continue
        checksum = hashlib.sha256()
        with archive.extractfile(member) as source:
            if restore:
                with target.open("xb") as output:
                    while chunk := source.read(4 * MIB):
                        checksum.update(chunk)
                        output.write(chunk)
                os.chown(target, 1000, 1000)
                os.chmod(target, member.mode & 0o777)
                os.utime(target, (member.mtime, member.mtime))
            else:
                while chunk := source.read(4 * MIB):
                    checksum.update(chunk)
        require(stat.S_ISREG(target.lstat().st_mode) and digest(target) == checksum.hexdigest(), "pilot_file_mismatch")
        files += 1
        written += member.size
    actual = {PurePosixPath("data")}
    for root, dirs, names in os.walk(directory / "data", followlinks=False):
        for name in dirs + names:
            actual.add(PurePosixPath((Path(root) / name).relative_to(directory).as_posix()))
    require(actual == set(entries), "pilot_file_list_mismatch")
    return files, written


def adopt(runtime, manifest, archive_path):
    key = instance_key(manifest["instance_key"])
    require(key.startswith(("u", "t")) and manifest["state"] == "stopped"
            and manifest["node_id"] == runtime.config["nodeId"], "invalid_pilot_manifest")
    quota = byte_count(manifest["storage_quota_bytes"], 128 * MIB, byte_count(runtime.config["maxQuotaBytes"]))
    expected = manifest["backup_sha256"]
    require(re.fullmatch(r"[a-f0-9]{64}", expected), "invalid_pilot_digest")
    record = {"instanceKey": key}
    require(not runtime.running(record) and not runtime.mounted(record), "pilot_must_be_stopped")
    descriptor = os.open(archive_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as file:
        info = os.fstat(file.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o077, "unsafe_pilot_archive")
        checksum = hashlib.sha256()
        while chunk := file.read(4 * MIB):
            checksum.update(chunk)
        require(checksum.hexdigest() == expected, "pilot_archive_checksum_mismatch")
        file.seek(0)
        with tarfile.open(fileobj=file, mode="r:*") as archive:
            entries = archive_members(archive, quota)
            existing = runtime.volume(record).exists()
            staging = record if existing else {"instanceKey": "w" + uuid4().hex}
            if not existing:
                require(not runtime.volume(staging).exists() and not runtime.directory(staging).exists()
                        and not runtime.running(staging), "pilot_staging_conflict")
                require(not runtime.directory(record).exists() or not any(runtime.directory(record).iterdir()),
                        "unregistered_pilot_storage")
            try:
                try:
                    if existing:
                        require(runtime.image_file(runtime.volume(record)).st_size == quota // 4096 * 4096, "pilot_volume_size_mismatch")
                    runtime.ensure_mount(staging, quota, 0)
                    files, written = restore_or_verify(archive, entries, runtime.directory(staging), not existing)
                    current = os.fstat(file.fileno())
                    require((current.st_size, current.st_mtime_ns, current.st_ctime_ns)
                            == (info.st_size, info.st_mtime_ns, info.st_ctime_ns), "pilot_archive_changed")
                    if not existing:
                        os.sync()
                finally:
                    if runtime.mounted(staging):
                        run("umount", str(runtime.directory(staging)))
                if not existing:
                    # No legacy volume is published until the complete ext4 image
                    # has been verified and cleanly unmounted.
                    os.replace(runtime.volume(staging), runtime.volume(record))
                    parent = os.open(runtime.volume(record).parent, os.O_RDONLY | os.O_DIRECTORY)
                    try:
                        os.fsync(parent)
                    finally:
                        os.close(parent)
            finally:
                if not existing and not runtime.mounted(staging):
                    runtime.volume(staging).unlink(missing_ok=True)
                    runtime.volume(staging).with_suffix(".partial").unlink(missing_ok=True)
                    if runtime.directory(staging).exists():
                        runtime.directory(staging).rmdir()
    return {"files": files, "bytes": written, "verified_existing": existing}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--archive", required=True)
    args = parser.parse_args()
    os.umask(0o077)
    require(os.geteuid() == 0, "root_worker_required")
    config, token = load_config(args.config)
    manifest = load_private_json(args.manifest, 1024 * 1024)
    state_root = Path(config["stateRoot"])
    private_directory(state_root)
    with (state_root / "worker.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        runtime = Runtime(config, token, {})
        result = adopt(runtime, manifest, args.archive)
        print("Pilot archive verified:", result)


if __name__ == "__main__":
    try:
        main()
    except (OSError, WorkerError, ValueError, KeyError, tarfile.TarError):
        raise SystemExit("Pilot volume adoption failed; inspect stopped staging volumes and operator configuration.")
