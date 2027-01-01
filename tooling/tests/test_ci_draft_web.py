"""Only complete draft checks on this exact merge can replace repeated PR checks."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import textwrap
import unittest


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / 'tooling/ci-draft-web.py'
MARKER = f"Select web unit coverage for PR 42 at {'a' * 40} (draft)"


def passed(name, *steps):
    return dict(name=name, conclusion='success', steps=[dict(name=s, conclusion='success') for s in steps])


def web(app, *steps):
    return passed(f'Web tests and contracts ({app})', *steps)


class DraftWebTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        gh = self.root / 'gh'
        gh.write_text(r"""#!/bin/sh
echo "$2" >> calls
case "$2" in
  repos/org/project/actions/workflows/development.yml/runs\?*head_sha=* ) cat runs ;;
  repos/org/project/actions/runs/90/attempts/1/jobs\?per_page=100 ) cat jobs ;;
  *) exit 1 ;;
esac
""")
        gh.chmod(0o700)
        self.env = dict(GITHUB_REPOSITORY='org/project', GITHUB_SHA='a' * 40, PR_HEAD_SHA='b' * 40,
                        PR_NUMBER='42', GITHUB_RUN_ID='91', WEB_UNITS='true', GITHUB_OUTPUT='out')
        run = dict(head_sha='b' * 40, head_repository={'full_name': 'org/project'},
                   workflow_id=3, path='.github/workflows/development.yml', event='pull_request',
                   pull_requests=[{'number': 42}], run_attempt=1)
        self.current = dict(run, id=91, run_number=11, status='in_progress')
        self.previous = dict(run, id=90, run_number=10, status='completed', conclusion='success')
        self.runs = [self.current, self.previous]
        self.jobs = [passed('Changes', MARKER), passed('CI gate'),
                     web('sites', 'Run Sites unit tests', 'Check Sites types and generated artifacts'),
                     web('play', 'Run the /play web host unit tests', 'Run the /play web host browser tests',
                         'Run Sites browser tests', 'Check the /play web host types')]

    def invoke(self, broken=None):
        (self.root / 'runs').write_text(json.dumps(dict(workflow_runs=self.runs)))
        (self.root / 'jobs').write_text(json.dumps(dict(total_count=len(self.jobs), jobs=self.jobs)))
        if broken:
            (self.root / broken).write_text('incomplete response')
        out = self.root / 'out'
        out.write_text('')
        (self.root / 'calls').write_text('')
        env = dict(os.environ, PATH=f"{self.root}:{os.environ['PATH']}", **self.env)
        subprocess.run([sys.executable, str(SCRIPT)], cwd=self.root, env=env, check=True, capture_output=True)
        self.assertLessEqual(len((self.root / 'calls').read_text().splitlines()), 2)
        return out.read_text()

    def rust_jobs(self):
        names = ['Verify the exact public ENet source pin', 'Render the pull request base for rolling schema tests',
                 'Run backend tests with PostgreSQL and isolated NATS']
        jobs = [passed(f'Rust tests (ubuntu-26.04, {i})', *names) for i in (1, 2, 3)]
        for index, job in enumerate(jobs):
            job['steps'].append(dict(name='Run provisioned auth stress',
                                     conclusion='success' if index == 1 else 'skipped'))
        return jobs

    def test_shell_reuse_requires_both_single_linux_jobs_and_every_check(self):
        smoke = 'smoke (ubuntu-26.04)'
        tooling = 'Tooling tests (ubuntu-26.04)'
        checks = {smoke: ['Evaluate supported systems', 'Start the API and web app without upstream data',
                          'Run Sites end-to-end tests against the development stack'],
                  tooling: ['Check configuration and PostgreSQL lifecycle']}
        original = self.jobs.copy()
        pair = [passed(name, *steps) for name, steps in checks.items()]
        self.jobs = original + pair
        self.assertEqual(self.invoke(), 'run=90\nshell=90\n')
        self.env['GITHUB_SHA'] = 'c' * 40
        self.assertEqual(self.invoke(), '')
        self.env['GITHUB_SHA'] = 'a' * 40
        self.previous['run_attempt'] = 2
        self.assertEqual(self.invoke(), '')
        covered = runpy.run_path(str(SCRIPT))['shell_covered']
        for name, steps in checks.items():
            other = [job for job in pair if job['name'] != name]
            self.assertFalse(covered(other))
            for step in steps:
                for result in ('skipped', 'failure', 'cancelled', None):
                    job = passed(name, *steps)
                    job['steps'][steps.index(step)]['conclusion'] = result
                    self.assertFalse(covered(other + [job]))
                self.assertFalse(covered(other + [passed(name, *steps, step)]))
                self.assertFalse(covered(other + [passed(name, *(s for s in steps if s != step))]))
            self.assertFalse(covered(other + [dict(passed(name, *steps), conclusion='failure')]))
            for extra in (name, name.replace('ubuntu-26.04', 'macos-15')):
                self.assertFalse(covered(pair + [passed(extra, *steps)]))

    def test_reusing_clippy_requires_every_pass_on_the_exact_green_draft(self):
        steps = ['Rustfmt over the workspace', 'Clippy over every workspace target',
                 'Clippy with the TypeScript export types', 'No unused dependencies']
        self.env['RUST_PLAN'] = 'true'
        clippy = passed('Rust clippy', *steps)
        position = len(self.jobs)
        self.jobs.append(clippy)
        self.assertEqual(self.invoke(), 'run=90\n')
        self.jobs.extend(self.rust_jobs())
        self.assertEqual(self.invoke(), 'run=90\nrust=90\nclippy=90\n')
        self.env['GITHUB_SHA'] = 'd' * 40
        self.assertEqual(self.invoke(), '')
        self.env['GITHUB_SHA'] = 'a' * 40
        self.previous['run_attempt'] = 2
        self.assertEqual(self.invoke(), '')
        self.previous['run_attempt'] = 1
        no_clippy = 'run=90\nrust=90\n'
        for result in ['skipped', 'cancelled', 'failure']:
            clippy['conclusion'] = result
            self.assertEqual(self.invoke(), no_clippy)
        clippy['conclusion'] = 'success'
        for index, name in enumerate(steps):
            with self.subTest(step=name):
                for result in ['skipped', 'failure', 'cancelled']:
                    clippy['steps'][index]['conclusion'] = result
                    self.assertEqual(self.invoke(), no_clippy)
                clippy['steps'][index]['conclusion'] = 'success'
                self.jobs[position] = passed('Rust clippy', *(s for s in steps if s != name))
                self.assertEqual(self.invoke(), no_clippy)
                self.jobs[position] = passed('Rust clippy', *steps, name)
                self.assertEqual(self.invoke(), no_clippy)
                self.jobs[position] = clippy
        self.jobs.append(clippy)
        self.assertEqual(self.invoke(), no_clippy)

    def test_clippy_job_still_checks_format_and_unused_dependencies_and_propagates_failures(self):
        workflow = (ROOT / '.github/workflows/development.yml').read_text()
        self.assertIn('draft-clippy: ${{ steps.draft-web.outputs.clippy }}', workflow)
        job = workflow.split('\n  clippy:\n')[1].split('\n  smoke:\n')[0]
        guard = "if: github.run_attempt != '1' || needs.changes.result != 'success' || needs.changes.outputs.draft-clippy == ''"
        for step in ['Restore the Rust dependency cache', 'Clippy over every workspace target',
                     'Clippy with the TypeScript export types']:
            self.assertIn(f'      - name: {step}\n        {guard}\n', job)
        self.assertEqual(job.count(guard), 3)
        for step in ['Rustfmt over the workspace', 'No unused dependencies']:
            self.assertNotIn('        if:', job.split('      - name: ' + step + '\n')[1].split('\n      - ')[0])
        gate = workflow.split('\n  gate:\n')[1]
        self.assertIn('DRAFT_CLIPPY: ${{ needs.changes.outputs.draft-clippy }}', gate)
        script = textwrap.dedent(gate.split('        run: |\n')[1])
        summary = self.root / 'summary'
        env = dict(os.environ, GITHUB_EVENT_NAME='pull_request', CHANGES='success', WEB='skipped',
                   RUST='success', TOOLING='success', SMOKE='success', INDEX_REQUIRED='false',
                   INDEX_RESULT='skipped', GITHUB_STEP_SUMMARY=str(summary), DRAFT_CLIPPY='90',
                   GITHUB_SERVER_URL='https://github.com', GITHUB_REPOSITORY='org/project',
                   DRAFT_RUST='', DRAFT_WEB='')
        for result, attempt in [('success', '1'), ('success', '2'), ('failure', '1'), ('cancelled', '1')]:
            summary.write_text('')
            p = subprocess.run(['bash', '-eo', 'pipefail', '-c', script],
                               env=dict(env, CLIPPY=result, GITHUB_RUN_ATTEMPT=attempt), capture_output=True)
            self.assertEqual(p.returncode == 0, result == 'success')
            self.assertEqual('/actions/runs/90' in summary.read_text(), result == 'success' and attempt == '1')

    def test_rust_needs_the_same_merge_and_exact_successful_shards(self):
        self.jobs += self.rust_jobs()
        self.assertEqual(self.invoke(), 'run=90\n')
        self.env['RUST_PLAN'] = 'true'
        self.assertEqual(self.invoke(), 'run=90\nrust=90\n')
        for entry, expected in [('false', 'run=90\n'), ('', 'run=90\n'), ('unknown', 'run=90\n')]:
            self.env['RUST_PLAN'] = entry
            self.assertEqual(self.invoke(), expected)
        self.env['RUST_PLAN'] = 'true'
        self.env['GITHUB_SHA'] = 'c' * 40
        self.assertEqual(self.invoke(), '')
        self.env['GITHUB_SHA'] = 'a' * 40
        self.previous['run_attempt'] = 2
        self.assertEqual(self.invoke(), '')

    def test_cancelled_draft_then_green_draft_then_a_ready_run_cannot_chain_reuse(self):
        self.env['RUST_PLAN'] = 'true'
        self.jobs += self.rust_jobs()
        # A ready event can cancel an unfinished draft that already has successful jobs.
        self.previous['conclusion'] = 'cancelled'
        self.assertEqual(self.invoke(), '')
        self.previous['conclusion'] = 'success'
        self.assertEqual(self.invoke(), 'run=90\nrust=90\n')
        # The same merge might return to draft and become ready again without another push.
        # Its last success came from a ready run, so it cannot prove fresh draft coverage.
        self.jobs[0] = passed('Changes', MARKER.replace('(draft)', '(ready)'))
        self.assertEqual(self.invoke(), '')

    def test_incomplete_rust_evidence_keeps_rust_running(self):
        self.env['RUST_PLAN'] = 'true'
        regular = self.jobs.copy()
        def check(rows):
            self.jobs = regular + rows
            self.assertEqual(self.invoke(), 'run=90\n')
        rs = self.rust_jobs()
        check(rs[:2])
        check(rs + [rs[0]])
        check([rs[0], rs[0], rs[2]])
        check(rs + [passed('Rust tests (macos-15, 1)')])
        for result in ('failure', 'cancelled', 'skipped', None):
            rows = self.rust_jobs()
            rows[1]['conclusion'] = result
            check(rows)
        for i in range(3):
            for k in range(4):
                rows = self.rust_jobs()
                rows[i]['steps'].pop(k)
                check(rows)
        rows = self.rust_jobs()
        rows[1]['steps'][-1]['conclusion'] = 'skipped'
        check(rows)
        rows = self.rust_jobs()
        rows[0]['steps'][2]['conclusion'] = 'skipped'
        check(rows)
        rows = self.rust_jobs()
        rows[2]['steps'].append(rows[2]['steps'][2])
        check(rows)

    def test_only_the_repeated_backend_step_can_use_a_receipt(self):
        workflow = (ROOT / '.github/workflows/development.yml').read_text()
        self.assertIn('RUST_PLAN: ${{ steps.plan.outputs.rust }}', workflow)
        self.assertIn('draft-rust: ${{ steps.draft-web.outputs.rust }}', workflow)
        rust = workflow.split('\n  rust:\n')[1].split('\n  clippy:\n')[0]
        step = rust.split('      - name: Run backend tests with PostgreSQL and isolated NATS\n')[1].split('\n      - ')[0]
        self.assertIn("        if: github.run_attempt != '1' || needs.changes.result != 'success' || needs.changes.outputs.draft-rust == ''\n", step)
        self.assertEqual(rust.count('needs.changes.outputs.draft-rust'), 1)
        self.assertIn('      - name: Run provisioned auth stress\n        if: matrix.shard == 2\n', rust)
        self.assertIn('      - name: Verify the exact public ENet source pin\n        run:', rust)
        self.assertIn('DRAFT_RUST: ${{ needs.changes.outputs.draft-rust }}', workflow)
        self.assertEqual(workflow.count('needs.changes.outputs.draft-rust'), 2)

    def test_exact_draft_then_changed_merge(self):
        self.assertEqual(self.invoke(), 'run=90\n')
        self.env['GITHUB_SHA'] = 'c' * 40
        self.assertEqual(self.invoke(), '')

    def test_previous_run_must_be_the_immediate_green_draft(self):
        for change in (dict(status='in_progress'), dict(conclusion='failure'), dict(conclusion='cancelled'),
                       dict(run_attempt=2), dict(head_sha='d' * 40), dict(pull_requests=[{'number': 43}]),
                       dict(head_repository={'full_name': 'fork/project'}), dict(workflow_id=5),
                       dict(event='push'), dict(run_number=12), dict(id=None)):
            with self.subTest(change=change):
                self.runs = [self.current, dict(self.previous, **change), self.previous]
                self.assertEqual(self.invoke(), '')
        self.runs = [self.previous]
        self.assertEqual(self.invoke(), '')

    def test_missing_or_incomplete_evidence_runs_web(self):
        for broken in ('runs', 'jobs'):
            self.assertEqual(self.invoke(broken), '')
        original = self.jobs
        for job in original:
            self.jobs = [j for j in original if j != job]
            self.assertEqual(self.invoke(), '')
            self.jobs.append(dict(job, conclusion='skipped'))
            self.assertEqual(self.invoke(), '')
        self.jobs = original
        self.jobs[0] = passed('Changes', MARKER.replace('draft', 'ready'))
        self.assertEqual(self.invoke(), '')
        self.jobs[0] = passed('Changes', MARKER)
        self.jobs[-1]['steps'][0]['conclusion'] = 'skipped'
        self.assertEqual(self.invoke(), '')

    def test_contracts_cannot_replace_full_tests_or_the_reverse(self):
        self.env['WEB_UNITS'] = 'false'
        self.assertEqual(self.invoke(), '')
        self.jobs[2:] = [web('contracts', 'Check the /play web host types', 'Check Sites types and generated artifacts')]
        self.assertEqual(self.invoke(), 'run=90\n')
        for value in ('true', '', 'unknown'):
            self.env['WEB_UNITS'] = value
            self.assertEqual(self.invoke(), '')

    def test_split_requires_both_sites_parts_and_play_units(self):
        self.jobs[2:] = [web('sites', 'Run Sites unit tests'), web('sites-unit-2', 'Run Sites unit tests'),
                         web('play-unit', 'Run the /play web host unit tests', 'Check Sites types and generated artifacts'),
                         web('play', 'Run the /play web host browser tests', 'Run Sites browser tests',
                             'Check the /play web host types')]
        self.assertEqual(self.invoke(), 'run=90\n')
        self.jobs[3]['steps'].clear()
        self.assertEqual(self.invoke(), '')
        self.jobs.pop(3)
        self.jobs.pop(3)
        self.assertEqual(self.invoke(), '')

    def test_only_ready_can_reuse_and_reruns_restore_the_work(self):
        workflow = (ROOT / '.github/workflows/development.yml').read_text()
        changes = workflow.split('\n  changes:\n')[1].split('\n  rust:\n')[0]
        step = changes.split('        id: draft-web\n')[1].split('\n      - ')[0]
        for condition in ["github.event_name == 'pull_request'", "github.event.action == 'ready_for_review'",
                          "github.run_attempt == '1'", "steps.plan.outputs.run == 'true'",
                          "github.event.pull_request.head.repo.full_name == github.repository",
                          "!contains(github.event.pull_request.labels.*.name, 'ci:macos')"]:
            self.assertIn(condition, step)
        self.assertIn('run: python3 tooling/ci-draft-web.py', step)
        self.assertIn('draft-web: ${{ steps.draft-web.outputs.run }}', changes)
        self.assertIn("Select web unit coverage for PR ${{ github.event.pull_request.number }} at ${{ github.sha }} "
                      "(${{ github.event.pull_request.draft && 'draft' || 'ready' }})", changes)
        web, rest = workflow.split('\n  web:\n')[1].split('\n  index-verification:\n')
        self.assertIn("(github.run_attempt != '1' || needs.changes.outputs.draft-web == '')", web)
        self.assertIn("DRAFT_WEB: ${{ needs.changes.outputs.draft-web }}", rest)
        self.assertEqual(workflow.count('needs.changes.outputs.draft-web'), 2)

    def test_shell_reuse_requires_the_same_receipt_and_a_first_attempt(self):
        workflow = (ROOT / '.github/workflows/development.yml').read_text()
        self.assertIn('draft-shell: ${{ steps.draft-web.outputs.shell }}', workflow)
        self.assertIn('DRAFT_SHELL: ${{ needs.changes.outputs.draft-shell }}', workflow)
        self.assertIn('PLAN: ${{ needs.changes.outputs.run }}', workflow)
        for name in ('smoke', 'tooling'):
            job = workflow.split(f'\n  {name}:\n')[1].split('    strategy:')[0]
            self.assertIn("(github.run_attempt != '1' || needs.changes.outputs.draft-shell == '')", job)
        command = textwrap.dedent(workflow.split('\n  gate:\n')[1].split('        run: |\n')[1])
        summary = self.root / 'summary'
        env = dict(os.environ, GITHUB_EVENT_NAME='pull_request', GITHUB_STEP_SUMMARY=str(summary),
                   GITHUB_SERVER_URL='https://github.com', GITHUB_REPOSITORY='org/project', CHANGES='success',
                   RUST='success', CLIPPY='success', TOOLING='skipped', SMOKE='skipped', WEB='skipped',
                   INDEX_REQUIRED='false', INDEX_RESULT='skipped', DRAFT_WEB='90', DRAFT_SHELL='90',
                   GITHUB_RUN_ATTEMPT='1', PLAN='true')
        for change, code, linked in [({}, 0, True), ({'TOOLING': 'success', 'SMOKE': 'success'}, 0, False),
                                     ({'SMOKE': 'success'}, 1, False), ({'TOOLING': 'success'}, 1, False),
                                     ({'SMOKE': 'failure'}, 1, False), ({'SMOKE': 'cancelled'}, 1, False),
                                     ({'TOOLING': 'failure'}, 1, False), ({'TOOLING': 'cancelled'}, 1, False),
                                     ({'DRAFT_SHELL': ''}, 1, False), ({'DRAFT_SHELL': '91'}, 1, False),
                                     ({'DRAFT_WEB': 'x', 'DRAFT_SHELL': 'x'}, 1, False),
                                     ({'GITHUB_RUN_ATTEMPT': '2'}, 1, False),
                                     ({'PLAN': 'false', 'DRAFT_SHELL': ''}, 0, False)]:
            summary.write_text('')
            result = subprocess.run(['bash', '-e', '-c', command], env=dict(env, **change), capture_output=True)
            self.assertEqual(result.returncode, code, change)
            self.assertEqual('Smoke and Tooling passed' in summary.read_text(), linked, change)

    def test_gate_links_the_run_without_masking_failures(self):
        workflow = (ROOT / '.github/workflows/development.yml').read_text()
        command = textwrap.dedent(workflow.split('\n  gate:\n')[1].split('        run: |\n')[1])
        summary = self.root / 'summary'
        env = dict(os.environ, GITHUB_EVENT_NAME='pull_request', GITHUB_STEP_SUMMARY=str(summary),
                   GITHUB_SERVER_URL='https://github.com', GITHUB_REPOSITORY='org/project', CHANGES='success',
                   RUST='success', CLIPPY='success', TOOLING='success', SMOKE='success', WEB='skipped',
                   INDEX_REQUIRED='false', INDEX_RESULT='skipped', DRAFT_WEB='90')
        for changes, code, linked in [({}, 0, True), ({'DRAFT_WEB': ''}, 0, False),
                                      ({'SMOKE': 'failure'}, 1, True), ({'WEB': 'failure'}, 1, False)]:
            summary.write_text('')
            result = subprocess.run(['bash', '-e', '-c', command], env=dict(env, **changes), capture_output=True)
            self.assertEqual(result.returncode, code)
            self.assertEqual('https://github.com/org/project/actions/runs/90' in summary.read_text(), linked)
        for rust, attempt, code, linked in [('success', '1', 0, True), ('failure', '1', 1, False),
                                             ('cancelled', '1', 1, False), ('success', '2', 0, False)]:
            summary.write_text('')
            result = subprocess.run(['bash', '-e', '-c', command],
                                    env=dict(env, GITHUB_RUN_ATTEMPT=attempt, DRAFT_WEB='', DRAFT_RUST='90', RUST=rust),
                                    capture_output=True)
            self.assertEqual(result.returncode, code)
            self.assertEqual('https://github.com/org/project/actions/runs/90' in summary.read_text(), linked)
