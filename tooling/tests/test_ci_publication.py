"""A delayed build cannot move mutable publication tags behind a newer successful run."""
import importlib.util
import os
from pathlib import Path
import re
import subprocess
import textwrap
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('publication', Path(__file__).parents[1] / 'ci-publication.py')
publication = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(publication)


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {'GITHUB_EVENT_NAME': 'push', 'GITHUB_REF': 'refs/heads/main',
            'GITHUB_RUN_ID': '42', 'GITHUB_SHA': 'a' * 40})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.run = {'workflow_id': 1, 'run_number': 10, 'head_sha': 'a' * 40,
                    'event': 'push', 'head_branch': 'main'}

    def test_latest_triggered_run_is_publishable_without_requiring_branch_head(self):
        with patch.object(publication, 'api', side_effect=[self.run, {'workflow_runs': [self.run]}]):
            self.assertTrue(publication.current())

    NEWER = (  # status, conclusion, attempt, supersedes
        ('completed', 'success', 1, True), ('completed', 'failure', 1, False),
        ('completed', 'cancelled', 1, False), ('in_progress', None, 1, False), ('pending', None, 1, False),
        # A re-run may hide an earlier attempt that published.
        ('in_progress', None, 2, True), ('completed', 'failure', 2, True))

    def test_only_a_newer_successful_or_rerun_run_supersedes_an_old_run(self):
        for status, conclusion, attempt, supersedes in self.NEWER:
            newer = {**self.run, 'run_number': 11, 'status': status, 'conclusion': conclusion, 'run_attempt': attempt}
            with self.subTest(status=status, conclusion=conclusion, attempt=attempt), patch.object(
                    publication, 'api', side_effect=[self.run, {'workflow_runs': [self.run, newer]}]):
                self.assertEqual(publication.current(), not supersedes)

    def test_callback_is_superseded_only_by_a_newer_published_or_rerun_run_of_its_consumer(self):
        run = {**self.run, 'status': 'completed', 'conclusion': 'success', 'run_attempt': 1,
               'path': '.github/workflows/bevy-explorer-ci.yml', 'head_repository': {'full_name': 'example/repo'}}
        env = {'GITHUB_EVENT_NAME': 'workflow_run', 'GITHUB_REPOSITORY': 'example/repo', 'SOURCE_RUN': '42',
               'SOURCE_SHA': 'a' * 40, 'SOURCE_ATTEMPT': '1', 'SOURCE_CONSUMER': 'headless'}
        with patch.dict(os.environ, env):
            for status, conclusion, attempt, supersedes in self.NEWER:
                newer = {**run, 'run_number': 11, 'head_sha': 'c' * 40, 'status': status,
                         'conclusion': conclusion, 'run_attempt': attempt}
                with self.subTest(status=status, conclusion=conclusion, attempt=attempt), \
                        patch.object(publication, 'api', side_effect=[run, {'workflow_runs': [run, newer]}]), \
                        patch.object(publication, 'consumer_changed', return_value=True):
                    self.assertEqual(publication.current(), not supersedes)

    def test_rerunning_old_run_does_not_make_it_current(self):
        with patch.object(publication, 'api', side_effect=[{**self.run, 'run_attempt': 3},
                {'workflow_runs': [{**self.run, 'run_number': 11, 'status': 'completed', 'conclusion': 'success'}]}]):
            self.assertFalse(publication.current())

    def test_manual_and_tag_releases_are_explicit(self):
        for env in ({'GITHUB_EVENT_NAME': 'workflow_dispatch'}, {'GITHUB_REF': 'refs/tags/v1.0.0'}):
            with patch.dict(os.environ, env), patch.object(publication, 'api') as api:
                self.assertTrue(publication.current())
            api.assert_not_called()

    def test_callback_uses_the_source_run_not_the_callback_sha(self):
        run = {**self.run, 'status': 'completed', 'conclusion': 'success', 'run_attempt': 1,
               'path': '.github/workflows/bevy-explorer-ci.yml',
               'head_repository': {'full_name': 'example/repo'}}
        env = {'GITHUB_EVENT_NAME': 'workflow_run', 'GITHUB_SHA': 'b' * 40,
               'GITHUB_REPOSITORY': 'example/repo', 'SOURCE_RUN': '42', 'SOURCE_SHA': 'a' * 40,
               'SOURCE_ATTEMPT': '1', 'SOURCE_CONSUMER': 'headless'}
        with patch.dict(os.environ, env):
            with patch.object(publication, 'api', side_effect=[run, {'workflow_runs': [run]}]) as api:
                self.assertTrue(publication.current())
                self.assertEqual(api.call_args_list[0].args, ('actions/runs/42',))
            for changed in [False, True]:
                with patch.object(publication, 'api', side_effect=[run, {'workflow_runs': [run,
                        {**run, 'run_number': 11, 'head_sha': 'c' * 40}]}]), \
                        patch.object(publication, 'consumer_changed', return_value=changed):
                    self.assertEqual(publication.current(), not changed)
            for bad in ({**run, 'run_attempt': 2}, {**run, 'conclusion': 'failure'},
                        {**run, 'head_repository': {'full_name': 'fork/repo'}},
                        {**run, 'path': '.github/workflows/untrusted.yml'}):
                with patch.object(publication, 'api', return_value=bad), self.assertRaises(ValueError):
                    publication.current()

    def test_identity_or_api_errors_fail_closed(self):
        for responses in ([{**self.run, 'head_sha': 'b' * 40}], [self.run, {'workflow_runs': []}]):
            with patch.object(publication, 'api', side_effect=responses), self.assertRaises(ValueError):
                publication.current()
        with patch.object(publication, 'api', side_effect=RuntimeError('unavailable')), self.assertRaises(RuntimeError):
            publication.current()


class ImageSourceTests(unittest.TestCase):
    def test_image_callback_only_accepts_the_independent_main_workflow(self):
        run = dict(workflow_id=2, run_number=42, head_sha='a' * 40, event='push', head_branch='main',
                   status='completed', conclusion='success', run_attempt=1,
                   head_repository={'full_name': 'example/repo'})
        env = dict(GITHUB_EVENT_NAME='workflow_run', GITHUB_REF='refs/heads/main', GITHUB_REPOSITORY='example/repo',
                   SOURCE_RUN='42', SOURCE_SHA='a' * 40, SOURCE_ATTEMPT='1', SOURCE_CONSUMER='images')
        with patch.dict(os.environ, env):
            for workflow in ('bevy-explorer-ci.yml', 'apis-sites-main.yml'):
                source = dict(run, path='.github/workflows/' + workflow)
                with patch.object(publication, 'api', side_effect=[source, {'workflow_runs': [source]}]):
                    if workflow == 'apis-sites-main.yml':
                        self.assertTrue(publication.current())
                    else:
                        with self.assertRaises(ValueError):
                            publication.current()


    def test_only_newer_published_images_supersede_an_image_callback(self):
        run = dict(workflow_id=2, run_number=42, head_sha='a' * 40, event='push', head_branch='main',
                   status='completed', conclusion='success', run_attempt=1,
                   path='.github/workflows/apis-sites-main.yml', head_repository={'full_name': 'example/repo'})
        newer = dict(run, run_number=43, head_sha='c' * 40)
        env = dict(GITHUB_EVENT_NAME='workflow_run', GITHUB_REF='refs/heads/main', GITHUB_REPOSITORY='example/repo',
                   SOURCE_RUN='42', SOURCE_SHA='a' * 40, SOURCE_ATTEMPT='1', SOURCE_CONSUMER='images')
        # A newer build passed, but its images never reached the registry: retrying this publisher publishes.
        for changed, published, publish in ((True, False, True), (True, True, False), (False, True, True)):
            with self.subTest(changed=changed, published=published), patch.dict(os.environ, env), \
                    patch.object(publication, 'api', side_effect=[run, {'workflow_runs': [newer, run]}]), \
                    patch.object(publication, 'consumer_changed', return_value=changed), \
                    patch.object(publication, 'images_published', return_value=published) as record:
                self.assertEqual(publication.current(), publish)
                if changed:
                    record.assert_called_once_with('c' * 40)

    def test_the_published_record_is_read_from_this_repository(self):
        with patch.dict(os.environ, GITHUB_REPOSITORY='example/repo'), \
                patch.object(publication, 'bevy_ci') as ci:
            ci.return_value.images_published.return_value = True
            self.assertTrue(publication.images_published('c' * 40))
        ci.return_value.images_published.assert_called_once_with('example/repo', 'c' * 40)


class DevNotificationTests(unittest.TestCase):
    def test_the_job_runs_although_the_build_jobs_are_skipped_in_its_event(self):
        text = (Path(__file__).parents[2] / '.github/workflows/apis-sites-images.yml').read_text()

        def job(name):
            return re.search(rf'(?ms)^  {name}:\n(.*?)(?=^  [a-z-]+:\n|\Z)', text).group(1)

        def condition(name):
            return ' '.join(re.search(r'(?m)^    if: >-\n((?:      .*\n)+)', job(name)).group(1).split())

        # The callback builds nothing: both build jobs are skipped there.
        self.assertIn("    if: github.event_name != 'workflow_run'\n", job('arches'))
        self.assertIn('    needs: arches\n', job('build'))
        self.assertNotIn('\n    if:', job('build'))
        # A job without a status function is skipped when any job it depends on, directly or not, was skipped.
        self.assertIn('    needs: [source, build, production-ready]\n', job('publish'))
        self.assertIn('    needs: publish\n', job('notify-dev'))
        for name in ('production-ready', 'publish', 'notify-dev'):
            with self.subTest(job=name):
                self.assertTrue(condition(name).startswith('!cancelled() && '), condition(name))
        self.assertEqual(condition('notify-dev'),
                         "!cancelled() && github.event_name == 'workflow_run' && needs.publish.result == 'success' && "
                         "needs.publish.outputs.published == 'true' && vars.DEV_RELEASE_REPOSITORY != ''")

    def test_dispatch_after_publication_only_and_fall_back_to_the_timer(self):
        workflow = Path(__file__).parents[2] / '.github/workflows/apis-sites-images.yml'
        job = workflow.read_text().split('  notify-dev:', 1)[1]
        script = textwrap.dedent(job.split('run: |', 1)[1])
        for token, status in [('', '0'), ('test', '0'), ('test', '1')]:
            with self.subTest(token=token, status=status):
                result = subprocess.run(['bash', '-ec', 'gh() { echo "$*"; return "$STATUS"; }\n' + script],
                                        env=dict(GH_TOKEN=token, STATUS=status, TARGET='sample/receiver'),
                                        capture_output=True, check=True, text=True)
                command = 'workflow run release-dev.yml --repo sample/receiver --ref main -f action=published'
                self.assertEqual(command in result.stdout, bool(token))
                self.assertEqual('::warning::' in result.stdout, not token or status != '0')


if __name__ == '__main__':
    unittest.main()
