"""A smart item that differs from the base has a higher version than the base."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location(
    'smart_item_version_check', Path(__file__).parents[1] / 'smart-item-version-check.py')
check = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(check)

# No identity, signing or hooks from the machine's configuration.
GIT_ENV = {
    'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_SYSTEM': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1',
    'GIT_AUTHOR_NAME': 'test', 'GIT_AUTHOR_EMAIL': 'test@example.com',
    'GIT_COMMITTER_NAME': 'test', 'GIT_COMMITTER_EMAIL': 'test@example.com',
}


class SmartItemVersionCheck(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.git('init', '-b', 'main')
        self.item('bell', version=2)
        self.item('door', version=2)
        self.write('bell/Bell.ts', 'ring();\n')
        self.commit('base')
        self.git('checkout', '-b', 'branch')

    def git(self, *args):
        env = {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}
        subprocess.run(['git', '-C', str(self.root), *args], check=True, capture_output=True, env={**env, **GIT_ENV})

    def commit(self, message):
        self.git('add', '-A')
        self.git('commit', '-m', message)

    def write(self, path, text):
        file = self.root / check.ITEMS / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)

    def item(self, name, version=None, label=None, indent=2, components=(), id=None):
        numbered = {} if version is None else {'version': version}
        self.write(f'{name}/data.json', json.dumps({'id': id or name, 'name': label or name, **numbered}, indent=indent))
        self.write(f'{name}/composite.json',
                   json.dumps({'version': version or 1, 'components': list(components)}, indent=indent))

    def problems(self, ref='main'):
        return check.problems(self.root, ref)

    def assert_only(self, name, *texts):
        found = self.problems()
        self.assertEqual(len(found), 1, found)
        for text in (f'{check.ITEMS}/{name}:', *texts):
            self.assertIn(text, found[0])

    def test_unchanged_items_pass(self):
        self.assertEqual(self.problems(), [])

    def test_a_changed_script_needs_a_higher_version(self):
        self.write('bell/Bell.ts', 'ring(2);\n')
        self.commit('edit')
        self.assert_only('bell', 'Bell.ts changed', 'Set "version": 3')

    def test_a_change_that_is_not_committed_counts(self):
        self.write('bell/Bell.ts', 'ring(2);\n')
        self.assert_only('bell', 'Bell.ts changed')

    def test_an_added_file_needs_a_higher_version(self):
        self.write('bell/ring.mp3', 'sound')
        self.assert_only('bell', 'ring.mp3 changed')

    def test_a_removed_file_needs_a_higher_version(self):
        (self.root / check.ITEMS / 'bell/Bell.ts').unlink()
        self.assert_only('bell', 'Bell.ts changed')

    def test_a_changed_json_field_needs_a_higher_version(self):
        self.item('bell', version=2, components=[{'name': 'Actions'}])
        self.item('door', version=2, label='Gate')
        self.assertEqual(len(self.problems()), 2)

    def test_a_change_with_a_higher_version_passes(self):
        self.item('bell', version=3, components=[{'name': 'Actions'}])
        self.write('bell/Bell.ts', 'ring(2);\n')
        self.assertEqual(self.problems(), [])

    def test_a_lower_version_fails(self):
        self.item('bell', version=1)
        self.assert_only('bell', 'went down from 2 to 1')

    def test_the_layout_of_the_json_files_is_no_change(self):
        self.item('bell', version=2, indent=4)
        self.assertEqual(self.problems(), [])

    def test_an_item_without_a_version_counts_as_version_1(self):
        self.git('checkout', 'main')
        self.item('arrow')
        self.item('lamp')
        self.commit('items with no version')
        self.git('checkout', '-B', 'branch')
        self.item('arrow', version=1)
        self.item('lamp', version=1, label='Lantern')
        self.assert_only('lamp', 'Set "version": 2')

    def test_new_and_removed_items_pass(self):
        self.item('arrow', version=1)
        self.git('rm', '-rq', f'{check.ITEMS}/door')
        self.assertEqual(self.problems(), [])

    def test_a_renamed_item_needs_a_higher_version(self):
        self.git('mv', f'{check.ITEMS}/bell', f'{check.ITEMS}/gong')
        self.item('gong', version=2, label='bell', id='bell')
        self.assert_only('gong', 'Bell.ts changed', 'Set "version": 3')
        self.item('gong', version=3, label='bell', id='bell')
        self.assertEqual(self.problems(), [])

    def test_a_change_outside_the_smart_items_passes(self):
        (self.root / 'README.md').write_text('hello\n')
        self.commit('docs')
        self.assertEqual(self.problems(), [])

    def test_a_version_that_the_target_branch_already_has_fails(self):
        self.item('bell', version=3)
        self.write('bell/Bell.ts', 'ring(2);\n')
        self.commit('first')
        self.git('checkout', '-b', 'second', 'main')
        self.item('bell', version=3)
        self.write('bell/chime.mp3', 'sound')
        self.commit('second')
        self.git('checkout', 'main')
        self.git('merge', '-q', 'branch')
        self.git('merge', '-q', '--no-ff', '-m', 'pull request merge commit', 'second')
        self.assertEqual(len(self.problems('HEAD^1')), 1)


if __name__ == '__main__':
    unittest.main()
