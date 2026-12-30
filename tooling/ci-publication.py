#!/usr/bin/env python3
"""Skip superseded main pushes after acquiring a non-cancelable publication slot."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess


def api(path):
    return json.loads(subprocess.check_output(
        ['gh', 'api', f'repos/{os.environ["GITHUB_REPOSITORY"]}/{path}'], text=True, timeout=60))


def bevy_ci():
    spec = importlib.util.spec_from_file_location('bevy_ci', Path(__file__).with_name('bevy-ci.py'))
    ci = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ci)
    return ci


def consumer_changed(base, head, consumer):
    return bevy_ci().consumer_changed(base, head, consumer)


def images_published(revision):
    return bevy_ci().images_published(os.environ['GITHUB_REPOSITORY'], revision)


def current():
    # Tags and explicitly requested manual releases are never superseded by a push.
    event = os.environ['GITHUB_EVENT_NAME']
    if event == 'workflow_run':
        run_id, revision = os.environ['SOURCE_RUN'], os.environ['SOURCE_SHA']
    else:
        run_id, revision = os.environ['GITHUB_RUN_ID'], os.environ['GITHUB_SHA']
    if event not in ('push', 'workflow_run') or os.environ['GITHUB_REF'] != 'refs/heads/main':
        return True
    run = api(f'actions/runs/{run_id}')
    if (run['event'] != 'push' or run['head_branch'] != 'main'
            or run['head_sha'] != revision):
        raise ValueError('Publication run does not match this checkout')
    workflow = ('.github/workflows/apis-sites-main.yml' if os.environ.get('SOURCE_CONSUMER') == 'images'
                else '.github/workflows/bevy-explorer-ci.yml')
    if event == 'workflow_run' and (run.get('status') != 'completed' or run.get('conclusion') != 'success'
            or run.get('path') != workflow
            or run.get('head_repository', {}).get('full_name') != os.environ['GITHUB_REPOSITORY']):
        raise ValueError('Publication source is no longer a successful trusted CI run')
    if event == 'workflow_run' and run.get('run_attempt') != int(os.environ['SOURCE_ATTEMPT']):
        raise ValueError('Publication source attempt changed; wait for its new completion')
    # Use the latest triggered push, not branch HEAD: a newer docs-only commit may
    # not trigger this workflow. A newer successful build must not be rolled back.
    runs = api(f'actions/workflows/{run["workflow_id"]}/runs?branch=main&event=push&per_page=100')['workflow_runs']
    if not runs:
        raise ValueError('GitHub returned no main push runs; refusing publication')
    # Main runs are serialized: a newer first attempt still pending or failed has published nothing,
    # while a re-run may hide an earlier attempt that did.
    newer = [row for row in runs if row['run_number'] > run['run_number']
             and (row['conclusion'] == 'success' or row['run_attempt'] > 1)]
    if event == 'workflow_run':
        # A sites-only push must not discard the last headless release merely
        # because the producer DAG now also schedules image consumers.
        # A main image build can pass before its web producer does, and is then never published:
        # only a newer build whose images reached the registry replaces this one.
        consumer = os.environ['SOURCE_CONSUMER']
        return not any(consumer_changed(revision, row['head_sha'], consumer)
                       and (consumer != 'images' or images_published(row['head_sha']))
                       for row in newer)
    return not newer


def main():
    allowed = current()
    with Path(os.environ['GITHUB_OUTPUT']).open('a') as output:
        output.write(f'publish={str(allowed).lower()}\n')
    print('Publishing this run.' if allowed else 'Skipping publication: a newer successful main run supersedes this run.')


if __name__ == '__main__':
    main()
