"""Find completed Web, backend, Clippy and dev shell coverage for the exact merge just marked ready for review."""
from collections import Counter
import json
import os
import subprocess


def api(path):
    response = subprocess.run(['gh', 'api', f"repos/{os.environ['GITHUB_REPOSITORY']}/actions/{path}"],
                              capture_output=True, timeout=5, check=True)
    return json.loads(response.stdout)


def covered(jobs, units):
    # Job success alone does not say whether a conditional test step ran.
    web = [j for j in jobs if j['name'].startswith('Web tests and contracts')]
    names = sorted(j['name'] for j in web)
    required = ['Check the /play web host types', 'Check Sites types and generated artifacts']
    if units == 'true':
        apps = ['play', 'sites']
        required += ['Run Sites unit tests', 'Run the /play web host unit tests',
                     'Run the /play web host browser tests', 'Run Sites browser tests']
        if len(web) == 4:
            apps = ['play', 'play-unit', 'sites', 'sites-unit-2']
            required.append('Run Sites unit tests')
    elif units == 'false':
        apps = ['contracts']
    else:
        return False
    if names != [f'Web tests and contracts ({app})' for app in apps]:
        return False
    if any(j['conclusion'] != 'success' for j in web):
        return False
    actual = Counter(s['name'] for job in web for s in job['steps'] if s['conclusion'] == 'success')
    return all(actual[name] == count for name, count in Counter(required).items())


def rust_covered(jobs):
    """Accept the three Linux shards only, including both provisioned checks."""
    shards = sorted((job for job in jobs if job['name'].startswith('Rust tests')),
                    key=lambda job: job['name'])
    if len(shards) != 3:
        return False
    for i, job in enumerate(shards, 1):
        if job['name'] != f'Rust tests (ubuntu-26.04, {i})' or job['conclusion'] != 'success':
            return False
        required = {
            'Verify the exact public ENet source pin': 'success',
            'Render the pull request base for rolling schema tests': 'success',
            'Run backend tests with PostgreSQL and isolated NATS': 'success',
            'Run provisioned auth stress': 'success' if i == 2 else 'skipped',
        }
        for name, result in required.items():
            if [s['conclusion'] for s in job['steps'] if s['name'] == name] != [result]:
                return False
    return True


def clippy_covered(jobs):
    """Both lint modes must have actually run in one successful Clippy job."""
    matches = [job for job in jobs if job['name'] == 'Rust clippy']
    if len(matches) != 1 or matches[0]['conclusion'] != 'success':
        return False
    required = ['Rustfmt over the workspace', 'Clippy over every workspace target',
                'Clippy with the TypeScript export types', 'No unused dependencies']
    return all([step['conclusion'] for step in matches[0]['steps'] if step['name'] == name] == ['success']
               for name in required)


def shell_covered(jobs):
    """Smoke and Tooling share one Linux-only plan. Require both complete suites."""
    required = {
        'smoke (ubuntu-26.04)': ['Evaluate supported systems', 'Start the API and web app without upstream data',
                                'Run Sites end-to-end tests against the development stack'],
        'Tooling tests (ubuntu-26.04)': ['Check configuration and PostgreSQL lifecycle'],
    }
    matches = [job for job in jobs if job['name'].startswith(('smoke', 'Tooling tests'))]
    if sorted(job['name'] for job in matches) != sorted(required):
        return False
    for job in matches:
        if job['conclusion'] != 'success':
            return False
        for name in required[job['name']]:
            if [s['conclusion'] for s in job['steps'] if s['name'] == name] != ['success']:
                return False
    return True


def draft_run():
    env = os.environ
    head = env['PR_HEAD_SHA']
    # Never search past a newer, failed, incomplete or retried run for an older success.
    runs = api(f'workflows/development.yml/runs?event=pull_request&head_sha={head}&per_page=2')['workflow_runs']
    if len(runs) < 2:
        return
    current, previous = runs[:2]
    if (current['id'] != int(env['GITHUB_RUN_ID']) or current['run_number'] <= previous['run_number']
            or current['workflow_id'] != previous['workflow_id'] or previous['status'] != 'completed'
            or previous['conclusion'] != 'success'):
        return
    number = int(env['PR_NUMBER'])
    for run in (current, previous):
        if (run['event'] != 'pull_request' or run['path'] != '.github/workflows/development.yml'
                or run['head_repository']['full_name'] != env['GITHUB_REPOSITORY'] or run['head_sha'] != head
                or run['run_attempt'] != 1 or [p['number'] for p in run['pull_requests']] != [number]):
            return
    prior = int(previous['id'])
    response = api(f'runs/{prior}/attempts/1/jobs?per_page=100')
    jobs = response['jobs']
    if len(jobs) != response['total_count']:
        return
    # The runs API gives the branch head. GitHub expanded this step name with the merge SHA.
    marker = f"Select web unit coverage for PR {number} at {env['GITHUB_SHA']} (draft)"
    changes = [j for j in jobs if j['name'] == 'Changes' and j['conclusion'] == 'success']
    if len(changes) != 1 or not any(s['name'] == marker and s['conclusion'] == 'success'
                                    for s in changes[0]['steps']):
        return
    if (any(j['name'] == 'CI gate' and j['conclusion'] == 'success' for j in jobs)
            and covered(jobs, env['WEB_UNITS'])):
        rust = env.get('RUST_PLAN') == 'true' and rust_covered(jobs)
        return prior, rust, rust and clippy_covered(jobs), shell_covered(jobs)


if __name__ == '__main__':
    try:
        proof = draft_run()
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError):
        proof = None
    if proof:
        prior, rust, clippy, shell = proof
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            print(f'run={prior}', file=output)
            if rust:
                print(f'rust={prior}', file=output)
            if clippy:
                print(f'clippy={prior}', file=output)
            if shell:
                print(f'shell={prior}', file=output)
        suites = 'Web and backend' if rust else 'Web'
        if clippy:
            suites = 'Web, backend and Clippy'
        if shell:
            print(f'Smoke and Tooling coverage verified in draft run {prior}.')
        print(f'{suites} coverage verified in draft run {prior}.')
    else:
        print('No matching draft coverage verified. Running Web.')
