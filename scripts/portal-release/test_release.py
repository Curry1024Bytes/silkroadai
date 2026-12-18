import importlib.util
import json
import types
import unittest
from pathlib import Path
from unittest.mock import patch

MODULE_PATH = Path(__file__).with_name('release.py')
spec = importlib.util.spec_from_file_location('portal_release_operator', MODULE_PATH)
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
bootstrap_spec = importlib.util.spec_from_file_location(
    'portal_release_bootstrap', Path(__file__).with_name('bootstrap.py'))
bootstrap = importlib.util.module_from_spec(bootstrap_spec)
bootstrap_spec.loader.exec_module(bootstrap)


class ReleaseChannelTests(unittest.TestCase):
    sha = 'a' * 40

    def run_record(self, branch, *, status='completed', conclusion='success', event='push', attempt=1):
        return {
            'head_sha': self.sha,
            'head_branch': branch,
            'event': event,
            'status': status,
            'conclusion': conclusion,
            'run_number': 10,
            'run_attempt': attempt,
            'id': attempt,
        }

    def test_hotfix_requires_ci_and_image_on_the_same_controlled_branch(self):
        branch = 'codex/hotfix/claude-probe'
        self.assertEqual(release.matching_hotfix_branch(
            self.sha, [self.run_record(branch)], [self.run_record(branch)]), branch)

    def test_operator_ssh_uses_dedicated_key_without_reusing_control_master(self):
        config = 'hostname 103.214.172.38\nuser root\nport 22\nidentityfile ~/.ssh/llmroute_ed25519\n'
        with patch.object(release, 'call', return_value=config):
            args = release.operator_ssh_args('status', self.sha)
        self.assertEqual(args[args.index('-F') + 1], '/dev/null')
        self.assertEqual(args[args.index('-S') + 1], 'none')
        self.assertIn('ControlMaster=no', args)
        self.assertIn('IdentityAgent=none', args)
        self.assertEqual(args[args.index('-i') + 1], str(release.KEY))
        self.assertEqual(args[-2], 'root@103.214.172.38')
        self.assertEqual(args[-1], f'status {self.sha}')

    def test_hotfix_rejects_ci_and_image_from_different_branches(self):
        self.assertIsNone(release.matching_hotfix_branch(
            self.sha, [self.run_record('codex/hotfix/claude-probe')],
            [self.run_record('codex/hotfix/another-fix')]))

    def test_hotfix_rejects_uncontrolled_branch_and_non_push_runs(self):
        self.assertIsNone(release.matching_hotfix_branch(
            self.sha, [self.run_record('feature/claude-probe')],
            [self.run_record('feature/claude-probe')]))
        branch = 'codex/hotfix/claude-probe'
        self.assertIsNone(release.matching_hotfix_branch(
            self.sha, [self.run_record(branch, event='workflow_dispatch')],
            [self.run_record(branch)]))

    def test_latest_rerun_must_succeed(self):
        branch = 'codex/hotfix/claude-probe'
        ci = [self.run_record(branch), self.run_record(branch, conclusion='failure', attempt=2)]
        self.assertIsNone(release.matching_hotfix_branch(self.sha, ci, [self.run_record(branch)]))

    def test_multiple_hotfix_branch_provenance_is_rejected_as_ambiguous(self):
        branches = ['codex/hotfix/claude-probe', 'codex/hotfix/claude-limit']
        runs = [self.run_record(branch) for branch in branches]
        with self.assertRaisesRegex(RuntimeError, 'ambiguous provenance'):
            release.matching_hotfix_branch(self.sha, runs, runs)

    def test_bootstrap_adds_only_the_controlled_hotfix_environment_pattern(self):
        response = types.SimpleNamespace(stdout=json.dumps({'branch_policies': [
            {'name': 'dev', 'type': 'branch'}, {'name': '*', 'type': 'branch', 'id': 42}]}))
        with patch.object(bootstrap, 'run', side_effect=[None, response, None, None]) as run:
            bootstrap.ensure_environment()

        removed, created = run.call_args_list[-2:]
        self.assertIn('/deployment-branch-policies/42', removed.args[0][-1])
        self.assertTrue(any('deployment-branch-policies' in item for item in created.args[0]))
        self.assertEqual(json.loads(created.kwargs['stdin']), {
            'name': 'codex/hotfix/*', 'type': 'branch'})


if __name__ == '__main__':
    unittest.main()
