#!/usr/bin/env python3
"""Capture the VPS release backup, verify the Mac copy, then rotate old bundles."""

import fcntl
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4


VPS_ROOT = Path("/data/llmroute-deploy-backups")
LOGO_ROOT = Path("/data/llmroute/partner-logos")
MAC_ROOT = Path.home() / "Backups/LLmRoute/deploy-backups"
SSH_HOST = "llmroute-new"
SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=15", "-o", "ClearAllForwardings=yes"]
BUNDLE_ID = re.compile(r"release-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}")
RELEASE_NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}")
SERVICES = ("silkroadai-portal", "silkroadai-portal-db", "new-api", "postgres", "redis")
DATABASES = {"portal": "silkroadai-portal-db", "new-api": "postgres"}
CONFIG_PATHS = (
    "opt/silkroadai-portal/.env",
    "opt/silkroadai-portal/docker-compose.prod.yml",
    "opt/silkroadai-portal/compose.recovery.yml",
    "opt/silkroadai-portal/deploy/runtime/newapi-pricing",
    "opt/new-api/.env",
    "opt/new-api/docker-compose.yml",
    "opt/new-api/compose.recovery.yml",
    "opt/new-api/data",
    "etc/nginx",
    "etc/fstab",
)
FILES = (
    "portal.dump", "portal-roles.sql", "new-api.dump", "new-api-roles.sql",
    "runtime.tar.gz", "images.tar.gz", "release.json",
)


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def private_dir(path, *, create=False):
    if create:
        path.mkdir(mode=0o700, exist_ok=True)
    if path.is_symlink() or not path.is_dir() or path.stat().st_mode & 0o077:
        raise ValueError(f"Expected a private directory: {path}")


@contextmanager
def locked(root):
    private_dir(root, create=True)
    with (root / ".lock").open("ab") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def manifest(bundle):
    lines = []
    for name in FILES:
        path = bundle / name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Missing backup file: {name}")
        status = path.stat()
        if not status.st_size or status.st_mode & 0o077:
            raise ValueError(f"Empty or non-private backup file: {name}")
        lines.append(f"{sha256(path)}  {name}\n")
    return "".join(lines)


def verify(bundle):
    private_dir(bundle)
    checksums = bundle / "SHA256SUMS"
    if checksums.is_symlink() or not checksums.is_file() or checksums.stat().st_mode & 0o077:
        raise ValueError("Missing or non-private checksum manifest")
    if checksums.read_text() != manifest(bundle):
        raise ValueError("Backup checksums did not match")
    return sha256(checksums)


def rotate(root, keep):
    for entry in root.iterdir():
        # The managed directory is private. Only completed bundles older than
        # this verified generation are eligible for removal.
        if BUNDLE_ID.fullmatch(entry.name) and entry.name < keep:
            if not entry.is_symlink() and (entry / "SHA256SUMS").is_file():
                shutil.rmtree(entry)


def image_state():
    records = run(
        "docker", "inspect", "-f",
        '{{.Name}} {{.Config.Image}} {{.Image}} {{.State.StartedAt}} {{.State.Running}} '
        '{{json (index .Config.Labels "com.docker.compose.project.config_files")}}',
        *SERVICES, stdout=subprocess.PIPE, text=True,
    ).stdout.splitlines()
    images = {}
    for record in records:
        name, ref, digest, started, running, config_files = record.split(maxsplit=5)
        if running != "true":
            raise ValueError(f"Production service is not running: {name}")
        compose_files = json.loads(config_files)
        images[name.lstrip("/")] = {
            "reference": ref,
            "id": digest,
            "started_at": started,
            "compose_files": compose_files.split(",") if compose_files else [],
        }
    if set(images) != set(SERVICES):
        raise ValueError("Production service inventory does not match")
    return images


def runtime_paths(images):
    paths = dict.fromkeys(CONFIG_PATHS)
    # The first pre-deployment backup predates the logo mount.
    if LOGO_ROOT.exists() or LOGO_ROOT.is_symlink():
        if not LOGO_ROOT.is_dir() or LOGO_ROOT.resolve() != LOGO_ROOT:
            raise ValueError("Expected the partner logo directory")
        paths[str(LOGO_ROOT.relative_to("/"))] = None
    for service in ("silkroadai-portal", "new-api"):
        files = images[service]["compose_files"]
        if not files:
            raise ValueError(f"No active Compose configuration found for {service}")
        for file in files:
            path = Path(file)
            if not path.is_absolute() or ".." in path.parts or not path.is_file():
                raise ValueError(f"Expected a readable Compose file for {service}: {file}")
            paths[str(path.relative_to("/"))] = None
    return tuple(paths)


def capture_database(bundle, name, container):
    login = 'export PGPASSWORD="$POSTGRES_PASSWORD"; '
    with (bundle / f"{name}.dump").open("wb") as output:
        run(
            "docker", "exec", container, "sh", "-ec",
            login + 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
            stdout=output,
        )
    with (bundle / f"{name}.dump").open("rb") as dump:
        run("docker", "exec", "-i", container, "pg_restore", "--list",
            stdin=dump, stdout=subprocess.DEVNULL)
    with (bundle / f"{name}-roles.sql").open("wb") as output:
        run(
            "docker", "exec", container, "sh", "-ec",
            login + 'exec pg_dumpall --globals-only -U "$POSTGRES_USER"',
            stdout=output,
        )


def capture_images(bundle, images):
    ids = sorted({record["id"] for record in images.values()})
    with (bundle / "images.tar.gz").open("wb") as output:
        with subprocess.Popen(["docker", "image", "save", *ids], stdout=subprocess.PIPE) as save:
            try:
                run("gzip", "-1", stdin=save.stdout, stdout=output)
            finally:
                save.stdout.close()
            if save.wait() != 0:
                raise ValueError("Docker image export failed")
    run("tar", "-xOzf", str(bundle / "images.tar.gz"), "manifest.json",
        stdout=subprocess.DEVNULL)


def capture(root, name, release):
    with locked(root), tempfile.TemporaryDirectory(prefix=".pending-", dir=root) as pending:
        bundle = Path(pending) / name
        private_dir(bundle, create=True)
        images = image_state()
        paths = runtime_paths(images)
        created_at = datetime.now(timezone.utc).isoformat()
        for database, container in DATABASES.items():
            capture_database(bundle, database, container)
        run("tar", "-chzf", str(bundle / "runtime.tar.gz"), "-C", "/", *paths)
        run("tar", "-tzf", str(bundle / "runtime.tar.gz"), stdout=subprocess.DEVNULL)
        capture_images(bundle, images)
        if images != image_state():
            raise ValueError("Production services changed during backup")
        metadata = {"id": name, "release": release, "created_at": created_at, "images": images}
        (bundle / "release.json").write_text(json.dumps(metadata, indent=2) + "\n")
        (bundle / "SHA256SUMS").write_text(manifest(bundle))
        bundle.rename(root / name)


def remote(action, name, value):
    command = f"python3 - {action} {name} {value}"
    run("ssh", *SSH_OPTIONS, SSH_HOST, command, input=Path(__file__).read_bytes())


def backup_from_mac(release, deploy):
    if sys.platform != "darwin" or not RELEASE_NAME.fullmatch(release):
        raise ValueError("Run from the operator Mac with a release name")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    name = f"release-{stamp}-{uuid4().hex[:8]}"
    MAC_ROOT.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with locked(MAC_ROOT), tempfile.TemporaryDirectory(prefix=".pending-", dir=MAC_ROOT) as pending:
        print("Creating and validating the VPS backup...", flush=True)
        remote("--capture", name, release)
        print("Copying the same backup to the Mac...", flush=True)
        run("scp", *SSH_OPTIONS, "-pr", f"{SSH_HOST}:{VPS_ROOT / name}", pending)
        incoming = Path(pending) / name
        checksum = verify(incoming)
        local = MAC_ROOT / name
        incoming.rename(local)
        # The VPS copy and its manifest must match the newly installed Mac
        # copy before either side may retire the previous completed backup.
        remote("--rotate", name, checksum)
        rotate(MAC_ROOT, name)
        print(f"VPS {VPS_ROOT / name}\nMac {local}\nSHA256SUMS digest {checksum}", flush=True)
        if deploy:
            run(*deploy)
        return {"name": name, "checksum": checksum, "metadata": json.loads((local / "release.json").read_text())}


def check_target():
    # DS7898 uses the root filesystem for /data; only the Studio volume is a mount.
    if (platform.node() != "DS7898" or os.geteuid() != 0
            or Path("/data").resolve() != Path("/data") or not Path("/data").is_dir()
            or not Path("/opt/silkroadai-portal/compose.recovery.yml").is_file()):
        raise ValueError("Expected the active DS7898 production host")


def main():
    os.umask(0o077)
    if len(sys.argv) == 2:
        backup_from_mac(sys.argv[1], ())
        return
    if len(sys.argv) >= 4 and sys.argv[2] == "--":
        backup_from_mac(sys.argv[1], sys.argv[3:])
        return
    if len(sys.argv) != 4:
        raise ValueError("Usage: python3 scripts/backup-production-release.py RELEASE [-- DEPLOY_COMMAND ...]")
    action, name, value = sys.argv[1:]
    check_target()
    if not BUNDLE_ID.fullmatch(name):
        raise ValueError("Invalid backup name")
    if action == "--capture" and RELEASE_NAME.fullmatch(value):
        capture(VPS_ROOT, name, value)
    elif action == "--rotate" and re.fullmatch(r"[0-9a-f]{64}", value):
        with locked(VPS_ROOT):
            if verify(VPS_ROOT / name) != value:
                raise ValueError("The VPS and Mac manifests differ")
            rotate(VPS_ROOT, name)
    else:
        raise ValueError("Invalid backup command")


if __name__ == "__main__":
    main()
