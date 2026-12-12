#!/usr/bin/env python3
"""Install the release controller and atomically replace the two forced SSH identities."""
import json
import os
import platform
import re
import sys
import tempfile
from pathlib import Path

ROOT = Path('/opt/llmroute-releases')
SSH = Path('/root/.ssh')
AUTHORIZED = SSH / 'authorized_keys'
TARGET = Path('/usr/local/libexec')
FILES = {
    'server.py': 'llmroute-portal-release.py',
    'gateway.py': 'llmroute-portal-release-operator.py',
    'gateway-ci.py': 'llmroute-portal-release-ci.py',
}
KEY_TYPES = {'ssh-ed25519', 'ecdsa-sha2-nistp256'}


def fail(message):
    raise ValueError(message)


def main():
    if os.geteuid() != 0 or platform.node().casefold() != 'ds7898':
        fail('Installer is restricted to DS7898 root')
    settings = json.load(sys.stdin)
    source = Path(sys.argv[1]) if len(sys.argv) == 2 else None
    if source is None or source.parent != Path('/tmp') or not source.name.startswith('portal-release-'):
        fail('Installer source directory is invalid')
    source_stat = source.stat()
    if not source.is_dir() or source_stat.st_uid != 0 or source_stat.st_mode & 0o077:
        fail('Installer source directory is not private root-owned storage')
    keys = {name: settings.get(name, '') for name in ('operator_key', 'ci_key')}
    if set(keys) != {'operator_key', 'ci_key'} or not all(keys.values()):
        fail('Two public keys are required')
    for name, value in keys.items():
        fields = value.strip().split()
        if len(fields) < 2 or fields[0] not in KEY_TYPES or not re.fullmatch(r'[A-Za-z0-9+/=]+', fields[1]):
            fail('Invalid SSH public key: ' + name)
    if ROOT.exists() and (ROOT.is_symlink() or not ROOT.is_dir() or ROOT.stat().st_uid != 0
                          or ROOT.stat().st_mode & 0o077):
        fail('Release data directory has unsafe ownership or permissions')
    if TARGET.exists() and (TARGET.is_symlink() or not TARGET.is_dir() or TARGET.stat().st_uid != 0
                            or TARGET.stat().st_mode & 0o022):
        fail('Server release directory has unsafe ownership or permissions')
    if AUTHORIZED.exists() and (AUTHORIZED.is_symlink() or not AUTHORIZED.is_file()
                                or AUTHORIZED.stat().st_uid != 0):
        fail('authorized_keys has unsafe ownership or type')
    for folder in (ROOT, TARGET, SSH):
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(ROOT, 0o700)
    os.chmod(SSH, 0o700)
    for source, dest in FILES.items():
        raw = (sys.argv[1] and Path(sys.argv[1]) / source).read_bytes()
        fd, temp = tempfile.mkstemp(prefix='.portal-release-', dir=TARGET)
        try:
            os.fchmod(fd, 0o755)
            with os.fdopen(fd, 'wb') as output:
                output.write(raw)
                output.flush()
                os.fsync(output.fileno())
            os.replace(temp, TARGET / dest)
        finally:
            if os.path.exists(temp):
                os.unlink(temp)
    existing = AUTHORIZED.read_text().splitlines() if AUTHORIZED.exists() else []
    retained = [line for line in existing if not any(line.rstrip().endswith('codex-' + kind)
                                                      for kind in keys)]
    for kind, public in keys.items():
        fields = public.strip().split()
        command = '/usr/local/libexec/llmroute-portal-release-ci.py' if kind == 'ci_key' else '/usr/local/libexec/llmroute-portal-release-operator.py'
        retained.append(f'command="{command}",restrict,no-agent-forwarding,no-port-forwarding,'
                        f'no-pty,no-user-rc ' + ' '.join(fields[:2]) + ' codex-' + kind)
    fd, temporary = tempfile.mkstemp(prefix='.authorized-keys-', dir=SSH)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w') as output:
            output.write('\n'.join(retained) + '\n')
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, AUTHORIZED)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    print(json.dumps({'installed': sorted(FILES.values()), 'restricted_keys': 2}))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError) as exc:
        print('installer failed: ' + str(exc), file=sys.stderr)
        raise SystemExit(1)
