import io
import unittest
from subprocess import CompletedProcess, TimeoutExpired
from unittest.mock import patch

from tooling import schema_rollout as rollout


BASE = 'identity catalyst\nversion 3\nschema ' + 'a' * 64 + '\nstep original ' + 'b' * 64 + '\n'
NEXT = BASE + 'step extra ' + 'c' * 64 + '\n'


class SchemaRollout(unittest.TestCase):
    def run_pair(self, new=NEXT, statuses=(0, 0), expand=False):
        codes = iter(statuses)
        self.calls = []

        def run(argv, **kwargs):
            binary, group, command, *flags = argv
            expected = ['--for-serve'] if (binary, command) == ('new', 'status') else []
            self.assertEqual(flags, expected)
            self.assertGreater(kwargs['timeout'], 0)
            self.assertEqual(group, 'schema')
            self.calls.append((binary, command))
            if command == 'layout':
                return CompletedProcess(argv, 0, BASE if binary == 'old' else new)
            return CompletedProcess(argv, next(codes))

        with patch.object(rollout.subprocess, 'run', run):
            rollout.check('old', 'new', expand)

    def test_schema_only_changes_warn_before_migration(self):
        with patch('sys.stderr', new_callable=io.StringIO) as stderr:
            self.run_pair(BASE.replace('a' * 64, 'f' * 64), (0, 3, 0, 0, 0), expand=True)
        self.assertIn('schema.sql changed without a new migration step', stderr.getvalue())

    def test_interruption_and_timeout_block_rollout(self):
        for failure in (KeyboardInterrupt(), TimeoutExpired('migrate', 3600)):
            with self.subTest(failure=failure), patch.dict('os.environ', DATABASE_URL='test'), \
                    patch('sys.argv', ['rollout', __file__, __file__, '--expand']), \
                    patch.object(rollout.subprocess, 'run', side_effect=[
                        CompletedProcess([], 0, BASE), CompletedProcess([], 0, NEXT),
                        CompletedProcess([], 0), CompletedProcess([], 3), failure,
                    ]) as run:
                with self.assertRaisesRegex(SystemExit, 'Rollout blocked.*Inspect committed steps'):
                    rollout.main()
                self.assertEqual(run.call_count, 5)

    def test_read_only(self):
        for new in (BASE, NEXT):
            self.run_pair(new)
            self.assertEqual(self.calls[2:], [('old', 'status'), ('new', 'status')])
        with self.assertRaises(rollout.Incompatible):
            self.run_pair(statuses=(0, 3))
        self.assertEqual(len(self.calls), 4)

    def test_refuse_before_database_access(self):
        for new in ('', BASE.replace('catalyst', 'other'), BASE.replace('version 3', 'version 4'),
                    BASE.replace('original', 'replacement'), BASE.replace('b' * 64, 'c' * 64),
                    BASE.split('step')[0], NEXT.replace('extra', 'original')):
            with self.subTest(new=new), self.assertRaises(rollout.Incompatible):
                self.run_pair(new, expand=True)
            self.assertEqual(len(self.calls), 2)

    def test_no_migration_for_unhealthy_or_incompatible_database(self):
        for codes in ((3,), (0, 4), (0, 5), (0, 1), (0, -9)):
            with self.subTest(codes=codes), self.assertRaises(rollout.Incompatible):
                self.run_pair(statuses=codes, expand=True)
            self.assertNotIn(('new', 'migrate'), self.calls)

    def test_reconnect_both_after_expansion(self):
        self.run_pair(statuses=(0, 3, 0, 0, 0), expand=True)
        self.assertEqual(self.calls[4:], [('new', 'migrate'), ('old', 'status'), ('new', 'status')])
        for codes in ((0, 3, 1), (0, 3, 0, 4), (0, 3, 0, 0, 3)):
            with self.subTest(codes=codes), self.assertRaises(rollout.Incompatible):
                self.run_pair(statuses=codes, expand=True)
