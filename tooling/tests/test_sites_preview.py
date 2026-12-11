"""The preview publisher treats PR output as data, and bounds fleet growth."""
from datetime import datetime, timedelta, timezone
import gzip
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
        preview.scan(self.directory, 'EXAMPLE_PRIVATE_DESIGN_KEY')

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

    def test_scan_catches_key_in_raw_and_compressed_layers_without_running_images(self):
        self.checked()
        key = b'EXAMPLE_PRIVATE_DESIGN_KEY'
        for data in (key, gzip.compress(b'content ' + key)):
            (self.directory / 'apis.tar').write_bytes(tar(data))
            with self.subTest(compressed=data != key), self.assertRaises(preview.Refuse):
                preview.scan(self.directory, key.decode())

    def test_missing_key_decompression_bombs_and_tampering_fail_closed(self):
        self.checked()
        with self.assertRaises(preview.Refuse):
            preview.scan(self.directory, '')
        (self.directory / 'apis.tar').write_bytes(tar(gzip.compress(b'x' * 100000)))
        with patch.object(preview, 'MAX_SCAN', 50000), self.assertRaises(preview.Refuse):
            preview.scan(self.directory, 'EXAMPLE_PRIVATE_DESIGN_KEY')
        self.assertFalse((self.directory / 'checked.json').exists())
        self.checked()
        (self.directory / 'sites.tar').write_bytes(b'tampered')
        with patch.object(preview, 'aws') as cloud, self.assertRaises(preview.Refuse):
            preview.publish(self.directory, REPO, {}, NOW)
        cloud.assert_not_called()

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
        with patch.object(ci, 'ensure_commit'), patch.object(ci, 'changed_inputs', return_value={'apps/sites/src/page.tsx'}) as changed:
            ci.consumer_plan('pull_request', HEAD, REVISION, REPO, preview=True)
            self.assertEqual(changed.call_args.args[2], ci.IMAGES_INPUTS)
            ci.consumer_plan('pull_request', HEAD, REVISION, REPO)
            self.assertEqual(changed.call_args.args[2], ci.IMAGES_PACKAGING)


if __name__ == '__main__':
    unittest.main()
