#!/usr/bin/env python3
"""Post to Slack when a main run of a CI workflow starts failing a job, stays red or recovers.

Run by .github/workflows/main-ci-alerts.yml after each completed attempt of a main run. Each attempt is compared with
main's state before it: the newest earlier attempt of the same run that passed or failed, else the run before it.
Without SLACK_WEBHOOK it prints the message.
"""
import http.client
import json
import os
import time
import urllib.error
import urllib.request

GATES = {'Explorer CI gate'}
NO_JOB = '(no failed job listed)'
REMINDERS = {4, 8, 16}
RESULTS = ('success', 'failure', 'startup_failure')


def retried(call):
    for attempt in range(3):
        try:
            return call()
        except urllib.error.HTTPError as exc:
            if (exc.code != 429 and exc.code < 500) or attempt == 2:
                raise
        except (OSError, http.client.HTTPException):
            if attempt == 2:
                raise
        time.sleep(10 * (attempt + 1))


def github(token):
    def get(path):
        def call():
            request = urllib.request.Request(f'https://api.github.com/{path}', headers={
                'Authorization': f'Bearer {token}', 'Accept': 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28'})
            with urllib.request.urlopen(request, timeout=30) as response:
                return json.load(response)
        return retried(call)
    return get


def escape(text):
    return text.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def is_result(run):
    return run['status'] == 'completed' and run['conclusion'] in RESULTS


def newest_result(repo, run_id, attempt, get):
    """The newest attempt of a run, at or before `attempt`, that passed or failed."""
    for number in range(attempt, 0, -1):
        result = get(f'repos/{repo}/actions/runs/{run_id}/attempts/{number}')
        if is_result(result):
            return result
    return None


def finished(repo, run, get):
    """A listed run's newest attempt that passed or failed."""
    if is_result(run):
        return run
    return newest_result(repo, run['id'], run['run_attempt'] - 1, get) if run['run_attempt'] > 1 else None


def results_before(repo, listed, run, get):
    """Main's results before `run`, newest first: its own newest earlier finished attempt, then each older run's."""
    if run['run_attempt'] > 1:
        earlier = newest_result(repo, run['id'], run['run_attempt'] - 1, get)
        if earlier:
            yield earlier
    for item in sorted((item for item in listed if item['id'] < run['id']), key=lambda item: item['id'], reverse=True):
        result = finished(repo, item, get)
        if result:
            yield result


def failed_jobs(repo, run, get):
    data = get(f'repos/{repo}/actions/runs/{run["id"]}/attempts/{run["run_attempt"]}/jobs?per_page=100')
    if data['total_count'] > len(data['jobs']):
        raise ValueError(f'run {run["id"]} lists more than {len(data["jobs"])} jobs')
    # On main a cancelled job hit its time limit: no main run cancels a running one and no matrix fails fast.
    failed = {job['name'] for job in data['jobs'] if job['conclusion'] in ('failure', 'timed_out', 'cancelled')}
    return failed or {NO_JOB}


def shown(jobs):
    return ', '.join(map(escape, sorted(jobs - GATES or jobs)))


def describe(run):
    subject = escape(((run.get('head_commit') or {}).get('message') or '').split('\n', 1)[0])
    attempt = f' attempt {run["run_attempt"]}' if run['run_attempt'] > 1 else ''
    link = f'{run["html_url"]}/attempts/{run["run_attempt"]}'
    return f'<{link}|run {run["run_number"]}{attempt}> at `{run["head_sha"][:9]}` {subject}'.rstrip()


def compare(repo, base, head, label):
    if base['head_sha'] == head['head_sha']:
        return 'same commit, re-run'
    return f'<https://github.com/{repo}/compare/{base["head_sha"]}...{head["head_sha"]}|{label}>'


def failed_runs(count, exact):
    return f'{"" if exact else "at least "}{count} failed run{"" if count == 1 else "s"}'


def message(repo, run, before, get):
    """The Slack text for `run` given main's results before it (newest first), or None."""
    name = escape(run['name'])
    before = iter(before)
    previous = next(before, None)
    reds, green = 0, previous
    if previous is not None and previous['conclusion'] != 'success':
        reds, green = 1, None
        for older in before:
            if older['conclusion'] == 'success':
                green = older
                break
            reds += 1
    if run['conclusion'] == 'success':
        if not reds:
            return None
        return (f':large_green_circle: *{name} is green again on main* after {failed_runs(reds, green is not None)}: '
                f'{describe(run)}')
    now = failed_jobs(repo, run, get)
    started = now - (failed_jobs(repo, previous, get) if reds else set())
    if started:
        lines = [f':red_circle: *{name} on main: {shown(started)} started failing*', describe(run)]
        if previous is not None:
            lines.append(compare(repo, previous, run, 'changes since the previous run'))
        return '\n'.join(lines)
    if green is not None and previous['id'] != run['id'] and reds + 1 in REMINDERS:
        return '\n'.join([f':red_circle: *{name} still red on main after {reds + 1} runs*: {shown(now)}',
                          describe(run), compare(repo, green, run, 'changes since the last green run')])
    return None


def post(text):
    webhook = os.environ.get('SLACK_WEBHOOK', '')
    print(text)
    if not webhook:
        if os.environ.get('GITHUB_EVENT_NAME') == 'workflow_run':
            print('::warning::SLACK_CI_ALERTS_WEBHOOK is not set: the message was not posted.')
        return
    body = json.dumps({'text': text}).encode()

    def call():
        request = urllib.request.Request(webhook, data=body, headers={'Content-Type': 'application/json'})
        with urllib.request.urlopen(request, timeout=30):
            pass
    try:
        retried(call)
    except urllib.error.HTTPError as exc:
        raise SystemExit(f'Slack refused the message: HTTP {exc.code}') from None
    except ValueError:
        raise SystemExit('SLACK_CI_ALERTS_WEBHOOK is not a valid URL') from None
    except (OSError, http.client.HTTPException) as exc:
        raise SystemExit(f'Slack did not take the message: {type(exc).__name__}') from None


def evaluate(repo, run_id, attempt, get):
    if not attempt:
        attempt = get(f'repos/{repo}/actions/runs/{run_id}')['run_attempt']
    path = f'repos/{repo}/actions/runs/{run_id}/attempts/{attempt}'
    run = get(path)
    if run['event'] != 'push' or run['head_branch'] != 'main':
        print(f'Run {run_id} is not a main push run: nothing to report.')
        return None
    for wait in (10, 20):
        if run['status'] == 'completed':
            break
        time.sleep(wait)
        run = get(path)
    if run['status'] != 'completed':
        raise LookupError(f'run {run_id} attempt {attempt} is still {run["status"]}')
    if not is_result(run):
        print(f'Run {run_id} attempt {attempt} neither passed nor failed: nothing to report.')
        return None
    listed = get(f'repos/{repo}/actions/workflows/{run["workflow_id"]}/runs'
                 '?branch=main&event=push&per_page=100')['workflow_runs']
    if attempt > 1 and any(item['id'] > run_id and finished(repo, item, get) for item in listed):
        print(f'A newer main run has a result: re-running run {run_id} does not change main.')
        return None
    return message(repo, run, results_before(repo, listed, run, get), get)


def main(get=None):
    repo, run_id = os.environ['GITHUB_REPOSITORY'], int(os.environ['RUN_ID'])
    attempt = int(os.environ.get('RUN_ATTEMPT') or 0)
    get = get or github(os.environ['GH_TOKEN'])
    try:
        text = evaluate(repo, run_id, attempt, get)
    except (OSError, ValueError, LookupError, TypeError, AttributeError, http.client.HTTPException) as exc:
        conclusion = os.environ.get('CONCLUSION')
        if conclusion not in RESULTS or attempt > 1:
            raise
        name = escape(os.environ.get('WORKFLOW_NAME') or 'CI')
        icon, verb = ('large_green_circle', 'passed') if conclusion == 'success' else ('red_circle', 'failed')
        text = (f':{icon}: *{name} {verb} on main*: <https://github.com/{repo}/actions/runs/{run_id}/attempts/'
                f'{attempt}|run {run_id}> (not compared with earlier runs: {type(exc).__name__})')
    if text is None:
        print('Nothing changed: no message.')
        return
    post(text)


if __name__ == '__main__':
    main()
