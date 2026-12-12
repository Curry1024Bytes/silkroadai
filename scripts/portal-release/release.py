#!/usr/bin/env python3
"""Operator-side status and explicitly authorized production cutover."""
import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

REPO = 'Curry1024Bytes/silkroadai'
SHA_RE = re.compile(r'[0-9a-f]{40}')
KEY = Path.home() / '.ssh/llmroute-release-operator'
HOST = os.environ.get('DS7898_RELEASE_HOST', 'llmroute-new')


def call(args, *, capture=True):
    return subprocess.run(args, check=True, text=True, stdout=subprocess.PIPE if capture else None,
                          stderr=subprocess.PIPE if capture else None).stdout.strip() if capture else ''


def gh_json(path):
    return json.loads(call(['gh', 'api', f'repos/{REPO}/{path}']))


def remote(action, sha):
    if not KEY.is_file() or KEY.stat().st_mode & 0o077:
        raise RuntimeError('Dedicated release key is missing or has unsafe permissions')
    args = ['ssh', '-T', '-i', str(KEY), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
            '-o', 'StrictHostKeyChecking=yes', '-o', 'ClearAllForwardings=yes',
            '-o', 'ForwardAgent=no', '-o', 'ConnectTimeout=10', HOST, f'{action} {sha}']
    return json.loads(call(args))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('status', 'deploy'))
    parser.add_argument('sha', nargs='?')
    parser.add_argument('--enable-experimental', action='store_true')
    args = parser.parse_args()
    if args.action == 'deploy' and not args.enable_experimental:
        parser.error('deploy requires --enable-experimental')
    dev = gh_json('git/ref/heads/dev')['object']['sha']
    sha = args.sha if args.sha is not None else dev
    if not SHA_RE.fullmatch(sha):
        raise RuntimeError('Expected a full 40-character release SHA')
    if args.action == 'status':
        print(json.dumps(remote('status', sha), indent=2))
        return
    if sha != dev:
        raise RuntimeError('Refusing a stale candidate; deploy only the current dev SHA')
    runs = gh_json('actions/workflows/ci.yml/runs?branch=dev&per_page=100')['workflow_runs']
    ci = [run for run in runs if run['head_sha'] == sha and run['event'] == 'push']
    if not ci or max(ci, key=lambda r: r['run_number'])['conclusion'] != 'success':
        raise RuntimeError('The exact dev SHA does not have a successful push CI run')
    images = gh_json('actions/workflows/build-native-amd64.yml/runs?branch=dev&per_page=100')['workflow_runs']
    builds = [run for run in images if run['head_sha'] == sha and run['event'] == 'push']
    if not builds or max(builds, key=lambda r: r['run_number'])['conclusion'] != 'success':
        raise RuntimeError('The exact dev SHA does not have a successful image preparation run')
    staged = remote('status', sha)
    if staged.get('state') != 'ready':
        raise RuntimeError('The automatic candidate preparation is not ready')
    prod = gh_json('git/ref/heads/prod')['object']['sha']
    if prod != sha:
        raise RuntimeError('Fast-forward prod to the approved candidate before deploying')
    result = remote('deploy', sha)
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    try:
        main()
    except subprocess.CalledProcessError as exc:
        raise SystemExit(f'Command failed: {Path(exc.cmd[0]).name} (exit {exc.returncode})') from exc
    except (RuntimeError, ValueError, KeyError, IndexError) as exc:
        raise SystemExit(str(exc)) from exc
