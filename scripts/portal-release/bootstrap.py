#!/usr/bin/env python3
"""One-time setup of stage-only GitHub and operator-only SSH release keys."""
import json
import os
import re
import secrets
import shutil
import struct
import subprocess as sp
import sys
import uuid
from pathlib import Path

REPO = 'Curry1024Bytes/silkroadai'
ROOT = Path(__file__).parents[2]
SSH = Path.home() / '.ssh'
CI_KEY = SSH / 'llmroute-release-ci'
OPERATOR_KEY = SSH / 'llmroute-release-operator'
KNOWN = SSH / 'known_hosts'
HOST_ALIAS = 'llmroute-new'
ENVIRONMENT = 'portal-candidate'
SECRET = 'DS7898_RELEASE_KEY'


def run(args, *, stdin=None, capture=True, check=True):
    return sp.run(args, input=stdin, text=True, check=check,
                   stdout=sp.PIPE if capture else None, stderr=sp.PIPE if capture else None)


def ensure_environment():
    run(['gh', 'api', '--method', 'PUT', f'repos/{REPO}/environments/{ENVIRONMENT}',
         '--input', '-'], stdin=json.dumps({'can_admins_bypass': False, 'deployment_branch_policy': {
             'protected_branches': False, 'custom_branch_policies': True}}))
    policies = json.loads(run(['gh', 'api', f'repos/{REPO}/environments/{ENVIRONMENT}/deployment-branch-policies']).stdout)
    existing = {(item.get('name'), item.get('type')) for item in policies.get('branch_policies', [])}
    allowed = (('dev', 'branch'), ('codex/hotfix/*', 'branch'))
    endpoint = f'repos/{REPO}/environments/{ENVIRONMENT}/deployment-branch-policies'
    for item in policies.get('branch_policies', []):
        if (item.get('name'), item.get('type')) not in allowed:
            policy_id = item.get('id')
            if not isinstance(policy_id, int):
                raise RuntimeError('Unexpected environment branch policy has no valid ID')
            run(['gh', 'api', '--method', 'DELETE', f'{endpoint}/{policy_id}'])
    for pattern, policy_type in allowed:
        if (pattern, policy_type) not in existing:
            run(['gh', 'api', '--method', 'POST',
                 endpoint,
                 '--input', '-'], stdin=json.dumps({'name': pattern, 'type': policy_type}))



def select_ed25519_host_key(output, hostname):
    keys = [line.split() for line in output.splitlines()
            if line and not line.startswith('#') and len(line.split()) >= 3
            and line.split()[1] == 'ssh-ed25519']
    if len(keys) != 1:
        raise RuntimeError('A unique pinned ED25519 host key is required for llmroute-new')
    return hostname + ' ' + ' '.join(keys[0][1:3])


def ssh_string(value: bytes) -> bytes:
    return struct.pack('>I', len(value)) + value


def generate_ci_key_in_memory() -> tuple[str, str]:
    node = shutil.which('node')
    if not node:
        raise RuntimeError('Node.js is required to create the CI key without a disk copy')
    script = ("const{generateKeyPairSync}=require('node:crypto');"
              "const k=generateKeyPairSync('ed25519');"
              "process.stdout.write(JSON.stringify({priv:k.privateKey.export({format:'der',type:'pkcs8'}).toString('base64'),"
              "pub:k.publicKey.export({format:'der',type:'spki'}).toString('base64')}));")
    generated = json.loads(run([node, '-e', script]).stdout)
    private_der = __import__('base64').b64decode(generated['priv'], validate=True)
    public_der = __import__('base64').b64decode(generated['pub'], validate=True)
    if len(private_der) < 32 or len(public_der) < 32:
        raise RuntimeError('Node.js returned an invalid Ed25519 key')
    seed, public = private_der[-32:], public_der[-32:]
    key_type = b'ssh-ed25519'
    public_blob = ssh_string(key_type) + ssh_string(public)
    check = secrets.token_bytes(4)
    private_block = (check + check + ssh_string(key_type) + ssh_string(public)
                     + ssh_string(seed + public) + ssh_string(b'llmroute-release-ci'))
    padding = 8 - len(private_block) % 8
    private_block += bytes(range(1, padding + 1))
    openssh = (b'openssh-key-v1\0' + ssh_string(b'none') + ssh_string(b'none')
               + ssh_string(b'') + struct.pack('>I', 1) + ssh_string(public_blob)
               + ssh_string(private_block))
    encoded = __import__('base64').b64encode(openssh).decode('ascii')
    private_key = ('-----BEGIN OPENSSH PRIVATE KEY-----\n'
                   + '\n'.join(encoded[index:index + 70] for index in range(0, len(encoded), 70))
                   + '\n-----END OPENSSH PRIVATE KEY-----\n')
    public_key = 'ssh-ed25519 ' + __import__('base64').b64encode(public_blob).decode('ascii') + ' llmroute-release-ci'
    return private_key, public_key

def main():
    if sys.argv[1:] != ['--enable-experimental']:
        raise SystemExit('Usage: bootstrap.py --enable-experimental')
    if sp.run(['gh', 'auth', 'status'], stdout=sp.DEVNULL, stderr=sp.DEVNULL).returncode:
        raise RuntimeError('Authenticate GitHub CLI before bootstrapping release keys')
    repo = json.loads(run(['gh', 'repo', 'view', REPO, '--json', 'nameWithOwner,isPrivate']).stdout)
    if repo['nameWithOwner'] != REPO or repo['isPrivate']:
        raise RuntimeError('Repository identity or public release-credential boundary changed')
    ssh_config = run(['ssh', '-G', HOST_ALIAS]).stdout.splitlines()
    hostname = next((line.split(maxsplit=1)[1] for line in ssh_config if line.startswith('hostname ')), '')
    username = next((line.split(maxsplit=1)[1] for line in ssh_config if line.startswith('user ')), '')
    if not hostname or username != 'root' or any(char.isspace() for char in hostname):
        raise RuntimeError('The llmroute-new SSH alias must resolve to the root release host')
    known_hosts = run(['ssh-keygen', '-F', hostname, '-f', str(KNOWN)]).stdout
    hostkey = select_ed25519_host_key(known_hosts, hostname)
    release_host = 'root@' + hostname
    SSH.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(SSH, 0o700)
    if OPERATOR_KEY.exists() or OPERATOR_KEY.with_suffix('.pub').exists():
        if not OPERATOR_KEY.is_file() or not OPERATOR_KEY.with_suffix('.pub').is_file():
            raise RuntimeError('Existing operator key pair is incomplete; refusing to overwrite it')
        if OPERATOR_KEY.stat().st_mode & 0o077:
            raise RuntimeError('Existing operator private key permissions are unsafe')
    else:
        run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'llmroute-release-operator', '-f', str(OPERATOR_KEY)])
        os.chmod(OPERATOR_KEY, 0o600)
        os.chmod(OPERATOR_KEY.with_suffix('.pub'), 0o600)
    operator_public = OPERATOR_KEY.with_suffix('.pub').read_text().strip()

    ensure_environment()
    ci_private, ci_public = generate_ci_key_in_memory()
    run(['gh', 'secret', 'set', SECRET, '--repo', REPO, '--env', ENVIRONMENT],
        stdin=ci_private, capture=False)
    del ci_private

    # Remove the old repository-wide secret as soon as the narrower replacement exists.
    existing = run(['gh', 'api', f'repos/{REPO}/actions/secrets', '--jq', '.secrets[].name']).stdout.splitlines()
    if SECRET in existing:
        run(['gh', 'secret', 'delete', SECRET, '--repo', REPO], capture=False)
    for legacy in (CI_KEY, CI_KEY.with_suffix('.pub')):
        if legacy.exists():
            if legacy.is_symlink() or not legacy.is_file() or legacy.stat().st_uid != os.getuid():
                raise RuntimeError('Legacy CI key has unsafe ownership or type; inspect manually')
            legacy.unlink()
    run(['gh', 'variable', 'set', 'DS7898_RELEASE_HOSTKEY', '--repo', REPO, '--body', hostkey], capture=False)
    run(['gh', 'variable', 'set', 'DS7898_RELEASE_HOST', '--repo', REPO, '--body', release_host], capture=False)

    remote_tmp = 'portal-release-' + uuid.uuid4().hex
    remote_created = False
    try:
        run(['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', HOST_ALIAS,
             'install -d -m 700 /tmp/' + remote_tmp], capture=False)
        remote_created = True
        files = [ROOT / 'scripts/portal-release' / name
                 for name in ('server.py', 'gateway.py', 'gateway-ci.py', 'install_server.py')]
        run(['scp', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', *map(str, files),
             HOST_ALIAS + ':/tmp/' + remote_tmp + '/'], capture=False)
        install = 'python3 /tmp/' + remote_tmp + '/install_server.py /tmp/' + remote_tmp
        run(['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', HOST_ALIAS, install],
            stdin=json.dumps({'ci_key': ci_public, 'operator_key': operator_public}), capture=False)
        run(['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', HOST_ALIAS,
             'rm -rf /tmp/' + remote_tmp], capture=False)
        remote_created = False
    finally:
        if remote_created:
            sp.run(['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', HOST_ALIAS,
                    'rm -rf /tmp/' + remote_tmp], stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    print(json.dumps({'host': 'DS7898', 'ci_key': 'environment-scoped to portal-candidate/dev and codex/hotfix/*; no local copy retained',
                      'operator_key': 'status/deploy only; local operator machine',
                      'host_key_pinned': True}))


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, OSError, sp.CalledProcessError) as error:
        print('release bootstrap failed: ' + str(error), file=sys.stderr)
        raise SystemExit(1)
