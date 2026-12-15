import contextlib
import importlib.util
import io
import os
from pathlib import Path
import unittest
import urllib.error
from unittest.mock import patch

ROOT = Path(__file__).parents[2]
SPEC = importlib.util.spec_from_file_location('main_ci_alert', ROOT / 'tooling/bevy-main-ci-alert.py')
alert = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(alert)

REPO = 'decentraland/dcl-one'
GATE = 'Explorer CI gate'
WINDOWS = 'Test Suite (windows-2025)'


def attempt(id, conclusion, number=1, status='completed', title='fix: something (#1)'):
    return {'id': id, 'run_number': id, 'run_attempt': number, 'status': status,
            'conclusion': conclusion if status == 'completed' else None, 'name': 'Bevy Explorer / CI',
            'event': 'push', 'head_branch': 'main', 'workflow_id': 7, 'head_sha': f'{id:040x}',
            'html_url': f'https://github.com/{REPO}/actions/runs/{id}', 'head_commit': {'message': title + '\nbody'}}


class FakeGitHub:
    """`runs` maps a run id to its attempts in order; `jobs` maps (run id, attempt) to {conclusion: [job names]}."""

    def __init__(self, runs, jobs=None, listed=None):
        self.runs, self.jobs, self.listed, self.paths = runs, jobs or {}, listed, []

    def __call__(self, path):
        self.paths.append(path)
        if '/workflows/' in path:
            ids = self.runs if self.listed is None else self.listed
            return {'workflow_runs': [self.runs[i][-1] for i in sorted(ids, reverse=True)] + [attempt(1, 'cancelled')]}
        run_id, _, rest = path.split('/actions/runs/', 1)[1].partition('/')
        attempts = self.runs[int(run_id)]
        if not rest:
            return attempts[-1]
        number, _, jobs = rest.removeprefix('attempts/').partition('/')
        if not jobs:
            return attempts[int(number) - 1]
        listed = [{'name': name, 'conclusion': conclusion}
                  for conclusion, names in self.jobs.get((int(run_id), int(number)), {}).items() for name in names]
        listed.append({'name': 'Rustfmt', 'conclusion': 'success'})
        return {'total_count': len(listed), 'jobs': listed}


def failing(**by_run):
    """{'r100': ['Clippy']} -> the first attempt of run 100 failed Clippy."""
    return {(int(key[1:]), 1): {'failure': names} for key, names in by_run.items()}


class MessageTest(unittest.TestCase):
    def text(self, conclusions, jobs=None):
        runs = {100 - i: [attempt(100 - i, conclusion)] for i, conclusion in enumerate(conclusions)}
        newest, *before = [runs[100 - i][0] for i in range(len(conclusions))]
        return alert.message(REPO, newest, before, FakeGitHub(runs, jobs))

    def test_a_first_failure_names_its_jobs_and_the_changes_since_the_previous_run(self):
        text = self.text(['failure', 'success'], failing(r100=[WINDOWS, GATE]))
        self.assertIn(f'{WINDOWS} started failing', text)
        self.assertNotIn(GATE, text)
        self.assertIn(f'/compare/{99:040x}...{100:040x}|changes since the previous run>', text)
        self.assertIn(f'/actions/runs/100/attempts/1|run 100>', text)

    def test_a_job_that_starts_failing_inside_a_red_streak_is_reported(self):
        flake = 'APIs + Sites compile / packages (amd64, ubuntu-26.04)'
        text = self.text(['failure', 'failure', 'success'], failing(r99=[flake, GATE], r100=[flake, WINDOWS, GATE]))
        self.assertIn(f'{WINDOWS} started failing', text)
        self.assertNotIn('packages (amd64', text)

    def test_a_failing_job_cancelled_on_the_next_run_is_not_a_new_failure(self):
        jobs = {**failing(r99=['Clippy', GATE]), (100, 1): {'failure': [GATE], 'cancelled': ['Clippy']}}
        self.assertIsNone(self.text(['failure', 'failure', 'success'], jobs))

    def test_a_job_cancelled_or_timed_out_at_its_time_limit_is_named_instead_of_the_gate(self):
        for conclusion in ('cancelled', 'timed_out'):
            jobs = {(100, 1): {'failure': [GATE], conclusion: [WINDOWS]}}
            self.assertIn(f'{WINDOWS} started failing', self.text(['failure', 'success'], jobs))

    def test_a_job_that_starts_timing_out_beside_a_failing_one_is_reported(self):
        jobs = {**failing(r99=['Clippy', GATE]), (100, 1): {'failure': ['Clippy', GATE], 'cancelled': [WINDOWS]}}
        text = self.text(['failure', 'failure', 'success'], jobs)
        self.assertIn(f'{WINDOWS} started failing', text)
        self.assertNotIn('Clippy', text)

    def test_the_same_failures_again_post_nothing_until_a_reminder(self):
        jobs = failing(**{f'r{i}': [WINDOWS, GATE] for i in range(80, 101)})
        self.assertIsNone(self.text(['failure', 'failure', 'success'], jobs))
        for streak in (4, 8, 16):
            text = self.text(['failure'] * streak + ['success'], jobs)
            self.assertIn(f'still red on main after {streak} runs*: {WINDOWS}\n', text)
            self.assertIn(f'/compare/{100 - streak:040x}...{100:040x}|changes since the last green run>', text)
        self.assertIsNone(self.text(['failure'] * 5 + ['success'], jobs))

    def test_a_streak_longer_than_the_history_has_no_reminder_and_an_open_count(self):
        self.assertIsNone(self.text(['failure'] * 4, failing(**{f'r{i}': ['Clippy'] for i in range(97, 101)})))
        self.assertIn('after at least 1 failed run:', self.text(['success', 'failure']))
        self.assertIn('after at least 3 failed runs:', self.text(['success'] + ['failure'] * 3))

    def test_a_failure_with_no_failed_job_is_still_reported(self):
        self.assertIn(f'{alert.NO_JOB} started failing', self.text(['failure', 'success']))

    def test_a_run_that_could_not_start_counts_as_red(self):
        self.assertIn(f'{alert.NO_JOB} started failing', self.text(['startup_failure', 'success']))
        self.assertIn('green again on main* after 1 failed run:', self.text(['success', 'startup_failure', 'success']))

    def test_recovery_posts_once(self):
        self.assertIn('green again on main* after 2 failed runs:', self.text(['success', 'failure', 'failure', 'success']))
        self.assertIn('green again on main* after 1 failed run:', self.text(['success', 'failure', 'success']))
        self.assertIsNone(self.text(['success', 'success']))

    def test_commit_titles_cannot_add_mentions_or_links(self):
        run = attempt(100, 'failure', title='feat: <!channel> & <https://example.com|click> (#2)')
        runs = {100: [run], 99: [attempt(99, 'success')]}
        text = alert.message(REPO, run, [runs[99][0]], FakeGitHub(runs, failing(r100=['Clippy'])))
        self.assertIn('feat: &lt;!channel&gt; &amp; &lt;https://example.com|click&gt; (#2)', text)
        self.assertNotIn('<!channel>', text)

    def test_more_jobs_than_one_page_is_an_error(self):
        with self.assertRaises(ValueError):
            alert.failed_jobs(REPO, attempt(100, 'failure'), lambda path: {'total_count': 101, 'jobs': []})


class MainTest(unittest.TestCase):
    def main(self, github, run_id, number=1, **env):
        out = io.StringIO()
        variables = {'GITHUB_REPOSITORY': REPO, 'RUN_ID': str(run_id), 'RUN_ATTEMPT': str(number), **env}
        with patch.dict(os.environ, variables, clear=True), patch.object(alert.time, 'sleep'), \
                contextlib.redirect_stdout(out):
            alert.main(get=github)
        return out.getvalue()

    def test_it_reads_the_event_attempt_and_the_last_hundred_main_push_runs(self):
        github = FakeGitHub({100: [attempt(100, 'failure')], 99: [attempt(99, 'success')]}, failing(r100=['Clippy']))
        self.assertIn('Clippy started failing', self.main(github, 100))
        self.assertIn(f'repos/{REPO}/actions/runs/100/attempts/1', github.paths)
        self.assertIn(f'repos/{REPO}/actions/workflows/7/runs?branch=main&event=push&per_page=100', github.paths)
        self.assertIn(f'repos/{REPO}/actions/runs/100/attempts/1/jobs?per_page=100', github.paths)

    def test_a_first_attempt_is_judged_against_the_runs_before_it_even_after_a_newer_one(self):
        runs = {101: [attempt(101, 'failure')], 100: [attempt(100, 'failure')], 99: [attempt(99, 'success')]}
        self.assertIn('Clippy started failing', self.main(FakeGitHub(runs, failing(r100=['Clippy'], r101=['Clippy'])), 100))

    def test_a_run_not_yet_listed_is_still_evaluated(self):
        runs = {100: [attempt(100, 'failure')], 99: [attempt(99, 'success')]}
        self.assertIn('Clippy started failing', self.main(FakeGitHub(runs, failing(r100=['Clippy']), listed=[99]), 100))

    def test_the_event_attempt_is_evaluated_while_a_rerun_is_in_progress(self):
        runs = {100: [attempt(100, 'failure'), attempt(100, None, 2, status='in_progress')], 99: [attempt(99, 'success')]}
        self.assertIn('Clippy started failing', self.main(FakeGitHub(runs, failing(r100=['Clippy'])), 100, 1))

    def test_a_rerun_is_compared_with_the_newest_earlier_attempt_that_finished(self):
        green = [attempt(99, 'success')]
        failed_again = {100: [attempt(100, 'failure'), attempt(100, 'failure', 2)], 99: green}
        jobs = {**failing(r100=['Clippy']), (100, 2): {'failure': ['Clippy']}}
        self.assertIn('Nothing changed', self.main(FakeGitHub(failed_again, jobs), 100, 2))
        passed = {100: [attempt(100, 'failure'), attempt(100, 'cancelled', 2), attempt(100, 'success', 3)], 99: green}
        self.assertIn('green again on main* after 1 failed run:', self.main(FakeGitHub(passed), 100, 3))
        turned_red = {100: [attempt(100, 'success'), attempt(100, 'failure', 2)], 99: green}
        text = self.main(FakeGitHub(turned_red, {(100, 2): {'failure': ['Clippy']}}), 100, 2)
        self.assertIn('Clippy started failing', text)
        self.assertIn('same commit, re-run', text)

    def test_a_failing_rerun_does_not_count_its_run_twice(self):
        runs = {96: [attempt(96, 'success')], 97: [attempt(97, 'failure')], 98: [attempt(98, 'failure')],
                99: [attempt(99, 'failure'), attempt(99, 'failure', 2)]}
        jobs = {**failing(**{f'r{i}': ['Clippy'] for i in range(97, 101)}), (99, 2): {'failure': ['Clippy']}}
        self.assertIn('Nothing changed', self.main(FakeGitHub(runs, jobs), 99, 2))
        self.assertIn('still red on main after 4 runs', self.main(FakeGitHub({**runs, 100: [attempt(100, 'failure')]}, jobs), 100))

    def test_a_newer_run_with_no_finished_attempt_does_not_block_a_rerun(self):
        runs = {98: [attempt(98, 'success')], 99: [attempt(99, 'failure'), attempt(99, 'success', 2)],
                100: [attempt(100, 'cancelled'), attempt(100, None, 2, status='queued')]}
        self.assertIn('green again on main* after 1 failed run:', self.main(FakeGitHub(runs), 99, 2))

    def test_a_dry_run_reads_the_latest_attempt(self):
        runs = {100: [attempt(100, 'success'), attempt(100, 'failure', 2)], 99: [attempt(99, 'success')]}
        github = FakeGitHub(runs, {(100, 2): {'failure': ['Clippy']}})
        self.assertIn('Clippy started failing', self.main(github, 100, 0))
        self.assertIn(f'repos/{REPO}/actions/runs/100/attempts/2', github.paths)

    def test_a_rerun_of_an_older_run_posts_nothing(self):
        runs = {101: [attempt(101, 'failure')], 100: [attempt(100, 'failure'), attempt(100, 'success', 2)],
                99: [attempt(99, 'failure')]}
        self.assertIn('A newer main run has a result', self.main(FakeGitHub(runs), 100, 2))

    def test_a_run_whose_rerun_was_cancelled_keeps_its_failure(self):
        older = {100: [attempt(100, 'failure'), attempt(100, 'cancelled', 2)], 99: [attempt(99, 'success')]}
        recovered = FakeGitHub({101: [attempt(101, 'success')], **older})
        self.assertIn('green again on main* after 1 failed run:', self.main(recovered, 101))
        failed_again = FakeGitHub({101: [attempt(101, 'failure')], **older}, failing(r100=['Clippy'], r101=['Clippy']))
        self.assertIn('Nothing changed', self.main(failed_again, 101))

    def test_pull_request_and_cancelled_runs_post_nothing(self):
        for status in ('completed', 'in_progress'):
            pull_request = {100: [{**attempt(100, 'failure', status=status), 'event': 'pull_request'}]}
            self.assertIn('not a main push run', self.main(FakeGitHub(pull_request), 100, CONCLUSION='failure'))
        self.assertIn('neither passed nor failed', self.main(FakeGitHub({100: [attempt(100, 'cancelled')]}), 100))

    def test_an_unreadable_history_still_reports_a_finished_run(self):
        def broken(path):
            raise OSError('API rate limit exceeded')
        link = f'<https://github.com/{REPO}/actions/runs/100/attempts/1|'
        for conclusion, text in (('failure', 'failed'), ('startup_failure', 'failed'), ('success', 'passed')):
            output = self.main(broken, 100, CONCLUSION=conclusion, WORKFLOW_NAME='Bevy Explorer / CI')
            self.assertIn(f'Bevy Explorer / CI {text} on main*: {link}', output)
        for number, env in ((1, {}), (2, {'CONCLUSION': 'failure'})):
            with self.assertRaises(OSError):
                self.main(broken, 100, number, **env)

    def test_a_run_the_api_still_shows_running_is_read_again_before_the_fallback(self):
        github = FakeGitHub({100: [attempt(100, None, status='in_progress')]})
        self.assertIn('failed on main*', self.main(github, 100, CONCLUSION='failure'))
        self.assertIn('not compared with earlier runs: LookupError', self.main(github, 100, CONCLUSION='success'))
        reads = iter([attempt(100, None, status='in_progress'), attempt(100, 'success')])
        runs = {100: [attempt(100, 'success')], 99: [attempt(99, 'success')]}
        later = FakeGitHub(runs)
        finishing = lambda path: next(reads) if path.endswith('/runs/100/attempts/1') else later(path)
        self.assertIn('Nothing changed', self.main(finishing, 100, CONCLUSION='success'))

    def test_a_changed_api_response_on_a_failed_run_still_posts(self):
        self.assertIn('not compared with earlier runs: KeyError', self.main(lambda path: {}, 100, CONCLUSION='failure'))
        runs = {100: [{**attempt(100, 'failure'), 'head_commit': {'message': None}}], 99: [attempt(99, 'success')]}
        self.assertIn('Clippy started failing', self.main(FakeGitHub(runs, failing(r100=['Clippy'])), 100))
        runs[100] = [{**attempt(100, 'failure'), 'name': None}]
        output = self.main(FakeGitHub(runs, failing(r100=['Clippy'])), 100, CONCLUSION='failure')
        self.assertIn('not compared with earlier runs: AttributeError', output)

    def test_a_missing_token_fails_instead_of_posting_a_fallback(self):
        env = {'GITHUB_REPOSITORY': REPO, 'RUN_ID': '100', 'CONCLUSION': 'failure'}
        with patch.dict(os.environ, env, clear=True), self.assertRaises(KeyError):
            alert.main()

    def test_a_missing_webhook_on_a_main_run_is_a_warning(self):
        github = FakeGitHub({100: [attempt(100, 'failure')], 99: [attempt(99, 'success')]}, failing(r100=['Clippy']))
        self.assertIn('::warning::SLACK_CI_ALERTS_WEBHOOK is not set', self.main(github, 100, GITHUB_EVENT_NAME='workflow_run'))


class RetryTest(unittest.TestCase):
    URL = 'https://hooks.example.test/T000/B000/fake'

    def http(self, code):
        return urllib.error.HTTPError(self.URL, code, 'error', {}, None)

    def call(self, *effects):
        calls = []

        def call():
            calls.append(1)
            effect = effects[len(calls) - 1]
            if isinstance(effect, Exception):
                raise effect
            return effect
        with patch.object(alert.time, 'sleep'):
            try:
                return alert.retried(call)
            finally:
                self.calls = len(calls)

    def test_server_errors_rate_limits_and_network_errors_are_retried(self):
        self.assertEqual(self.call(self.http(502), self.http(429), 'ok'), 'ok')
        self.assertEqual(self.calls, 3)
        with self.assertRaises(OSError):
            self.call(OSError(), OSError(), OSError())

    def test_client_errors_are_not_retried(self):
        with self.assertRaises(urllib.error.HTTPError):
            self.call(self.http(404))
        self.assertEqual(self.calls, 1)

    def post(self, *effects, webhook=URL):
        with patch.dict(os.environ, {'SLACK_WEBHOOK': webhook}, clear=True), \
                patch.object(alert.urllib.request, 'urlopen', side_effect=effects), \
                patch.object(alert.time, 'sleep'), contextlib.redirect_stdout(io.StringIO()):
            alert.post('text')

    def test_a_refused_or_malformed_webhook_fails_without_naming_it(self):
        for effects, webhook in (((self.http(404),), self.URL), ((), 'not-a-url/T000/secret')):
            with self.subTest(webhook=webhook), self.assertRaises(SystemExit) as failed:
                self.post(*effects, webhook=webhook)
            self.assertNotIn('hooks.example.test', str(failed.exception))
            self.assertNotIn('secret', str(failed.exception))


class WorkflowTest(unittest.TestCase):
    workflow = (ROOT / '.github/workflows/main-ci-alerts.yml').read_text(encoding='utf-8')

    def test_it_follows_this_repository_s_bevy_explorer_ci_pushes_on_main(self):
        ci = (ROOT / '.github/workflows/bevy-explorer-ci.yml').read_text(encoding='utf-8')
        self.assertIn('\nname: Bevy Explorer / CI\n', ci)
        for gate in alert.GATES:
            self.assertIn(f'\n    name: {gate}\n', ci)
        self.assertIn("    workflows: ['Bevy Explorer / CI']\n    types: [completed]\n    branches: [main]\n",
                      self.workflow)
        self.assertIn("(github.event.workflow_run.event == 'push' &&\n"
                      "       github.event.workflow_run.head_repository.full_name == github.repository &&", self.workflow)
        self.assertIn('RUN_ATTEMPT: ${{ github.event.workflow_run.run_attempt }}', self.workflow)
        self.assertIn("""contains(fromJSON('["success", "failure", "startup_failure"]'), github.event.workflow_run.conclusion)""",
                      self.workflow)

    def test_only_main_runs_get_the_webhook_on_a_hosted_runner(self):
        self.assertIn('\npermissions: {}\n', self.workflow)
        self.assertIn('      actions: read\n      contents: read\n', self.workflow)
        self.assertIn("SLACK_WEBHOOK: ${{ github.event_name == 'workflow_run' && secrets.SLACK_CI_ALERTS_WEBHOOK || '' }}",
                      self.workflow)
        self.assertIn('    runs-on: ubuntu-26.04\n', self.workflow)
        self.assertNotIn('concurrency:', self.workflow)
        self.assertIn('sparse-checkout: tooling/bevy-main-ci-alert.py', self.workflow)


if __name__ == '__main__':
    unittest.main()
