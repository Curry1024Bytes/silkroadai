#!/usr/bin/env python3
"""Allow-listed DS7898 Portal release actions; install as root-only forced SSH command."""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
import platform
import re
import shutil
import signal
import subprocess as sp
import sys
import tarfile
import tempfile
import time
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path('/opt/llmroute-releases')
NGINX_ROOT = Path('/etc/nginx/conf.d')
APP = Path('/opt/silkroadai-portal')
PORTAL = 'silkroadai-portal'
DB = PORTAL + '-db'
REVISION = 'org.opencontainers.image.revision'
IMAGE_TAR = 'llmroute-portal-linux-amd64.tar'
ARTIFACT_FILES = {IMAGE_TAR, 'SOURCE_SHA.txt', 'IMAGE_ID.txt', 'SHA256SUMS'}
COMPOSE_FILES = ['docker-compose.prod.yml', 'compose.recovery.yml']
NGINX_FILES = [
    'llmroute.club.conf', 'llmroute-api.conf', 'modelfree.cc.conf', 'modshare.cn.conf',
    'toonflow-dynamic.conf', 'toonflow-shell.conf', 'zz-toonflow-node-control.conf',
]
MAIN_UPSTREAM = b'proxy_pass http://127.0.0.1:3002'
CANDIDATE_UPSTREAM = b'proxy_pass http://127.0.0.1:13002'
PUBLIC_PROBES = {
    'main_login': ('llmroute.club', '/login', '200'),
    'www_login': ('www.llmroute.club', '/login', '308'),
    'pricing': ('llmroute.club', '/pricing', '200'),
    'models': ('llmroute.club', '/models', '200'),
    'docs': ('llmroute.club', '/docs', '200'),
    'api_no_key': ('api.llmroute.club', '/v1/models', '401'),
    'api_login_blocked': ('api.llmroute.club', '/login', '404'),
    'main_adapter_blocked': ('llmroute.club', '/image-adapter/ominiapi/v1/images/generations', '404'),
    'modelfree_login': ('modelfree.cc', '/login', '200'),
    'modshare_login': ('modshare.cn', '/login', '200'),
    'studio': ('studio.llmroute.club', '/', '303'),
}


class ReleaseError(RuntimeError):
    pass


def require(ok: bool, message: str) -> None:
    if not ok:
        raise ReleaseError(message)


def run(args: list[str], *, stdin=None, stdout=None, timeout: int = 120,
        allowed: tuple[int, ...] = (0,)) -> str:
    try:
        proc = sp.run(args, stdin=stdin, stdout=stdout if stdout is not None else sp.PIPE,
                      stderr=sp.PIPE, timeout=timeout)
    except sp.TimeoutExpired as exc:
        raise ReleaseError(f'{args[0]} timed out') from exc
    if proc.returncode not in allowed:
        raise ReleaseError(f'{args[0]} exited {proc.returncode}')
    return proc.stdout.decode(errors='replace').strip() if stdout is None else ''


def target_check() -> None:
    require(os.geteuid() == 0 and platform.node().casefold() == 'ds7898',
            'Release actions are restricted to DS7898 root')
    require((APP / '.env').is_file() and all((APP / name).is_file() for name in COMPOSE_FILES),
            'Production files are missing')
    require(NGINX_ROOT.is_dir(), 'Nginx configuration directory is missing')
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not ROOT.is_symlink() and ROOT.is_dir() and ROOT.stat().st_uid == 0,
            'Release directory has unsafe ownership or type')
    os.chmod(ROOT, 0o700)
    for name in NGINX_FILES:
        path = NGINX_ROOT / name
        require(path.is_file() and not path.is_symlink() and path.stat().st_uid == 0,
                'Nginx file has unexpected ownership or type: ' + name)


def lock_release():
    lock = open('/run/lock/llmroute-portal-release.lock', 'a+b')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return lock


def digest(path: Path) -> str:
    value = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def image_ref(sha: str) -> str:
    require(re.fullmatch(r'[0-9a-f]{40}', sha) is not None, 'Expected a full commit SHA')
    return 'llmroute-portal:' + sha


def inspect(name: str, kind: str = 'container') -> dict:
    return json.loads(run(['docker', kind, 'inspect', name]))[0]


def saved_image_identity(fileobj) -> dict:
    fileobj.seek(0)
    with tarfile.open(fileobj=fileobj, mode='r:') as archive:
        records = json.load(archive.extractfile('manifest.json'))
        require(len(records) == 1, 'Expected one Docker image in archive')
        record = records[0]
        raw = archive.extractfile(record['Config']).read()
        config = json.loads(raw)
        labels = config.get('config', {}).get('Labels') or {}
        return {'tags': record.get('RepoTags', []), 'config_digest': 'sha256:' + hashlib.sha256(raw).hexdigest(),
                'os': config.get('os'), 'architecture': config.get('architecture'),
                'revision': labels.get(REVISION)}


def loaded_image_config_digest(ref: str, folder: Path) -> str:
    archive_path = folder / 'loaded-image.tar'
    try:
        with archive_path.open('xb') as output:
            run(['docker', 'save', ref], stdout=output, timeout=600)
        with archive_path.open('rb') as stream:
            identity = saved_image_identity(stream)
        return identity['config_digest']
    finally:
        archive_path.unlink(missing_ok=True)


def active() -> dict:
    state = inspect(PORTAL)
    require(state['State']['Running'] and not state['RestartCount'] and not state['State']['OOMKilled'],
            'The active Portal is not healthy')
    revision = state['Config']['Labels'].get(REVISION, '')
    require(re.fullmatch(r'[0-9a-f]{40}', revision) is not None, 'Active Portal has no release revision')
    config_label = state['Config']['Labels'].get('com.docker.compose.project.config_files') or ''
    files = [Path(item.strip()) for item in config_label.split(',')]
    require(len(files) >= 3 and files[:2] == [APP / name for name in COMPOSE_FILES]
            and len(set(files)) == len(files)
            and all(path.resolve() == path and path.is_file() for path in files),
            'Active Compose files differ from the supported release layout')
    release_images = []
    for path in files[2:]:
        require(path.is_relative_to(ROOT) and path.name == 'release.yml' and not path.is_symlink()
                and path.stat().st_uid == os.geteuid() and path.stat().st_mode & 0o077 == 0,
                'Active release override has unsafe ownership or permissions')
        match = re.fullmatch(
            r'services:\n  portal:\n    image: (llmroute-portal:[0-9a-f]{40})\n',
            path.read_text(),
        )
        require(match is not None, 'Active release override contains unsupported settings')
        release_images.append(match.group(1))
    effective_image = inspect(release_images[-1], 'image')
    require(effective_image.get('Id') == state['Image']
            and release_images[-1] == image_ref(revision),
            'Active Compose image differs from the running Portal image')
    return {'state': state, 'revision': revision, 'compose_files': files}


def migrations(db: str = DB) -> list[str]:
    sql = "SELECT migration_name || '|' || (finished_at IS NOT NULL)::text FROM _prisma_migrations WHERE rolled_back_at IS NULL ORDER BY migration_name"
    result = run(['docker', 'exec', db, 'sh', '-ec',
                  'exec psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"',
                  'psql', sql])
    rows = result.splitlines()
    require(rows and all(row.endswith('|true') for row in rows), 'A database migration is unfinished')
    return [row[:-5] for row in rows]


def copy_limited(src, dest: Path, maximum: int) -> None:
    total = 0
    with dest.open('xb') as output:
        os.chmod(dest, 0o600)
        while True:
            block = src.read(1024 * 1024)
            if not block:
                break
            total += len(block)
            require(total <= maximum, 'Incoming release artifact exceeds its size limit')
            output.write(block)
        output.flush()
        os.fsync(output.fileno())
    require(total > 0, 'Incoming release file is empty')


def receive_artifact(sha: str, folder: Path) -> str:
    names = []
    with tarfile.open(fileobj=sys.stdin.buffer, mode='r|') as incoming:
        for member in incoming:
            require(member.isfile() and not member.issym() and not member.islnk()
                    and '/' not in member.name and '\\' not in member.name,
                    'Unsafe path in release artifact')
            require(member.name in ARTIFACT_FILES and member.name not in names,
                    'Unexpected or duplicate release artifact file')
            names.append(member.name)
            require(member.size <= 2 * 1024 * 1024 * 1024, 'Artifact member exceeds the size limit')
            source = incoming.extractfile(member)
            require(source is not None, 'Artifact file cannot be read')
            copy_limited(source, folder / member.name, 3 * 1024 * 1024 * 1024)
    require(set(names) == ARTIFACT_FILES, 'Release artifact is incomplete')
    expected = ''.join(f'{digest(folder / name)}  {name}\n'
                       for name in (IMAGE_TAR, 'SOURCE_SHA.txt', 'IMAGE_ID.txt'))
    require((folder / 'SHA256SUMS').read_text() == expected, 'Release artifact checksum mismatch')
    require((folder / 'SOURCE_SHA.txt').read_text().strip() == sha, 'Artifact SHA does not match request')
    image_id = (folder / 'IMAGE_ID.txt').read_text().strip()
    require(re.fullmatch(r'sha256:[0-9a-f]{64}', image_id) is not None, 'Invalid image config digest')
    with (folder / IMAGE_TAR).open('rb') as archive_file:
        identity = saved_image_identity(archive_file)
        require(identity['tags'] == [image_ref(sha)] and identity['os'] == 'linux'
                and identity['architecture'] == 'amd64' and identity['revision'] == sha
                and identity['config_digest'] == image_id,
                'Image platform, revision label or config digest mismatch')
        with tarfile.open(folder / IMAGE_TAR) as archive:
            manifest, = json.load(archive.extractfile('manifest.json'))
            config = json.load(archive.extractfile(manifest['Config']))
            for item in config.get('config', {}).get('Env', []):
                key = item.split('=', 1)[0]
                require(key != 'DATABASE_URL' and not re.search(r'(SECRET|PASSWORD|TOKEN|PRIVATE_KEY)', key),
                        'Image contains a credential-shaped environment setting')
    return image_id


def snapshot_portal(folder: Path) -> str:
    path = folder / 'portal.dump'
    with path.open('xb') as output:
        os.chmod(path, 0o600)
        run(['docker', 'exec', DB, 'sh', '-ec',
             'export PGPASSWORD="$POSTGRES_PASSWORD"; exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
            stdout=output, timeout=600)
    with path.open('rb') as stream:
        run(['docker', 'exec', '-i', DB, 'pg_restore', '--list'], stdin=stream, timeout=120)
    return digest(path)


def wait_ready(container: str, seconds: int = 100) -> None:
    check = 'fetch("http://127.0.0.1:3002/login").then(r=>process.exit(r.status===200?0:1))'
    deadline = time.monotonic() + seconds
    while True:
        try:
            run(['docker', 'exec', container, 'node', '-e', check], timeout=8)
            return
        except ReleaseError:
            require(time.monotonic() < deadline, container + ' did not become ready')
            time.sleep(1)


MIGRATION_BLOCKER = re.compile(
    r'\b(?:DROP\s+(?:TABLE|COLUMN|INDEX|CONSTRAINT|TYPE)|TRUNCATE(?:\s+TABLE)?|'
    r'DELETE\s+FROM|RENAME\s+(?:COLUMN|TO)|ALTER\s+COLUMN[^;]*\bTYPE\b|'
    r'ALTER\s+TABLE[^;]*\bSET\s+NOT\s+NULL)\b', re.IGNORECASE)


def migration_requires_review(sql: str) -> bool:
    if MIGRATION_BLOCKER.search(sql):
        return True
    added_columns = {item.casefold() for item in re.findall(
        r'\bADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\b',
        sql, re.IGNORECASE)}
    for match in re.finditer(r'\bUPDATE\b[\s\S]*?\bSET\b(.*?)(?=\bWHERE\b|;)', sql, re.IGNORECASE):
        assignments = re.findall(r'(?:^|,)\s*["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\s*=',
                                 match.group(1), re.IGNORECASE)
        if not assignments or any(column.casefold() not in added_columns for column in assignments):
            return True
    return False


def inspect_migrations(candidate: str, baseline: list[str], folder: Path) -> list[str]:
    name = 'llmr-migrations-' + os.urandom(6).hex()
    cid = run(['docker', 'create', '--name', name, candidate])
    try:
        migrations_dir = folder / 'candidate-migrations'
        migrations_dir.mkdir(mode=0o700)
        run(['docker', 'cp', cid + ':/app/prisma/migrations/.', str(migrations_dir)])
    finally:
        sp.run(['docker', 'rm', cid], stdout=sp.DEVNULL, stderr=sp.DEVNULL, timeout=30)
    require(migrations_dir.is_dir() and not migrations_dir.is_symlink(),
            'Candidate migration directory has an unsafe type')
    filenames = []
    for root, directories, files in os.walk(migrations_dir, followlinks=False):
        current = Path(root)
        for name in directories + files:
            item = current / name
            require(not item.is_symlink(), 'Candidate migration tree contains a symbolic link')
        relative = current.relative_to(migrations_dir)
        if relative == Path('.'):
            require(files == ['migration_lock.toml']
                    and all(re.fullmatch(r'\d{14}_[a-zA-Z0-9_-]+', name) for name in directories),
                    'Candidate migration tree contains an abnormal path')
        else:
            require(len(relative.parts) == 1 and not directories and files == ['migration.sql'],
                    'Candidate migration tree contains an unexpected file or path')
            filenames.append(relative.name)
    filenames.sort()
    require(filenames, 'Candidate image contains no Prisma migration files')
    existing = set(baseline)
    new = [name for name in filenames if name not in existing]
    require(existing.issubset(set(filenames)), 'Candidate image removed a deployed migration file')
    for migration in new:
        sql = (migrations_dir / migration / 'migration.sql').read_text()
        require(not migration_requires_review(sql),
                'Candidate includes a destructive or rollback-incompatible migration; manual review required')
    return new


def preview(db_dump: Path, candidate: str, previous: str, baseline: list[str],
            new_migrations: list[str], folder: Path) -> dict:
    token = os.urandom(6).hex()
    name, network, db = 'llmr-check-' + token, 'llmr-check-net-' + token, 'llmr-check-db-' + token
    password = os.urandom(24).hex()
    envfile = folder / 'preview.env'
    with ExitStack() as cleanup:
        run(['docker', 'network', 'create', '--internal', network])
        cleanup.callback(run, ['docker', 'network', 'rm', network])
        db_image = inspect(DB)['Config']['Image']
        run(['docker', 'run', '-d', '--name', db, '--network', network,
             '--env', 'POSTGRES_USER=preview', '--env', 'POSTGRES_DB=preview',
             '--env', 'POSTGRES_PASSWORD=' + password, db_image])
        cleanup.callback(run, ['docker', 'rm', '-fv', db])
        deadline = time.monotonic() + 60
        while True:
            try:
                run(['docker', 'exec', db, 'pg_isready', '-h', '127.0.0.1', '-U', 'preview'], timeout=5)
                break
            except ReleaseError:
                require(time.monotonic() < deadline, 'Isolated PostgreSQL did not become ready')
                time.sleep(1)
        with db_dump.open('rb') as stream:
            run(['docker', 'exec', '-i', db, 'pg_restore', '--exit-on-error', '--no-owner', '--no-acl',
                 '-U', 'preview', '-d', 'preview'], stdin=stream, timeout=600)
        query = "SELECT migration_name || '|' || (finished_at IS NOT NULL)::text FROM _prisma_migrations WHERE rolled_back_at IS NULL ORDER BY migration_name"
        rows = run(['docker', 'exec', db, 'psql', '-XAt', '-U', 'preview', '-d', 'preview', '-c', query]).splitlines()
        require(rows and all(row.endswith('|true') for row in rows), 'Restored database has unfinished migrations')
        require([row[:-5] for row in rows] == baseline, 'Restored database migration baseline differs')
        production = inspect(PORTAL)
        env = dict(item.split('=', 1) for item in production['Config']['Env'] if '=' in item)
        url = f'postgresql://preview:{password}@{db}:5432/preview?schema=public'
        for key in list(env):
            if key == 'DATABASE_URL' or key.startswith('DATABASE_URL_'):
                env[key] = url
            elif key.startswith(('NEWAPI_', 'STRIPE_', 'ALIPAY_', 'WXPAY_', 'EASY_PAY_', 'GOOGLE_OAUTH_',
                                 'GITHUB_OAUTH_', 'R2_', 'TOONFLOW_')):
                env[key] = ''
        env.update({
            'DATABASE_URL': url, 'DATABASE_URL_POOL10': url,
            'NEWAPI_BASE_URL': 'http://preview-disabled.invalid:3000',
            'NEWAPI_CUSTOMER_BASE_URL': 'http://preview-disabled.invalid:3000',
            'NEWAPI_ADMIN_TOKEN': 'isolated-preview-disabled', 'NEWAPI_ADMIN_USER_ID': '1',
            'NEWAPI_DISTRIBUTION': 'official', 'PORTAL_SCHEDULERS': 'off',
            'PORTAL_JWT_SECRET': os.urandom(32).hex(), 'ADMIN_TOKEN': os.urandom(32).hex(),
            'PAYMENT_PROVIDERS': '', 'PORTAL_BATCH_ENABLED': 'false',
            'PARTNER_ACTIVATION_ENABLED': 'false', 'PORTAL_IMAGE_ADAPTER25_ENABLED': 'false',
            'PORTAL_SD_25_1080P_NOVIDEO_ENABLED': 'false', 'PORT': '3002', 'APP_PORT': '3002',
            'HOSTNAME': '0.0.0.0',
        })
        for key in list(env):
            if key.endswith('_ENABLED'):
                env[key] = 'false'
        with envfile.open('w') as output:
            os.chmod(envfile, 0o600)
            for key, value in env.items():
                require('\n' not in value and '\r' not in value, 'Unsafe newline in preview environment')
                output.write(f'{key}={value}\n')
        mount = '/opt/silkroadai-portal/deploy/runtime/newapi-pricing:/app/newapi-pricing:ro'
        result = {}
        expected_migrations = baseline + new_migrations
        for label, ref in [('candidate', candidate), ('previous', previous)]:
            container = name + '-' + label
            run(['docker', 'run', '-d', '--name', container, '--network', network,
                 '--env-file', str(envfile), '-v', mount, ref])
            cleanup.callback(run, ['docker', 'rm', '-fv', container])
            wait_ready(container)
            rows = run(['docker', 'exec', db, 'psql', '-XAt', '-U', 'preview', '-d', 'preview', '-c', query]).splitlines()
            require(rows and all(row.endswith('|true') for row in rows), label + ' migration is unfinished')
            applied = [row[:-5] for row in rows]
            require(applied == expected_migrations, label + ' migration history differs from the expected release')
            result[label] = 200
            run(['docker', 'stop', '-t', '10', container])
        return {'candidate_login': 200, 'previous_login': 200,
                'applied_before': len(baseline), 'applied_after': len(expected_migrations),
                'new_migrations': new_migrations}


def apply_production_migrations(sha: str, envfile: Path, mounts: list[str], expected: list[str]) -> list[str]:
    name = PORTAL + '-migration-' + sha[:12]
    require(sp.run(['docker', 'inspect', name], stdout=sp.DEVNULL,
                   stderr=sp.DEVNULL).returncode != 0, 'Migration runner already exists')
    created = False
    try:
        run(['docker', 'create', '--name', name, '--network', 'new-api_new-api-net',
             '--add-host', 'host.docker.internal:host-gateway', '--env-file', str(envfile), *mounts,
             '--workdir', '/app', '--entrypoint', 'node', image_ref(sha),
             '/app/node_modules/prisma/build/index.js', 'migrate', 'deploy', '--config', 'prisma.config.ts'])
        created = True
        run(['docker', 'network', 'connect', '--gw-priority', '1', 'silkroadai-portal-net', name])
        run(['docker', 'start', '-a', name], timeout=600)
        state = inspect(name)
        require(state['State']['ExitCode'] == 0, 'Production database migration failed; existing Portal remains active')
        applied = migrations()
        require(applied == expected, 'Production database migration set differs from the isolated rehearsal')
        return applied
    finally:
        if created:
            sp.run(['docker', 'rm', '-f', name], stdout=sp.DEVNULL,
                   stderr=sp.DEVNULL, timeout=30)


def override(path: Path, ref: str) -> None:
    path.write_text('services:\n  portal:\n    image: ' + ref + '\n')
    os.chmod(path, 0o600)


def compose(release_file: Path) -> list[str]:
    args = ['docker', 'compose', '--project-directory', str(APP), '--env-file', str(APP / '.env'),
            '-p', 'silkroadai-portal']
    for name in COMPOSE_FILES:
        args += ['-f', str(APP / name)]
    args += ['-f', str(release_file)]
    return args


def wait_formal(revision: str, seconds: int = 120) -> None:
    deadline = time.monotonic() + seconds
    while True:
        try:
            require(active()['revision'] == revision, 'Formal Portal image revision does not match')
            run(['curl', '-fsS', 'http://127.0.0.1:3002/login'], timeout=10)
            return
        except ReleaseError:
            require(time.monotonic() < deadline, 'Formal Portal did not become healthy')
            time.sleep(1)


def health_public() -> dict[str, str]:
    result = {}
    for name, (host, path, expected) in PUBLIC_PROBES.items():
        code = run(['curl', '-sk', '--resolve', host + ':443:127.0.0.1', '-o', '/dev/null',
                    '-w', '%{http_code}', 'https://' + host + path], timeout=15)
        require(code == expected, name + ' smoke check failed')
        result[name] = code
    return result


def upstream_files():
    yield from NGINX_FILES
    for pattern, marker in [('partner-api-*.conf', b'# managed by partner-api.py\n'),
                            ('partner-site-*.conf', b'# managed by partner-site.py\n')]:
        for path in sorted(NGINX_ROOT.glob(pattern)):
            require(path.is_file() and not path.is_symlink() and path.stat().st_uid == os.geteuid(),
                    'Invalid partner vhost: ' + path.name)
            data = path.read_bytes()
            # A webroot-only ACME challenge vhost has no Portal upstream yet.
            if data.startswith(marker) and b'proxy_pass ' in data:
                yield path.name


def switch_nginx(to_candidate: bool) -> None:
    conf = NGINX_ROOT
    changes = {}
    changed = False
    target, other = ((CANDIDATE_UPSTREAM, MAIN_UPSTREAM) if to_candidate
                     else (MAIN_UPSTREAM, CANDIDATE_UPSTREAM))
    try:
        for name in upstream_files():
            path = conf / name
            data = path.read_bytes()
            has_target, has_other = data.count(target), data.count(other)
            require(has_target or has_other, 'Expected upstream is missing from ' + name)
            if has_other:
                require(not has_target, 'Mixed upstreams need manual review in ' + name)
                changes[path] = data
                atomic_write(path, data.replace(other, target))
                changed = True
        run(['nginx', '-t'])
        if changed:
            run(['systemctl', 'reload', 'nginx'])
    except Exception:
        for path, data in changes.items():
            atomic_write(path, data)
        run(['nginx', '-t'])
        if changed:
            run(['systemctl', 'reload', 'nginx'])
        raise


def atomic_write(path: Path, data: bytes) -> None:
    fd, tmp = tempfile.mkstemp(prefix='.release-', dir=path.parent)
    try:
        os.fchmod(fd, path.stat().st_mode & 0o777)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def write_json_private(path: Path, value: dict) -> None:
    data = (json.dumps(value, indent=2) + '\n').encode()
    fd, temporary = tempfile.mkstemp(prefix='.release-state-', dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'wb') as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def release_status(sha: str) -> dict:
    path = ROOT / ('release-' + sha) / 'release.json'
    if not path.is_file():
        return {'sha': sha, 'state': 'missing'}
    data = json.loads(path.read_text())
    keys = ('sha', 'state', 'created_at', 'base_revision', 'checks', 'backup_sha256')
    return {key: data[key] for key in keys}


def expected_release_migrations(metadata: dict) -> list[str]:
    baseline = metadata.get('baseline_migrations')
    candidate = metadata.get('migration_files')
    migration_name = re.compile(r'\d{14}_[a-zA-Z0-9_-]+')
    require(isinstance(baseline, list) and isinstance(candidate, list),
            'Candidate migration metadata is incomplete')
    require(all(isinstance(name, str) and migration_name.fullmatch(name)
                for name in baseline + candidate),
            'Candidate migration metadata contains an invalid name')
    require(baseline == sorted(set(baseline)) and candidate == sorted(set(candidate))
            and set(baseline).isdisjoint(candidate),
            'Candidate migration metadata is duplicated or out of order')
    return baseline + candidate


def prepare(sha: str) -> None:
    started = time.monotonic()
    require(shutil.disk_usage(ROOT).free > 3 * 1024**3, 'Insufficient free disk for release preparation')
    current = active()
    require(current['revision'] != sha, 'Candidate is already the active release')
    dest = ROOT / ('release-' + sha)
    require(not dest.exists(), 'This candidate was already prepared')
    with tempfile.TemporaryDirectory(prefix='.prepare-', dir=ROOT) as temporary:
        work = Path(temporary)
        image_id = receive_artifact(sha, work)
        ref = image_ref(sha)
        run(['docker', 'load', '-i', str(work / IMAGE_TAR)], timeout=900)
        loaded = inspect(ref, 'image')
        require(loaded['Config']['Labels'].get(REVISION) == sha
                and loaded['Architecture'] == 'amd64' and loaded['Os'] == 'linux'
                and loaded_image_config_digest(ref, work) == image_id,
                'Loaded candidate image differs from verified artifact')
        baseline = migrations()
        migration_files = inspect_migrations(ref, baseline, work)
        backup_hash = snapshot_portal(work)
        result = preview(work / 'portal.dump', ref, current['state']['Config']['Image'],
                         baseline, migration_files, work)
        # The production database copy is needed only for the isolated rehearsal.
        # Do not retain customer data in each candidate's release directory.
        (work / 'portal.dump').unlink()
        override(work / 'release.yml', ref)
        metadata = {
            'sha': sha, 'state': 'ready', 'created_at': datetime.now(timezone.utc).isoformat(),
            'base_revision': current['revision'], 'base_image': current['state']['Config']['Image'],
            'candidate_image': ref, 'candidate_image_id': image_id,
            'baseline_migrations': baseline, 'migration_files': migration_files, 'checks': result,
            'backup_sha256': backup_hash, 'prepare_duration_ms': round((time.monotonic() - started) * 1000),
        }
        (work / 'release.json').write_text(json.dumps(metadata, indent=2) + '\n')
        os.chmod(work / 'release.json', 0o600)
        (work / IMAGE_TAR).unlink()
        for name in ('SOURCE_SHA.txt', 'IMAGE_ID.txt', 'SHA256SUMS'):
            (work / name).unlink()
        staging = ROOT / ('.staging-' + sha)
        require(not staging.exists(), 'A previous staging directory exists')
        os.rename(work, staging)
        os.replace(staging, dest)
    print(json.dumps(release_status(sha), separators=(',', ':')))


def deploy(sha: str) -> None:
    started = time.monotonic()
    timings = {}
    state = release_status(sha)
    require(state.get('state') == 'ready', 'Candidate has not passed automatic preparation')
    release = ROOT / ('release-' + sha)
    metadata = json.loads((release / 'release.json').read_text())
    current = active()
    require(current['revision'] == metadata['base_revision'], 'Production changed after preparation')
    require(migrations() == metadata['baseline_migrations'], 'Database changed after preparation')
    age = (datetime.now(timezone.utc) - datetime.fromisoformat(metadata['created_at'])).total_seconds()
    require(0 <= age < 24 * 3600, 'Prepared candidate is over 24 hours old')
    previous_override = current['compose_files'][-1]
    old_image = current['state']['Config']['Image']
    old_tag = 'llmroute-portal:rollback-' + sha[:12]
    run(['docker', 'tag', old_image, old_tag])
    name = PORTAL + '-candidate-' + sha[:12]
    require(sp.run(['docker', 'inspect', name], stdout=sp.DEVNULL, stderr=sp.DEVNULL).returncode != 0,
            'Candidate container already exists')
    networks = current['state']['NetworkSettings']['Networks']
    require('silkroadai-portal-net' in networks and 'new-api_new-api-net' in networks,
            'Production network topology changed')
    mounts = []
    for item in current['state']['Mounts']:
        spec = f"type={item['Type']},source={item.get('Name') or item['Source']},target={item['Destination']}"
        if not item.get('RW', True):
            spec += ',readonly'
        mounts += ['--mount', spec]
    env = dict(item.split('=', 1) for item in current['state']['Config']['Env'] if '=' in item)
    env['PORTAL_SCHEDULERS'] = 'off'
    require(all('\n' not in value and '\r' not in value for value in env.values()),
            'Unsafe newline in production environment')
    with tempfile.NamedTemporaryFile('w', prefix='portal-release-', dir='/run', delete=False) as stream:
        env_path = Path(stream.name)
        os.chmod(env_path, 0o600)
        for key, value in env.items():
            stream.write(f'{key}={value}\n')
    applied = []
    migration_start = time.monotonic()
    try:
        # Apply Prisma migrations in a short-lived runner while the current Portal
        # keeps serving on 3002. On any migration error, remove the runner and leave
        # the current application container and Nginx route untouched.
        expected_migrations = expected_release_migrations(metadata)
        applied = apply_production_migrations(sha, env_path, mounts, expected_migrations)
        timings['production_migrations_ms'] = round((time.monotonic() - migration_start) * 1000)
        run(['docker', 'create', '--name', name, '--network', 'new-api_new-api-net',
             '--publish', '127.0.0.1:13002:3002', '--restart', 'unless-stopped', '--stop-timeout', '630',
             '--add-host', 'host.docker.internal:host-gateway', '--env-file', str(env_path), *mounts,
             metadata['candidate_image']])
    finally:
        env_path.unlink(missing_ok=True)
    routed_candidate = False
    rollback_complete = False
    try:
        run(['docker', 'network', 'connect', '--gw-priority', '1', 'silkroadai-portal-net', name])
        phase = time.monotonic()
        run(['docker', 'start', name])
        wait_ready(name, 120)
        timings['candidate_ready_ms'] = round((time.monotonic() - phase) * 1000)
        candidate = inspect(name)
        require(candidate['RestartCount'] == 0 and not candidate['State']['OOMKilled'],
                'Candidate restarted or was OOM-killed')
        require(migrations() == applied, 'Production migration state changed after the reviewed migration run')
        phase = time.monotonic()
        switch_nginx(True)
        routed_candidate = True
        checks = health_public()
        timings['temporary_cutover_and_smoke_ms'] = round((time.monotonic() - phase) * 1000)
        phase = time.monotonic()
        next_override = release / 'release.yml'
        run(compose(next_override) + ['up', '-d', '--no-deps', '--no-build', '--pull', 'never', '-t', '630', 'portal'], timeout=720)
        wait_formal(sha)
        timings['formal_container_restart_ms'] = round((time.monotonic() - phase) * 1000)
        require(migrations() == applied, 'Migration status changed during cutover')
        phase = time.monotonic()
        switch_nginx(False)
        routed_candidate = False
        checks = health_public()
        timings['formal_cutover_and_smoke_ms'] = round((time.monotonic() - phase) * 1000)
        timings['total_ms'] = round((time.monotonic() - started) * 1000)
        run(['docker', 'stop', '-t', '630', name], timeout=645)
        run(['docker', 'rm', name], timeout=30)
        metadata.update({'state': 'deployed', 'deployed_at': datetime.now(timezone.utc).isoformat(),
                        'smoke': checks, 'timings_ms': timings, 'rollback_image': old_tag,
                        'migration_count': len(applied)})
        write_json_private(release / 'release.json', metadata)
        print(json.dumps({'sha': sha, 'state': 'deployed', 'smoke': checks,
                          'migration_count': len(applied)}, separators=(',', ':')))
    except Exception:
        # The old image passed the isolated rehearsal against the migrated schema.
        try:
            run(compose(previous_override) + ['up', '-d', '--no-deps', '--no-build', '--pull', 'never', '-t', '630', 'portal'], timeout=720)
            wait_formal(current['revision'])
            if routed_candidate:
                switch_nginx(False)
            health_public()
            rollback_complete = True
        except Exception:
            # Leave the currently healthy candidate upstream in place for manual repair.
            pass
        if rollback_complete:
            sp.run(['docker', 'rm', '-f', name], stdout=sp.DEVNULL, stderr=sp.DEVNULL, timeout=30)
        raise


def main() -> None:
    target_check()
    lock = lock_release()
    def interrupted(signum, _frame):
        raise ReleaseError('Release operation interrupted')
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGHUP, interrupted)
    try:
        original = os.environ.get('SSH_ORIGINAL_COMMAND', '')
        if os.environ.get('LLMROUTE_RELEASE_LOCAL') == '1':
            original = ' '.join(sys.argv[1:])
        mode = os.environ.get('LLMROUTE_RELEASE_MODE', 'operator')
        command_pattern = r'(status|prepare) ([0-9a-f]{40})' if mode == 'ci' else r'(status|deploy) ([0-9a-f]{40})'
        match = re.fullmatch(command_pattern, original)
        require(match is not None, 'Command is not allowed')
        action, sha = match.groups()
        if action == 'status':
            print(json.dumps(release_status(sha), separators=(',', ':')))
        elif action == 'prepare':
            prepare(sha)
        else:
            deploy(sha)
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()


if __name__ == '__main__':
    try:
        main()
    except (ReleaseError, OSError, ValueError, KeyError, IndexError, sp.TimeoutExpired) as error:
        print('release failed: ' + str(error), file=sys.stderr)
        sys.exit(1)
