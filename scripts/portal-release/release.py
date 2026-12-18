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
HOTFIX_BRANCH_RE = re.compile(r'codex/hotfix/[a-z0-9]+(?:-[a-z0-9]+)*')
KEY = Path.home() / '.ssh/llmroute-release-operator'
HOST = os.environ.get('DS7898_RELEASE_HOST', 'llmroute-new')


def call(args, *, capture=True):
    return subprocess.run(args, check=True, text=True, stdout=subprocess.PIPE if capture else None,
                          stderr=subprocess.PIPE if capture else None).stdout.strip() if capture else ''


def gh_json(path):
    return json.loads(call(['gh', 'api', f'repos/{REPO}/{path}']))


def latest_push_run(runs, sha, branch):
    matching = [run for run in runs if run.get('head_sha') == sha and run.get('head_branch') == branch
                and run.get('event') == 'push']
    if not matching:
        return None
    return max(matching, key=lambda run: (
        run.get('run_number', 0), run.get('run_attempt', 1), run.get('id', 0)))


def run_succeeded(runs, sha, branch):
    run = latest_push_run(runs, sha, branch)
    return run is not None and run.get('status') == 'completed' and run.get('conclusion') == 'success'


def matching_hotfix_branch(sha, ci_runs, build_runs):
    ci_branches = {
        run.get('head_branch') for run in ci_runs
        if run.get('head_sha') == sha and run.get('event') == 'push'
        and isinstance(run.get('head_branch'), str) and HOTFIX_BRANCH_RE.fullmatch(run['head_branch'])
    }
    build_branches = {
        run.get('head_branch') for run in build_runs
        if run.get('head_sha') == sha and run.get('event') == 'push'
        and isinstance(run.get('head_branch'), str) and HOTFIX_BRANCH_RE.fullmatch(run['head_branch'])
    }
    eligible = sorted(
        branch for branch in ci_branches & build_branches
        if run_succeeded(ci_runs, sha, branch) and run_succeeded(build_runs, sha, branch))
    if len(eligible) > 1:
        raise RuntimeError(
            'The hotfix SHA has successful runs on multiple hotfix branches; refusing ambiguous provenance')
    return eligible[0] if eligible else None


def operator_ssh_args(action, sha):
    config = call(['ssh', '-G', HOST])
    settings = dict(line.split(None, 1) for line in config.splitlines() if len(line.split(None, 1)) == 2)
    hostname, username, port = settings.get('hostname', ''), settings.get('user', ''), settings.get('port', '')
    if (not re.fullmatch(r'[A-Za-z0-9.-]+', hostname)
            or not re.fullmatch(r'[A-Za-z0-9._-]+', username)
            or not port.isdecimal() or not 0 < int(port) <= 65535):
        raise RuntimeError('The release SSH alias did not resolve to a safe host, user and port')
    return ['ssh', '-F', '/dev/null', '-T', '-i', str(KEY), '-S', 'none', '-p', port,
            '-o', 'ControlMaster=no', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
            '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ClearAllForwardings=yes',
            '-o', 'ForwardAgent=no', '-o', 'ConnectTimeout=10', f'{username}@{hostname}', f'{action} {sha}']


def remote(action, sha):
    if not KEY.is_file() or KEY.stat().st_mode & 0o077:
        raise RuntimeError('Dedicated release key is missing or has unsafe permissions')
    return json.loads(call(operator_ssh_args(action, sha)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('status', 'deploy'))
    parser.add_argument('sha', nargs='?')
    parser.add_argument('--channel', choices=('auto', 'dev', 'hotfix'), default='auto')
    parser.add_argument('--enable-experimental', action='store_true')
    args = parser.parse_args()
    if args.action == 'deploy' and not args.enable_experimental:
        parser.error('deploy requires --enable-experimental')
    if args.action == 'deploy' and args.channel == 'hotfix' and args.sha is None:
        parser.error('hotfix deploy requires an explicit full candidate SHA')
    dev = gh_json('git/ref/heads/dev')['object']['sha']
    sha = args.sha if args.sha is not None else dev
    if not SHA_RE.fullmatch(sha):
        raise RuntimeError('Expected a full 40-character release SHA')
    if args.action == 'status':
        print(json.dumps(remote('status', sha), indent=2))
        return
    prod = gh_json('git/ref/heads/prod')['object']['sha']
    if prod != sha:
        raise RuntimeError('Fast-forward the exact approved candidate to prod before deploying')
    ci_runs = gh_json(f'actions/workflows/ci.yml/runs?head_sha={sha}&per_page=100')['workflow_runs']
    build_runs = gh_json(f'actions/workflows/build-native-amd64.yml/runs?head_sha={sha}&per_page=100')['workflow_runs']
    channel = args.channel
    if channel == 'auto':
        channel = 'dev' if sha == dev else 'hotfix'
    if channel == 'dev':
        if sha != dev:
            raise RuntimeError('A dev release must be the exact current dev SHA')
        if not run_succeeded(ci_runs, sha, 'dev'):
            raise RuntimeError('The exact dev SHA does not have a successful push CI run')
        if not run_succeeded(build_runs, sha, 'dev'):
            raise RuntimeError('The exact dev SHA does not have a successful native image build run')
    else:
        branch = matching_hotfix_branch(sha, ci_runs, build_runs)
        if branch is None:
            raise RuntimeError(
                'The exact prod SHA lacks successful CI and native image runs on the same '
                'codex/hotfix/<slug> branch')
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
