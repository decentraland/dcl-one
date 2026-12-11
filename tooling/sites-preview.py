#!/usr/bin/env python3
"""Build, verify and reconcile disposable Sites/API pull-request previews.

Only the export command runs in a PR checkout. All other commands run from the
default branch, and never execute a program, hook or container from an artifact.
"""
import argparse
from datetime import datetime, timedelta, timezone
import gzip
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import time
import urllib.request
import zipfile

WORKFLOW = '.github/workflows/bevy-explorer-ci.yml'
ARTIFACT = 'sites-preview-amd64'
FILES = ('metadata.json', 'apis.tar', 'sites.tar', 'gateway.tar')
MAX_ARCHIVE = 12 * 1024**3
MAX_SCAN = 32 * 1024**3
PREFIX = 'dcl-one-preview-pr-'
MARKER = '<!-- sites-preview -->'
SPEC = importlib.util.spec_from_file_location('preview_stack', Path(__file__).with_name('sites-preview-stack.py'))
stack_template = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(stack_template)


class Refuse(Exception):
    pass


def command(argv, **kwargs):
    result = subprocess.run(argv, capture_output=True, **kwargs)
    if result.returncode:
        # Never print subprocess output: it may contain a credential or a name
        # supplied by an untrusted archive, image or HTTP response.
        raise Refuse(f'{argv[0]} {argv[1]} failed; inspect that service separately')
    return result.stdout


def gh(path, method='GET', body=None):
    args = ['gh', 'api', '--method', method, path]
    if body is not None:
        args += ['--input', '-']
    return json.loads(command(args, input=json.dumps(body).encode() if body is not None else None))


def aws(service, operation, **values):
    args = ['aws', service, operation, '--output', 'json', '--no-cli-pager']
    for key, value in values.items():
        args += ['--' + key.replace('_', '-'),
                 json.dumps(value) if isinstance(value, (list, dict)) else str(value)]
    raw = command(args)
    return json.loads(raw) if raw.strip() else {}


def sha256(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def eligible(pr, repo):
    return (pr.get('state') == 'open' and not pr.get('draft')
            and pr.get('author_association') in ('MEMBER', 'OWNER')
            and (pr.get('head', {}).get('repo') or {}).get('full_name') == repo
            and re.fullmatch('[0-9a-f]{40}', pr.get('head', {}).get('sha', '')) is not None)


def metadata_valid(meta, repo, pr, head):
    return (isinstance(meta, dict) and meta.get('repository') == repo and meta.get('pr') == pr
            and meta.get('head') == head and re.fullmatch('[0-9a-f]{40}', meta.get('revision', '')) is not None)


def export(directory):
    event = json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_text())
    pr, repo = event['pull_request'], os.environ['GITHUB_REPOSITORY']
    if not eligible(pr, repo):
        raise Refuse('Only open, non-draft organization-member PRs from this repository produce previews')
    revision = os.environ['GITHUB_SHA']
    if not re.fullmatch('[0-9a-f]{40}', revision):
        raise Refuse('Invalid image revision')
    directory.mkdir(parents=True, exist_ok=True)
    for name in ('apis', 'sites', 'gateway'):
        image = f'foundation-{name}:nix'
        info = json.loads(command(['docker', 'image', 'inspect', image]))[0]
        if (info['Architecture'] != 'amd64' or info['Os'] != 'linux'
                or info['Config']['Labels']['org.opencontainers.image.revision'] != revision):
            raise Refuse('A preview image has the wrong architecture or revision')
        # save runs Docker's serializer, never code from the image.
        with (directory / f'{name}.tar').open('wb') as output:
            saved = subprocess.run(['docker', 'save', image], stdout=output, stderr=subprocess.PIPE)
        if saved.returncode:
            raise Refuse('Could not export a tested image')
    meta = {'repository': repo, 'pr': event['number'], 'head': pr['head']['sha'], 'revision': revision}
    (directory / 'metadata.json').write_text(json.dumps(meta))
    if sum(path.stat().st_size for path in directory.iterdir()) > MAX_ARCHIVE:
        raise Refuse('Preview images exceed the archive budget')


def environment_ready(repo):
    env = gh(f'repos/{repo}/environments/sites-preview')
    policy = env.get('deployment_branch_policy') or {}
    branches = gh(f'repos/{repo}/environments/sites-preview/deployment-branch-policies')
    if (env.get('can_admins_bypass') is not False or policy.get('custom_branch_policies') is not True
            or policy.get('protected_branches') is not False
            or [(p.get('name'), p.get('type', 'branch')) for p in branches.get('branch_policies', [])]
            != [('main', 'branch')]):
        raise Refuse('Create a main-only sites-preview environment with no administrator bypass before enabling previews')


def source(repo, run_id):
    run = gh(f'repos/{repo}/actions/runs/{run_id}')
    if (run.get('path') != WORKFLOW or run.get('event') != 'pull_request'
            or run.get('status') != 'completed' or run.get('conclusion') != 'success'
            or (run.get('head_repository') or {}).get('full_name') != repo
            or len(run.get('pull_requests', [])) != 1):
        raise Refuse('The producer must be a successful same-repository PR build')
    number = run['pull_requests'][0]['number']
    pr = gh(f'repos/{repo}/pulls/{number}')
    if not eligible(pr, repo) or pr['head']['sha'] != run.get('head_sha'):
        raise Refuse('The pull request is ineligible or has moved beyond this build')
    artifacts = gh(f'repos/{repo}/actions/runs/{run_id}/artifacts?per_page=100')['artifacts']
    artifacts = [a for a in artifacts if a['name'] == ARTIFACT and not a['expired']]
    if len(artifacts) != 1:
        raise Refuse('The producer has no unique live preview artifact')
    artifact = artifacts[0]
    if (artifact.get('workflow_run', {}).get('head_sha') != run['head_sha']
            or artifact.get('workflow_run', {}).get('id') != run['id']
            or artifact['size_in_bytes'] > MAX_ARCHIVE
            or not re.fullmatch('sha256:[0-9a-f]{64}', artifact.get('digest', ''))):
        raise Refuse('The preview artifact identity or size is invalid')
    return pr, artifact


def extract(archive, directory, names=FILES):
    with zipfile.ZipFile(archive) as zipped:
        entries = zipped.infolist()
        if (sorted(e.filename for e in entries) != sorted(names)
                or any(e.is_dir() or (e.external_attr >> 16) & 0o170000 not in (0, 0o100000)
                       or e.flag_bits & 1 for e in entries)
                or sum(e.file_size for e in entries) > MAX_ARCHIVE):
            raise Refuse('Unexpected preview archive entries or size')
        if any(zipped.getinfo(name).file_size > 8192 for name in names if name.endswith('.json')):
            raise Refuse('Preview metadata exceeds its budget')
        directory.mkdir(parents=True, exist_ok=True)
        # Fixed names, no extractall, no paths or links chosen by the PR.
        for name in names:
            with zipped.open(name) as incoming, (directory / name).open('wb') as output:
                shutil.copyfileobj(incoming, output, 1024 * 1024)


def decode(directory, target):
    """Materialize bounded scan chunks; never unpack a PR-selected path or link.

    Raw metadata, archives and gzip payloads are all covered. Overlap preserves
    encoded keys and ordinary URL tokens across chunk boundaries. No key is
    present in this job. The trusted key job treats these files only as data.
    """
    target.mkdir(parents=True, exist_ok=False)
    total, count = 0, 0

    def chunks(stream):
        nonlocal total, count
        tail = b''
        while chunk := stream.read(4 * 1024 * 1024):
            total += len(chunk)
            if total > MAX_SCAN:
                raise Refuse('Image scan exceeded its decompression budget')
            (target / f'{count:06d}').write_bytes(tail + chunk)
            count += 1
            tail = chunk[-4096:]

    for name in FILES:
        path = directory / name
        with path.open('rb') as stream:
            chunks(stream)
        if name.endswith('.tar'):
            with tarfile.open(path, 'r:') as archive:
                members = 0
                for entry in archive:
                    members += 1
                    if members > 100000 or entry.size > MAX_ARCHIVE:
                        raise Refuse('Unexpected image archive member')
                    if entry.isdir():
                        continue
                    if not entry.isfile():
                        raise Refuse('Unexpected image archive member')
                    with archive.extractfile(entry) as member:
                        prefix = member.read(6)
                        member.seek(0)
                        if prefix.startswith(b'\x1f\x8b'):
                            with gzip.GzipFile(fileobj=member) as uncompressed:
                                chunks(uncompressed)
                        elif prefix.startswith((b'\x28\xb5\x2f\xfd', b'BZh', b'\xfd7zXZ')):
                            raise Refuse('Unsupported image layer compression')


def seal(directory):
    # Called only after the separate key job succeeds, in a job without a key.
    checked = {name: sha256(directory / name) for name in FILES}
    (directory / 'checked.json').write_text(json.dumps(checked))
    if (directory / 'producer.json').exists():
        (directory / 'clearance.json').write_text(json.dumps({
            'metadata': json.loads((directory / 'metadata.json').read_text()),
            'producer': json.loads((directory / 'producer.json').read_text()), 'checked': checked}))


def output(**values):
    if path := os.environ.get('GITHUB_OUTPUT'):
        with open(path, 'a') as stream:
            for key, value in values.items():
                stream.write(f'{key}={str(value).lower() if isinstance(value, bool) else value}\n')


def comments(repo, number):
    # Bot comments only: another writer cannot suppress publication or replace its link.
    items = json.loads(command(['gh', 'api', '--paginate', '--slurp',
                               f'repos/{repo}/issues/{number}/comments?per_page=100']))
    return [c for page in items for c in page if c.get('user', {}).get('login') == 'github-actions[bot]'
            and MARKER in c.get('body', '')]


def comment(repo, number, text):
    existing = comments(repo, number)
    body = {'body': MARKER + '\n' + text}
    if existing:
        gh(f'repos/{repo}/issues/comments/{existing[0]["id"]}', 'PATCH', body)
    else:
        gh(f'repos/{repo}/issues/{number}/comments', 'POST', body)


def prepare(directory, repo, run_id):
    environment_ready(repo)
    output(configured=True)
    try:
        pr, artifact = source(repo, run_id)
    except Refuse:
        print('::notice::No eligible current website preview build')
        return
    archive = directory / 'source.zip'
    directory.mkdir(parents=True, exist_ok=True)
    # gh handles GitHub's signed download redirect without forwarding its API token.
    with archive.open('wb') as stream:
        done = subprocess.run(['gh', 'api', f'repos/{repo}/actions/artifacts/{artifact["id"]}/zip'],
                              stdout=stream, stderr=subprocess.PIPE)
    if done.returncode or archive.stat().st_size > MAX_ARCHIVE:
        raise Refuse('Could not download a bounded preview artifact')
    if 'sha256:' + sha256(archive) != artifact['digest']:
        raise Refuse('Preview download does not match the artifact digest')
    extract(archive, directory / 'checked')
    archive.unlink()
    meta = json.loads((directory / 'checked/metadata.json').read_text())
    if not metadata_valid(meta, repo, pr['number'], pr['head']['sha']):
        raise Refuse('Preview metadata does not identify the current tested PR')
    (directory / 'checked/producer.json').write_text(json.dumps({
        'run': int(run_id), 'artifact': artifact['id'], 'digest': artifact['digest']}))
    output(artifact=True)


SCAN_WORKFLOW = '.github/workflows/sites-preview-key-scan.yml'
CLEARED_ARTIFACT = 'sites-preview-cleared'
CLEARED_FILES = FILES + ('checked.json', 'producer.json')


def cleared_source(repo, run_id):
    run = gh(f'repos/{repo}/actions/runs/{run_id}')
    if (run.get('path') != SCAN_WORKFLOW or run.get('event') != 'workflow_run'
            or run.get('status') != 'completed' or run.get('conclusion') != 'success'
            or (run.get('head_repository') or {}).get('full_name') != repo):
        raise Refuse('Only the successful trusted whole-image scan can clear a preview')
    artifacts = gh(f'repos/{repo}/actions/runs/{run_id}/artifacts?per_page=100')['artifacts']
    result = []
    for name, limit in ((CLEARED_ARTIFACT, MAX_ARCHIVE), ('sites-preview-clearance', 65536)):
        items = [a for a in artifacts if a['name'] == name and not a['expired']]
        if (len(items) != 1 or items[0]['size_in_bytes'] > limit
                or not re.fullmatch('sha256:[0-9a-f]{64}', items[0].get('digest', ''))
                or items[0].get('workflow_run', {}).get('id') != run['id']):
            raise Refuse('No unique bounded clearance artifact belongs to the trusted scan')
        result.append(items[0])
    return result


def download(artifact, repo, archive, target, names):
    with archive.open('wb') as stream:
        done = subprocess.run(['gh', 'api', f'repos/{repo}/actions/artifacts/{artifact["id"]}/zip'],
                              stdout=stream, stderr=subprocess.PIPE)
    if done.returncode or archive.stat().st_size > min(MAX_ARCHIVE, artifact['size_in_bytes'] + 65536):
        raise Refuse('Cleared artifact download failed its size check')
    if 'sha256:' + sha256(archive) != artifact['digest']:
        raise Refuse('Cleared artifact download failed its digest check')
    extract(archive, target, names)
    archive.unlink()


def prepare_cleared(directory, repo, run_id):
    environment_ready(repo)
    output(configured=True)
    if run_id:
        candidates = [run_id]
    else:
        runs = gh(f'repos/{repo}/actions/workflows/sites-preview-key-scan.yml/runs?event=workflow_run&status=success&per_page=100')
        candidates = [r['id'] for r in reversed(runs['workflow_runs'])]
    for candidate in candidates:
        try:
            artifact, receipt = cleared_source(repo, candidate)
        except Refuse:
            continue
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / 'summary'
        if target.exists():
            shutil.rmtree(target)
        # Only a small attestation is read while selecting a queued candidate.
        # Image archives are downloaded once a current unpublished PR is chosen.
        download(receipt, repo, directory / 'summary.zip', target, ('clearance.json',))
        clearance = json.loads((target / 'clearance.json').read_text())
        producer = clearance['producer']
        try:
            pr, original = source(repo, producer['run'])
        except Refuse:
            continue
        if original['id'] != producer['artifact'] or original['digest'] != producer['digest']:
            raise Refuse('Clearance does not identify the exact tested producer artifact')
        meta = clearance['metadata']
        if not metadata_valid(meta, repo, pr['number'], pr['head']['sha']):
            raise Refuse('Cleared metadata does not identify the current PR')
        stamp = f'<!-- sites-preview-ready:{pr["head"]["sha"]} -->'
        if not run_id and any(stamp in c['body'] for c in comments(repo, pr['number'])):
            continue
        target = directory / 'checked'
        download(artifact, repo, directory / 'cleared.zip', target, CLEARED_FILES)
        if (json.loads((target / 'producer.json').read_text()) != producer
                or json.loads((target / 'metadata.json').read_text()) != meta
                or json.loads((target / 'checked.json').read_text()) != clearance['checked']):
            raise Refuse('Cleared archives do not match their producer attestation')
        verify_receipt(target)
        output(artifact=True)
        return
    print('::notice::No current cleared website preview build')


def verify_receipt(directory):
    checked = json.loads((directory / 'checked.json').read_text())
    if set(checked) != set(FILES) or any(sha256(directory / name) != checked[name] for name in FILES):
        raise Refuse('The publisher received different bytes than the trusted scan')


def active_stacks():
    # CLI pagination is enabled. Pending deletions still count toward capacity.
    values = aws('cloudformation', 'describe-stacks').get('Stacks', [])
    return [s for s in values if s['StackName'].startswith(PREFIX)
            and s.get('StackStatus') != 'DELETE_COMPLETE']


def tags(stack):
    return {v['Key']: v['Value'] for v in stack.get('Tags', [])}


def stale(stack, pr, repo, now):
    state = tags(stack)
    expiry = datetime.fromisoformat(state['ExpiresAt'])
    if expiry.tzinfo is None:
        raise Refuse('A preview has an invalid expiry; no new resources will be allocated')
    return not eligible(pr, repo) or expiry <= now


def reconcile(repo, now):
    for stack in active_stacks():
        if stack['StackStatus'] == 'DELETE_IN_PROGRESS':
            continue
        state = tags(stack)
        if state.get('Repository') != repo or not re.fullmatch('[1-9][0-9]*', state.get('PullRequest', '')):
            raise Refuse('A preview stack has unknown ownership; refusing to allocate more')
        number = int(state['PullRequest'])
        pr = gh(f'repos/{repo}/pulls/{number}')
        failed = stack['StackStatus'] in ('ROLLBACK_COMPLETE', 'CREATE_FAILED', 'ROLLBACK_FAILED', 'DELETE_FAILED')
        if failed or stale(stack, pr, repo, now):
            aws('cloudformation', 'delete-stack', stack_name=stack['StackName'])
            if not failed:
                comment(repo, number, 'This preview has expired or the PR is closed. Its temporary website and test data are being removed.\n\n'
                        f'<!-- sites-preview-ready:{state["Head"]} -->')


def probe(url, revision):
    if not re.fullmatch(r'https://[a-z0-9]+\.cloudfront\.net', url):
        raise Refuse('The preview must have its own CloudFront origin')
    for path in ('/', '/shop', '/events', '/create', '/health', '/content/status'):
        with urllib.request.urlopen(url + path, timeout=30) as response:
            body = response.read(8 * 1024 * 1024)
            if (response.status != 200 or response.headers.get('X-Dcl-Preview-Revision') != revision
                    or 'noindex' not in response.headers.get('X-Robots-Tag', '')):
                raise Refuse('The preview did not pass its public response checks')
            if path == '/' and f'"commitHash":"{revision}"'.encode() not in body:
                raise Refuse('The website is not serving the expected build')
            if path == '/content/status' and json.loads(body).get('commitHash') != revision:
                raise Refuse('The backend is not serving the expected build')


def publish(directory, repo, config, now):
    verify_receipt(directory)
    meta = json.loads((directory / 'metadata.json').read_text())
    number, head = meta['pr'], meta['head']
    pr = gh(f'repos/{repo}/pulls/{number}')
    if not eligible(pr, repo) or not metadata_valid(meta, repo, number, pr['head']['sha']):
        raise Refuse('The PR changed after the scan; waiting for its next build')
    stacks = active_stacks()
    name = PREFIX + str(number)
    existing = next((s for s in stacks if s['StackName'] == name), None)
    if existing and (existing['StackStatus'].endswith('_IN_PROGRESS')
                     or existing['StackStatus'] == 'DELETE_FAILED'):
        raise Refuse('The preceding preview operation has not finished')
    if not existing and len(stacks) >= config.get('maxPreviews', 3):
        comment(repo, number, 'Your separate preview is queued while all preview slots are in use. It will retry automatically while its build artifact remains available; rerun the build if it expires.')
        return
    state = tags(existing) if existing else {}
    expiry_text = state.get('ExpiresAt')
    if existing and state.get('Head') == head and state.get('Revision') == meta['revision']:
        url = next(o['OutputValue'] for o in existing.get('Outputs', []) if o['OutputKey'] == 'Url')
    else:
        repository = config['repository']
        if not re.fullmatch(r'[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com/[a-z0-9/-]+', repository):
            raise Refuse('Invalid dedicated preview image repository')
        registry = repository.split('/')[0]
        details = aws('ecr', 'describe-images', repository_name=repository.split('/', 1)[1]).get('imageDetails', [])
        estimated_upload = sum((directory / f'{c}.tar').stat().st_size for c in ('apis', 'sites', 'gateway'))
        if sum(image.get('imageSizeInBytes', 0) for image in details) + estimated_upload > config.get('maxImageBytes', 64 * 1024**3):
            raise Refuse('The preview registry reached its storage budget; publication waits for image expiry')
        authfile = directory / 'registry-auth.json'
        password = command(['aws', 'ecr', 'get-login-password'])
        command(['skopeo', 'login', '--authfile', str(authfile), '--username', 'AWS', '--password-stdin', registry],
                input=password)
        images = {}
        upload_id = str(time.time_ns())
        try:
            for component in ('apis', 'sites', 'gateway'):
                target = f'{repository}:pr-{number}-{meta["revision"]}-{component}-{upload_id}'
                command(['skopeo', 'copy', '--authfile', str(authfile),
                         'docker-archive:' + str(directory / f'{component}.tar'), 'docker://' + target])
                manifest = command(['skopeo', 'inspect', '--authfile', str(authfile), '--raw', 'docker://' + target])
                images[component] = repository + '@sha256:' + hashlib.sha256(manifest).hexdigest()
        finally:
            authfile.unlink(missing_ok=True)
        used = {int(p['ParameterValue']) for s in stacks for p in s.get('Parameters', [])
                if p['ParameterKey'] == 'Priority'}
        priority = next((p['ParameterValue'] for p in (existing or {}).get('Parameters', [])
                         if p['ParameterKey'] == 'Priority'), None)
        if priority is None:
            priority = str(next(p for p in range(1, 50000) if p not in used))
        values = {k: config[k[0].lower() + k[1:]] for k in (
            'Cluster', 'ExecutionRole', 'Vpc', 'Subnets', 'SecurityGroup', 'Listener', 'Origin', 'ProxyCidrs')}
        values.update(Priority=priority, PullRequest=str(number), Revision=meta['revision'],
                      ApisImage=images['apis'], SitesImage=images['sites'], GatewayImage=images['gateway'])
        expiry = now + timedelta(days=config.get('ttlDays', 3))
        expiry_text = expiry.isoformat()
        settings = dict(stack_name=name, template_body=json.dumps(stack_template.template()),
                        parameters=[{'ParameterKey': k, 'ParameterValue': v} for k, v in values.items()],
                        tags=[{'Key': k, 'Value': v} for k, v in {
                            'Repository': repo, 'PullRequest': str(number), 'Head': head,
                            'Revision': meta['revision'], 'ExpiresAt': expiry.isoformat()}.items()],
                        role_arn=config['stackRole'])
        aws('cloudformation', 'update-stack' if existing else 'create-stack', **settings)
        # CloudFormation creates the distribution before starting tasks, so the
        # application receives its actual public URL from its first start.
        command(['aws', 'cloudformation', 'wait',
                 'stack-update-complete' if existing else 'stack-create-complete', '--stack-name', name])
        deployed = aws('cloudformation', 'describe-stacks', stack_name=name)['Stacks'][0]
        url = next(o['OutputValue'] for o in deployed['Outputs'] if o['OutputKey'] == 'Url')
    deadline = time.monotonic() + 180
    while True:
        try:
            probe(url, meta['revision'])
            break
        except (OSError, ValueError, Refuse):
            if time.monotonic() >= deadline:
                raise Refuse('The preview did not become ready; no ready link was posted') from None
            time.sleep(5)
    pr = gh(f'repos/{repo}/pulls/{number}')
    if not eligible(pr, repo) or pr['head']['sha'] != head:
        raise Refuse('The PR changed during deployment; no ready link was posted')
    comment(repo, number, f'**[Open website preview]({url})**\n\n'
            f'Website and backend for `{head[:12]}` (tested build `{meta["revision"][:12]}`). '
            'Includes Home, Shop, events and Create. Public catalogues can take time to warm up. '
            'Uses disposable test data; updates and restarts can clear it. '
            'Sign in only with a throwaway wallet: a sign-in here also works on live Decentraland services, and this PR code can access that identity. Do not approve real payments. '
            'Game networking and external integrations without preview credentials are unavailable. '
            f'Expires at {expiry_text}.\n\n'
            f'<!-- sites-preview-ready:{head} -->')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('export', 'prepare', 'decode', 'seal', 'prepare-cleared', 'deploy', 'test-template'))
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--run', default='')
    args = parser.parse_args()
    repo = os.environ.get('GITHUB_REPOSITORY', '')
    if args.command == 'export':
        export(args.directory)
    elif args.command == 'prepare':
        if args.run and not re.fullmatch('[1-9][0-9]*', args.run):
            raise Refuse('Invalid producer run id')
        prepare(args.directory, repo, args.run)
    elif args.command == 'decode':
        decode(args.directory, args.directory.parent / 'chunks')
    elif args.command == 'seal':
        seal(args.directory)
    elif args.command == 'prepare-cleared':
        if args.run and not re.fullmatch('[1-9][0-9]*', args.run):
            raise Refuse('Invalid scan run id')
        prepare_cleared(args.directory, repo, args.run)
    elif args.command == 'test-template':
        args.directory.mkdir(parents=True, exist_ok=True)
        (args.directory / 'template.json').write_text(json.dumps(stack_template.template(), indent=2))
    else:
        config = json.loads(os.environ['SITES_PREVIEW_CONFIG'])
        if (not 1 <= config.get('maxPreviews', 3) <= 10 or not 1 <= config.get('ttlDays', 3) <= 7):
            raise Refuse('Preview budgets must be 1–10 slots and 1–7 days')
        now = datetime.now(timezone.utc)
        reconcile(repo, now)
        if (args.directory / 'checked.json').exists():
            publish(args.directory, repo, config, now)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # The exception type is safe; an unexpected parser error may contain
        # attacker-controlled file names or the private key, so omit its text.
        print('::error::' + (str(error) if isinstance(error, Refuse) else
                            f'Preview operation failed ({type(error).__name__})'))
        raise SystemExit(1) from None
