"""Checks for the temporary Linux Cargo measurement."""
from pathlib import Path
import runpy
import unittest

ROOT = Path(__file__).resolve().parents[2]
trial = runpy.run_path(str(ROOT / 'tooling/catalyst-snapshot-trial.py'))


class SnapshotTrialTests(unittest.TestCase):
    def test_only_the_measured_draft_after_the_real_tests(self):
        workflow = (ROOT / '.github/workflows/development.yml').read_text()
        probe = workflow.split('      - name: Measure Cargo reuse in a scratch checkout\n')[1].split('      - name:')[0]
        for guard in ("github.event_name == 'pull_request'", "github.run_attempt == '1'",
                      "github.head_ref == 'ci/rust-snapshot-measurement'",
                      "github.event.pull_request.head.repo.full_name == github.repository",
                      "runner.os == 'Linux'", "runner.environment == 'github-hosted'",
                      "needs.changes.outputs.draft-rust == ''"):
            self.assertIn(guard, probe)
        self.assertLess(workflow.index('Run provisioned auth stress'), workflow.index(probe))
        self.assertNotIn('actions/cache', probe)

    def test_all_real_tests_remain_when_the_marker_appears(self):
        check = trial['verify']
        marker = trial['MARKER']
        original = ['a: test', 'b: test']
        good = [*original, 'tests::' + marker + ': test']
        self.assertEqual(check(original, good), 'tests::' + marker)
        for changed in (original, good[1:], good + [good[-1]], good + ['extra: test']):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                check(original, changed)

    def test_missing_or_duplicate_target_is_an_error(self):
        target = trial['test_artifacts']
        artifact = dict(reason='compiler-artifact', profile={'test': True}, executable='/example',
                        target={'name': 'catalyst_shop', 'kind': ['lib']}, fresh=True)
        self.assertEqual(list(target([artifact])), [('lib', 'catalyst_shop')])
        for bad in ([], [artifact, artifact], [dict(artifact, executable=None)]):
            with self.assertRaises(ValueError):
                target(bad)
