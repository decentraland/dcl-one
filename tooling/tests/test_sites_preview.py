"""The preview publisher treats PR output as data, and bounds fleet growth."""
from datetime import datetime, timedelta, timezone
import gzip
import base64
import os
import re
import shutil
import subprocess
import textwrap
from types import SimpleNamespace
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile

SPEC = importlib.util.spec_from_file_location('sites_preview', Path(__file__).parents[1] / 'sites-preview.py')
preview = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(preview)
REPO = 'example/project'
HEAD = 'a' * 40
REVISION = 'b' * 40
NOW = datetime(2026, 12, 11, tzinfo=timezone.utc)


def pull(**changes):
    return {'number': 123, 'state': 'open', 'draft': False, 'author_association': 'MEMBER',
            'head': {'sha': HEAD, 'repo': {'full_name': REPO}}, **changes}


def stack(status='CREATE_COMPLETE', expires=NOW + timedelta(days=1), **tag_changes):
    values = {'Repository': REPO, 'PullRequest': '123', 'Head': HEAD,
              'Revision': REVISION, 'ExpiresAt': expires.isoformat(), **tag_changes}
    return {'StackName': preview.PREFIX + '123', 'StackStatus': status,
            'Tags': [{'Key': k, 'Value': v} for k, v in values.items()],
            'Outputs': [{'OutputKey': 'Url', 'OutputValue': 'https://example.cloudfront.net'}]}


def tar(body=b'public preview', compressed=False):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode='w') as archive:
        info = tarfile.TarInfo('blobs/sha256/example')
        info.size = len(body)
        archive.addfile(info, io.BytesIO(body))
    value = stream.getvalue()
    return gzip.compress(value) if compressed else value


class PreviewTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)

    def checked(self):
        meta = {'repository': REPO, 'pr': 123, 'head': HEAD, 'revision': REVISION}
        (self.directory / 'metadata.json').write_text(json.dumps(meta))
        for name in preview.FILES[1:]:
            (self.directory / name).write_bytes(tar())
        preview.seal(self.directory)

    def test_only_organization_members_with_local_open_heads_are_eligible(self):
        self.assertTrue(preview.eligible(pull(), REPO))
        self.assertTrue(preview.eligible(pull(author_association='OWNER'), REPO))
        for changes in ({'draft': True}, {'state': 'closed'}, {'author_association': 'COLLABORATOR'},
                        {'author_association': 'CONTRIBUTOR'},
                        {'head': {'sha': HEAD, 'repo': {'full_name': 'fork/project'}}}, {'head': {'repo': None}}):
            with self.subTest(changes=changes):
                self.assertFalse(preview.eligible(pull(**changes), REPO))

    def test_source_rejects_wrong_workflow_stale_head_and_wrong_artifact(self):
        run = {'id': 12, 'path': preview.WORKFLOW, 'event': 'pull_request', 'status': 'completed',
               'conclusion': 'success', 'head_repository': {'full_name': REPO},
               'head_sha': HEAD, 'pull_requests': [{'number': 123}]}
        artifact = {'name': preview.ARTIFACT, 'id': 34, 'expired': False, 'size_in_bytes': 100,
                    'digest': 'sha256:' + 'c' * 64, 'workflow_run': {'head_sha': HEAD, 'id': 12}}
        with patch.object(preview, 'gh', side_effect=[run, pull(), {'artifacts': [artifact]}]):
            self.assertEqual(preview.source(REPO, 12)[1]['id'], 34)
        for changed in ({'conclusion': 'failure'}, {'path': 'another.yml'}, {'pull_requests': []},
                        {'head_repository': {'full_name': 'fork/project'}}):
            with self.subTest(changed=changed), patch.object(preview, 'gh', return_value={**run, **changed}):
                with self.assertRaises(preview.Refuse):
                    preview.source(REPO, 12)
        with patch.object(preview, 'gh', side_effect=[run, pull(head={'sha': REVISION, 'repo': {'full_name': REPO}})]):
            with self.assertRaises(preview.Refuse):
                preview.source(REPO, 12)
        with patch.object(preview, 'gh', side_effect=[run, pull(), {'artifacts': [{**artifact, 'digest': ''}]}]):
            with self.assertRaises(preview.Refuse):
                preview.source(REPO, 12)

    def test_environment_must_exist_and_allow_only_main_without_bypass(self):
        env = {'can_admins_bypass': False, 'deployment_branch_policy': {
            'custom_branch_policies': True, 'protected_branches': False}}
        branches = {'branch_policies': [{'name': 'main', 'type': 'branch'}]}
        with patch.object(preview, 'gh', side_effect=[env, branches]):
            preview.environment_ready(REPO)
        for changed in ({**env, 'can_admins_bypass': True}, {**env, 'deployment_branch_policy': {}}):
            with patch.object(preview, 'gh', side_effect=[changed, branches]), self.assertRaises(preview.Refuse):
                preview.environment_ready(REPO)
        with patch.object(preview, 'gh', side_effect=[env, {'branch_policies': [{'name': '*'}]}]):
            with self.assertRaises(preview.Refuse):
                preview.environment_ready(REPO)

    def test_extract_accepts_only_fixed_regular_files_and_rejects_traversal_and_duplicates(self):
        for extra in ('../outside', 'apis.tar', 'unexpected.sh'):
            archive = self.directory / 'input.zip'
            with zipfile.ZipFile(archive, 'w') as zipped:
                for name in preview.FILES:
                    zipped.writestr(name, b'{}' if name.endswith('json') else tar())
                if extra == 'apis.tar':
                    # Duplicate entries must fail before a single file is extracted.
                    import warnings
                    with warnings.catch_warnings():
                        warnings.simplefilter('ignore')
                        zipped.writestr(extra, b'other')
                else:
                    zipped.writestr(extra, b'other')
            with self.subTest(extra=extra), self.assertRaises(preview.Refuse):
                preview.extract(archive, self.directory / 'out')
            self.assertFalse((self.directory / 'out').exists())

    def test_archive_size_is_bounded_before_writing_files(self):
        archive = self.directory / 'input.zip'
        with zipfile.ZipFile(archive, 'w') as zipped:
            for name in preview.FILES:
                zipped.writestr(name, b'x' * 100)
        with patch.object(preview, 'MAX_ARCHIVE', 200), self.assertRaises(preview.Refuse):
            preview.extract(archive, self.directory / 'out')

    def scan_images(self, key='EXAMPLE_PRIVATE_DESIGN_KEY'):
        target = self.directory / 'chunks'
        if target.exists():
            shutil.rmtree(target)
        preview.decode(self.directory, target)
        root = Path(__file__).resolve().parents[2]
        result = subprocess.run(['node', str(root / 'tooling/sites-preview-key-scan.mjs'),
                                 str(root), str(target), 'HEAD', str(root / 'library/ui/figma/key-guard.mjs')],
                                env={**os.environ, 'FIGMA_FILE_KEY': key},
                                capture_output=True, text=True)
        self.assertNotIn(key, result.stdout + result.stderr)
        return result.returncode

    def test_whole_image_guard_refuses_keys_and_urls_in_each_image(self):
        key = b'EXAMPLE_PRIVATE_DESIGN_KEY'
        encoded = (key, base64.b64encode(key),
                   ''.join(f'%{b:02X}' for b in key).encode(),
                   ''.join(f'\\u{chr(b).encode().hex().zfill(4)}' for b in key).encode(),
                   b'https://' + b'figma' + b'.com/design/NOT_ALLOWLISTED/example')
        root = Path(__file__).resolve().parents[2]
        approved_page = (root / 'apps/sites/content/docs/contributor/contributor-guides/web-ui-standards/index.md').read_bytes()
        for name in preview.FILES[1:]:
            for taint in encoded:
                body = approved_page + taint
                for compressed in (False, True):
                    self.checked()
                    (self.directory / name).write_bytes(tar(gzip.compress(body) if compressed else body))
                    with self.subTest(image=name, body=body, compressed=compressed):
                        self.assertNotEqual(self.scan_images(), 0)
        self.checked()
        self.assertEqual(self.scan_images(), 0)

    def test_shipped_public_documentation_links_pass_the_image_scan(self):
        root = Path(__file__).resolve().parents[2]
        approved = json.loads((root / 'library/ui/figma/key-guard-allow.json').read_text())
        pages = [entry['path'] for entry in approved if entry['check'] == 'url'
                 and entry['path'].startswith('apps/sites/content/docs/')]
        self.assertTrue(any('/web-ui-standards/index.md' in page for page in pages))
        for locale in ('contributor-es', 'contributor-ko', 'contributor-pt', 'contributor-zh'):
            self.assertTrue(any(locale in page for page in pages))
        # Scan the actual pages shipped by this checkout. Locale pages join
        # this loop when present in the packaged docs; the allowlist also keeps
        # their approved IDs when a docs edition omits those source paths.
        for page in (page for page in pages if (root / page).is_file()):
            body = (root / page).read_bytes()
            for compressed in (False, True):
                with self.subTest(page=page, compressed=compressed):
                    self.checked()
                    (self.directory / 'sites.tar').write_bytes(tar(gzip.compress(body) if compressed else body))
                    self.assertEqual(self.scan_images(), 0)

    def test_exact_key_step_uses_committed_tools_and_rejects_compressed_secrets(self):
        self.checked()
        root = Path(__file__).resolve().parents[2]
        trusted = self.directory / 'trusted'
        trusted.mkdir()
        for name in ('library/ui/figma/key-guard.mjs', 'library/ui/figma/key-guard-allow.json',
                     'tooling/sites-preview-key-scan.mjs'):
            target = trusted / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / name, target)
        def git(*args):
            return subprocess.check_output(['git', '-C', str(trusted), *args], stderr=subprocess.DEVNULL, text=True).strip()
        git('init', '-q')
        git('add', '.')
        git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')
        revision = git('rev-parse', 'HEAD')
        # The approved step reads blobs by trusted object ID, not editable files.
        (trusted / 'tooling/sites-preview-key-scan.mjs').write_text('throw new Error("worktree must not run")')
        allowlist = trusted / 'library/ui/figma/key-guard-allow.json'
        allowlist.write_text(json.dumps([{'path': '000000', 'check': 'url', 'id': 'UNREVIEWED'}]))
        source = (root / '.github/workflows/sites-preview-key-scan.yml').read_text()
        block = source.split('      - name: Scan every image byte with the trusted guard', 1)[1]
        script = textwrap.dedent(block.split('        run: |\n', 1)[1].split('\n  seal:', 1)[0])
        for case, expected in (('clean', 0), ('secret', 1), ('unreviewed-url', 1)):
            target = self.directory / 'preview-chunks'
            if target.exists(): shutil.rmtree(target)
            if case == 'secret':
                (self.directory / 'gateway.tar').write_bytes(tar(gzip.compress(b'EXAMPLE_PRIVATE_DESIGN_KEY')))
            elif case == 'unreviewed-url':
                (self.directory / 'gateway.tar').write_bytes(tar(b'https://' + b'figma' + b'.com/design/UNREVIEWED/example'))
            preview.decode(self.directory, target)
            result = subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', script], cwd=self.directory,
                env={**os.environ, 'RUNNER_TEMP': str(self.directory), 'TRUSTED_SHA': revision,
                     'FIGMA_FILE_KEY': 'EXAMPLE_PRIVATE_DESIGN_KEY', 'GIT_CONFIG_NOSYSTEM': '1',
                     'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_NO_REPLACE_OBJECTS': '1'}, capture_output=True, text=True)
            self.assertEqual(result.returncode, expected, result.stderr)
            self.assertNotIn('EXAMPLE_PRIVATE_DESIGN_KEY', result.stdout + result.stderr)

    def test_scan_covers_encoded_keys_split_across_chunk_boundaries(self):
        key = b'EXAMPLE_PRIVATE_DESIGN_KEY'
        encodings = (key, base64.b64encode(key),
                     ''.join(f'%{b:02X}' for b in key).encode(),
                     ''.join(f'\\u{b:04x}' for b in key).encode())
        for encoding in encodings:
            for compressed in (False, True):
                with self.subTest(encoding=encoding, compressed=compressed):
                    self.checked()
                    # Uncompressed Docker archive bytes include the 512-byte
                    # member header; decoded gzip payload chunks start at 0.
                    padding = 4 * 1024**2 - 8 - (0 if compressed else 512)
                    body = b'x' * padding + encoding
                    (self.directory / 'apis.tar').write_bytes(tar(gzip.compress(body) if compressed else body))
                    self.assertNotEqual(self.scan_images(), 0)

    def test_approved_public_file_id_cannot_allow_the_private_key(self):
        self.checked()
        root = Path(__file__).resolve().parents[2]
        approved = json.loads((root / 'library/ui/figma/key-guard-allow.json').read_text())
        body = (root / 'apps/sites/content/docs/contributor/contributor-guides/web-ui-standards/index.md').read_bytes()
        (self.directory / 'sites.tar').write_bytes(tar(gzip.compress(body)))
        for file_id in {entry['id'] for entry in approved if entry['check'] == 'url'}:
            with self.subTest(file_id=file_id):
                self.assertNotEqual(self.scan_images(key=file_id), 0)

    def test_decompression_bombs_unsupported_compression_and_tampering_fail_closed(self):
        self.checked()
        (self.directory / 'apis.tar').write_bytes(tar(gzip.compress(b'x' * 100000)))
        with patch.object(preview, 'MAX_SCAN', 50000), self.assertRaises(preview.Refuse):
            preview.decode(self.directory, self.directory / 'bomb')
        (self.directory / 'apis.tar').write_bytes(tar(b'\x28\xb5\x2f\xfdother'))
        with self.assertRaises(preview.Refuse):
            preview.decode(self.directory, self.directory / 'unsupported')
        self.checked()
        (self.directory / 'sites.tar').write_bytes(b'tampered')
        with patch.object(preview, 'aws') as cloud, self.assertRaises(preview.Refuse):
            preview.publish(self.directory, REPO, {}, NOW)
        cloud.assert_not_called()

    def test_gallery_only_receipt_cannot_authorize_any_image(self):
        self.checked()
        (self.directory / 'checked.json').write_text(json.dumps({'gallery': 'clean'}))
        with self.assertRaises(preview.Refuse):
            preview.verify_receipt(self.directory)

    def test_capacity_is_not_reused_while_a_stack_is_deleting(self):
        self.checked()
        occupied = {**stack('DELETE_IN_PROGRESS'), 'StackName': preview.PREFIX + '999'}
        with patch.object(preview, 'gh', return_value=pull()), patch.object(preview, 'active_stacks', return_value=[occupied]), \
             patch.object(preview, 'aws') as cloud, patch.object(preview, 'comment') as comment:
            preview.publish(self.directory, REPO, {'maxPreviews': 1}, NOW)
        cloud.assert_not_called()
        self.assertIn('queued', comment.call_args.args[2])

    def test_cleanup_deletes_closed_expired_and_failed_stacks(self):
        for item, pr in ((stack(), pull(state='closed')), (stack(expires=NOW), pull()),
                         (stack('ROLLBACK_COMPLETE'), pull())):
            with self.subTest(status=item['StackStatus']), patch.object(preview, 'active_stacks', return_value=[item]), \
                 patch.object(preview, 'gh', return_value=pr), patch.object(preview, 'aws') as cloud, \
                 patch.object(preview, 'comment'):
                preview.reconcile(REPO, NOW)
                self.assertEqual(cloud.call_args.args[:2], ('cloudformation', 'delete-stack'))

    def test_unknown_ownership_and_unreadable_pr_stop_cleanup(self):
        for value in (stack(Repository='other/project'), stack(PullRequest='invalid')):
            with patch.object(preview, 'active_stacks', return_value=[value]), \
                 patch.object(preview, 'aws') as cloud, self.assertRaises(preview.Refuse):
                preview.reconcile(REPO, NOW)
            cloud.assert_not_called()
        with patch.object(preview, 'active_stacks', return_value=[stack()]), \
             patch.object(preview, 'gh', side_effect=preview.Refuse('unavailable')), \
             patch.object(preview, 'aws') as cloud, self.assertRaises(preview.Refuse):
            preview.reconcile(REPO, NOW)
        cloud.assert_not_called()

    def test_current_preview_requires_public_proof_and_rechecks_head_before_comment(self):
        self.checked()
        moved = pull(head={'sha': 'c' * 40, 'repo': {'full_name': REPO}})
        with patch.object(preview, 'gh', side_effect=[pull(), moved]), \
             patch.object(preview, 'active_stacks', return_value=[stack()]), \
             patch.object(preview, 'probe') as probe, patch.object(preview, 'comment') as comment:
            with self.assertRaises(preview.Refuse):
                preview.publish(self.directory, REPO, {}, NOW)
        probe.assert_called_once_with('https://example.cloudfront.net', REVISION)
        comment.assert_not_called()

    def test_new_stack_pins_uploaded_digests_and_comments_only_after_public_checks(self):
        self.checked()
        config = {key: 'example' for key in ('cluster', 'executionRole', 'vpc', 'subnets',
                                           'securityGroup', 'listener', 'origin', 'proxyCidrs', 'stackRole')}
        config['repository'] = '123456789012.dkr.ecr.us-east-1.amazonaws.com/previews'
        def cloud(service, operation, **values):
            if operation == 'describe-stacks':
                return {'Stacks': [stack()]}
            return {}
        with patch.object(preview, 'gh', return_value=pull()), \
             patch.object(preview, 'active_stacks', return_value=[]), \
             patch.object(preview, 'aws', side_effect=cloud) as aws, \
             patch.object(preview, 'command', return_value=b'image-manifest'), \
             patch.object(preview, 'probe') as probe, patch.object(preview, 'comment') as comment:
            preview.publish(self.directory, REPO, config, NOW)
        creation = next(call for call in aws.call_args_list if call.args[1] == 'create-stack')
        parameters = {p['ParameterKey']: p['ParameterValue'] for p in creation.kwargs['parameters']}
        self.assertEqual(parameters['Revision'], REVISION)
        for component in ('Apis', 'Sites', 'Gateway'):
            self.assertRegex(parameters[component + 'Image'], r'@sha256:[0-9a-f]{64}$')
        self.assertEqual(creation.kwargs['role_arn'], config['stackRole'])
        self.assertEqual({t['Key']: t['Value'] for t in creation.kwargs['tags']}['ExpiresAt'],
                         (NOW + timedelta(days=3)).isoformat())
        probe.assert_called_once()
        self.assertIn('Open website preview', comment.call_args.args[2])
        self.assertIn('throwaway wallet', comment.call_args.args[2])
        self.assertIn('live Decentraland services', comment.call_args.args[2])
        self.assertIn(f'<!-- sites-preview-ready:{HEAD} -->', comment.call_args.args[2])
        self.assertFalse((self.directory / 'registry-auth.json').exists())

    def test_registry_budget_stops_upload_before_login(self):
        self.checked()
        with patch.object(preview, 'gh', return_value=pull()), \
             patch.object(preview, 'active_stacks', return_value=[]), \
             patch.object(preview, 'aws', return_value={'imageDetails': [{'imageSizeInBytes': 100}]}), \
             patch.object(preview, 'command') as command, patch.object(preview, 'comment') as comment:
            with self.assertRaises(preview.Refuse):
                preview.publish(self.directory, REPO, {
                    'repository': '123456789012.dkr.ecr.us-east-1.amazonaws.com/previews',
                    'maxImageBytes': 100}, NOW)
        command.assert_not_called()
        comment.assert_not_called()

    def test_unhealthy_current_preview_never_receives_ready_comment(self):
        self.checked()
        with patch.object(preview, 'gh', return_value=pull()), \
             patch.object(preview, 'active_stacks', return_value=[stack()]), \
             patch.object(preview, 'probe', side_effect=preview.Refuse('unhealthy')), \
             patch.object(preview.time, 'monotonic', side_effect=[0, 181]), \
             patch.object(preview, 'comment') as comment, self.assertRaises(preview.Refuse):
            preview.publish(self.directory, REPO, {}, NOW)
        comment.assert_not_called()

    def test_public_probe_checks_all_requested_pages_and_backend_build(self):
        from unittest.mock import MagicMock
        def response(url, **kwargs):
            result = MagicMock()
            result.status = 200
            result.headers = {'X-Dcl-Preview-Revision': REVISION, 'X-Robots-Tag': 'noindex, nofollow'}
            result.read.return_value = json.dumps({'commitHash': REVISION}, separators=(',', ':')).encode()
            result.__enter__.return_value = result
            return result
        with patch.object(preview.urllib.request, 'urlopen', side_effect=response) as fetch:
            preview.probe('https://example.cloudfront.net', REVISION)
        self.assertEqual([call.args[0].split('.net')[1] for call in fetch.call_args_list],
                         ['/', '/shop', '/events', '/create', '/health', '/content/status'])
        with patch.object(preview.urllib.request, 'urlopen', side_effect=response), self.assertRaises(preview.Refuse):
            preview.probe('https://example.cloudfront.net', HEAD)

    def test_template_keeps_db_private_no_task_role_and_schema_before_services(self):
        resources = preview.stack_template.template()['Resources']
        task = resources['Task']['Properties']
        self.assertNotIn('TaskRoleArn', task)
        self.assertEqual(task['NetworkMode'], 'awsvpc')
        self.assertEqual(task['EphemeralStorage']['SizeInGiB'], 50)
        self.assertLessEqual(sum(c['Memory'] for c in task['ContainerDefinitions']), int(task['Memory']))
        containers = {c['Name']: c for c in task['ContainerDefinitions']}
        self.assertIn('listen_addresses=127.0.0.1', containers['postgres']['Command'])
        self.assertEqual(containers['schema']['Command'], ['schema', 'apply'])
        for name in ('apis', 'index'):
            self.assertIn({'ContainerName': 'schema', 'Condition': 'SUCCESS'}, containers[name]['DependsOn'])
        self.assertEqual(containers['apis']['Secrets'][0]['ValueFrom'], {'Ref': 'Encryption'})
        distribution = resources['Distribution']['Properties']['DistributionConfig']
        self.assertEqual(distribution['DefaultCacheBehavior']['CachePolicyId'], '4135ea2d-6df8-44a3-9df3-4b5a84be39ad')
        self.assertEqual(distribution['ViewerCertificate'], {'CloudFrontDefaultCertificate': True})

    def test_preview_selection_changes_only_the_image_consumer_not_engine_inputs(self):
        spec = importlib.util.spec_from_file_location('bevy_preview_selection', Path(__file__).parents[1] / 'bevy-ci.py')
        ci = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ci)
        with patch.object(ci, 'ensure_commit'), patch.object(ci, 'api', return_value={'workflow_runs': []}), patch.object(ci, 'changed_inputs', return_value={'apps/sites/src/page.tsx'}) as changed:
            ci.consumer_plan('pull_request', HEAD, REVISION, REPO, preview=True)
            self.assertEqual(changed.call_args.args[2], ci.IMAGES_INPUTS + ci.PREVIEW_INPUTS)
            ci.consumer_plan('pull_request', HEAD, REVISION, REPO)
            self.assertEqual(changed.call_args.args[2], ci.IMAGES_PACKAGING)
            ci.consumer_plan('push', HEAD, REVISION, REPO)
            self.assertEqual(changed.call_args.args[2], ci.IMAGES_INPUTS)
        for path in ('infra/gateway/**', 'tooling/sites-preview*', '.github/workflows/sites-preview*.yml'):
            self.assertNotIn(path, ci.IMAGES_INPUTS)
            self.assertIn(path, ci.PREVIEW_INPUTS)

    def test_preview_export_steps_skip_drafts_and_accept_ready_members(self):
        workflow = (Path(__file__).parents[2] / '.github/workflows/apis-sites-images.yml').read_text()
        conditions = re.findall(r'- name: (?:Build and test the preview gateway|Upload the tested website preview)\n        if: >-\n(.*?)\n        (?:run:|uses:)', workflow, re.S)
        self.assertEqual(len(conditions), 2)
        for draft, state, expected in ((True, 'open', False), (False, 'open', True), (False, 'closed', False)):
            pr = pull(draft=draft, state=state)
            context = {
                'github': SimpleNamespace(event_name='pull_request', repository=REPO,
                    event=SimpleNamespace(pull_request=SimpleNamespace(**{**pr,
                        'head': SimpleNamespace(repo=SimpleNamespace(full_name=REPO))}))),
                'matrix': SimpleNamespace(arch='amd64'),
                'vars': SimpleNamespace(SITES_PREVIEW_ENABLED='true'),
                'contains': lambda items, value: value in items, 'fromJSON': json.loads}
            for condition in conditions:
                expression = re.sub(r'!(?!=)', ' not ', condition).replace('&&', ' and ').replace('||', ' or ')
                self.assertEqual(bool(eval(' '.join(expression.split()), {'__builtins__': {}}, context)), expected)
            self.assertEqual(preview.eligible(pr, REPO), expected)

    def test_only_successful_whole_image_scan_runs_can_supply_clearance(self):
        run = {'id': 77, 'path': preview.SCAN_WORKFLOW, 'event': 'workflow_run',
               'status': 'completed', 'conclusion': 'success', 'head_repository': {'full_name': REPO}}
        artifact = {'name': preview.CLEARED_ARTIFACT, 'id': 88, 'expired': False,
                    'size_in_bytes': 100, 'digest': 'sha256:' + 'c' * 64, 'workflow_run': {'id': 77}}
        receipt = {**artifact, 'id': 89, 'name': 'sites-preview-clearance'}
        with patch.object(preview, 'gh', side_effect=[run, {'artifacts': [artifact, receipt]}]):
            self.assertEqual(preview.cleared_source(REPO, 77)[0]['id'], 88)
        for change in ({'event': 'pull_request'}, {'conclusion': 'failure'}, {'path': preview.WORKFLOW}):
            with patch.object(preview, 'gh', return_value={**run, **change}), self.assertRaises(preview.Refuse):
                preview.cleared_source(REPO, 77)
        for change in ({'expired': True}, {'workflow_run': {'id': 99}}, {'digest': ''}):
            with patch.object(preview, 'gh', side_effect=[run, {'artifacts': [{**artifact, **change}, receipt]}]), self.assertRaises(preview.Refuse):
                preview.cleared_source(REPO, 77)


    def test_clearance_binds_producer_digest_and_every_published_archive(self):
        for alteration in ('none', 'producer', 'archive'):
            with self.subTest(alteration=alteration):
                self.checked()
                original = {'id': 34, 'digest': 'sha256:' + 'd' * 64}
                producer = {'run': 12, 'artifact': 34, 'digest': original['digest']}
                (self.directory / 'producer.json').write_text(json.dumps(producer))
                preview.seal(self.directory)
                source_dir = self.directory
                destination = self.directory / 'prepared'
                if destination.exists():
                    shutil.rmtree(destination)
                def transfer(artifact, repo, archive, target, names):
                    target.mkdir(parents=True)
                    for name in names:
                        shutil.copyfile(source_dir / name, target / name)
                    if alteration == 'archive' and 'apis.tar' in names:
                        (target / 'apis.tar').write_bytes(b'changed after scan')
                expected = {**original, 'digest': 'sha256:' + 'e' * 64} if alteration == 'producer' else original
                with patch.object(preview, 'environment_ready'), \
                     patch.object(preview, 'cleared_source', return_value=({}, {})), \
                     patch.object(preview, 'download', side_effect=transfer), \
                     patch.object(preview, 'source', return_value=(pull(), expected)), \
                     patch.object(preview, 'output') as output:
                    if alteration == 'none':
                        preview.prepare_cleared(destination, REPO, 77)
                        self.assertIn(unittest.mock.call(artifact=True), output.call_args_list)
                    else:
                        with self.assertRaises(preview.Refuse):
                            preview.prepare_cleared(destination, REPO, 77)
                        self.assertNotIn(unittest.mock.call(artifact=True), output.call_args_list)

    def test_deploy_retains_every_writer_and_ignores_no_artifact_completion(self):
        root = Path(__file__).parents[2]
        publisher = (root / '.github/workflows/sites-preview-publish.yml').read_text()
        deploy = (root / '.github/workflows/sites-preview-deploy.yml').read_text()
        self.assertNotIn('\nconcurrency:', publisher)
        self.assertIn('queue: max', deploy)
        self.assertIn("if: github.workflow_ref == 'decentraland/dcl-one/.github/workflows/sites-preview-publish.yml@refs/heads/main'", deploy)
        self.assertIn('workflow_call:', deploy)
        condition = re.search(r'  deploy:\n    needs: prepare\n    if: >-\n(.*?)\n    permissions:', publisher, re.S).group(1)
        for event, artifact, expected in (('workflow_run', False, False), ('workflow_run', True, True),
                                          ('workflow_run', True, True), ('pull_request_target', False, True),
                                          ('schedule', False, True), ('workflow_dispatch', False, True)):
            context = {'cancelled': lambda: False, 'contains': lambda xs, x: x in xs, 'fromJSON': json.loads,
                'github': SimpleNamespace(event_name=event), 'needs': SimpleNamespace(prepare=SimpleNamespace(
                    result='success', outputs=SimpleNamespace(configured='true', artifact=str(artifact).lower())))}
            expression = re.sub(r'!(?!=)', ' not ', condition).replace('&&', ' and ').replace('||', ' or ')
            self.assertEqual(bool(eval(' '.join(expression.split()), {'__builtins__': {}}, context)), expected)



if __name__ == '__main__':
    unittest.main()
