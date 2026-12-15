"""Each repeat check fires on an added line and leaves existing code alone."""
import importlib.util
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('bevy_repeat_checks', Path(__file__).parents[1] / 'bevy-repeat-checks.py')
check = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(check)

SOURCE = 'rendering/bevy-explorer/source/'
BASE = {
    SOURCE + 'Cargo.toml': '[package]\nname = "x"\n\n[features]\ndefault = []\n',
    SOURCE + 'crates/a/src/lib.rs': 'pub const STEP_HEIGHT: f32 = 1.8;\n// as in Unity\n',
    SOURCE + 'crates/b/src/lib.rs': 'fn f() {}\n',
    'rendering/bevy-explorer/docs/guidelines/decisions.md': '# Decisions\n',
}
ADDED = {
    SOURCE + 'Cargo.toml': '[package]\nname = "x"\n\n[features]\ndefault = []\ngen-tests = []\n',
    SOURCE + 'crates/b/src/lib.rs': (
        'fn f() {}\n'
        '// ported from unity-explorer\n'
        '\n'
        '\n'
        '\n'
        '\n'
        '#[cfg(feature = "unit-tests")]\n'
        'fn g() {}\n'
        '#[cfg(test)]\n'
        'mod tests {\n'
        '    const STEP_HEIGHT: f32 = 1.8;\n'
        '    #[test]\n'
        '    fn reads() {\n'
        '        let shader = include_str!("shader.wgsl");\n'
        '        assert!(shader.contains("LIMIT"));\n'
        '        assert!(descriptor.shader_defs.contains(&def));\n'
        '    }\n'
        '}\n'),
    'rendering/bevy-explorer/docs/guidelines/decisions.md': '# Decisions\nUnity does the same.\n',
    'rendering/bevy-explorer/docs/guidelines/running.md': 'See [Porting](porting-from-unity.md); Foo.cs differs.\n',
}


def git(root, *args):
    subprocess.run(['git', *args], cwd=root, check=True, capture_output=True)


def write(root, files):
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')


MOVED_FROM = 'pub const OLD_LIMIT: u32 = 77;\n// as in Unity\nfn kept() {}\n'
MOVED_TO = 'pub const OLD_LIMIT: u32 = 77;\n// as in Unity\nconst LIMIT: u32 = 4u;\n'
SPLIT = {
    SOURCE + 'crates/d/src/lib.rs': (
        '#[cfg(\n    feature = "test-only"\n)]\n'
        'fn h() {}\n'
        'const OLD_LIMIT: u32 = 77;\n'
        '// see [Porting from Unity](porting-from-unity.md)\n'
        'const URL: &str = "https://github.com/decentraland/unity-explorer";\n'
        '#[test]\n'
        'fn reads() {\n'
        '    let text = include_str!(\n        concat!(env!("CARGO_MANIFEST_DIR"), "/assets/foo.wgsl")\n    );\n'
        '    assert!(shader\n        .contains("LIMIT"));\n'
        '    assert!(descriptor.shader_defs.contains(&def));\n'
        '}\n'),
}


WARN_ONLY = {
    SOURCE + 'crates/ipfs/src/web_cache.rs': '// as the other client does in unity-explorer\nconst USED_KEY_MAX: usize = 2048;\n',
    SOURCE + 'crates/ipfs/src/latest.rs': '#[cfg(feature = "latest")]\nfn newest() {}\n',
}


def run(root):
    script = Path(__file__).parents[1] / 'bevy-repeat-checks.py'
    return subprocess.run([sys.executable, script, '--root', root, '--base', 'HEAD'], capture_output=True, text=True)


def commit(root, files):
    write(root, files)
    git(root, 'init', '-q')
    git(root, 'add', '.')
    git(root, '-c', 'user.name=ci', '-c', 'user.email=ci@example.com', 'commit', '-qm', 'base')


class RepeatChecksTest(unittest.TestCase):
    def test_moved_lines_and_split_forms(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            commit(root, {**BASE, SOURCE + 'crates/a/src/old.rs': MOVED_FROM})
            write(root, {SOURCE + 'crates/a/src/old.rs': 'fn kept() {}\n', SOURCE + 'crates/e/src/lib.rs': MOVED_TO, **SPLIT})
            git(root, 'add', '.')
            found = check.hits(root, check.added_lines(root, 'HEAD'))
        self.assertEqual([(rel.removeprefix(SOURCE), line, name) for rel, line, name, _ in found], [
            ('crates/d/src/lib.rs', 1, 'test-feature'),
            ('crates/d/src/lib.rs', 10, 'shader-text-test'),
            ('crates/d/src/lib.rs', 13, 'shader-text-test'),
        ])

    def test_test_code_follows_modules_like_the_lock_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            commit(root, BASE)
            write(root, {
                SOURCE + 'crates/f/src/lib.rs': '#[cfg(test)]\nmod checks;\npub fn shipped() { let _ = include_str!("a.wgsl"); }\n',
                SOURCE + 'crates/f/src/checks.rs': 'fn reads() { let _ = include_str!("a.wgsl"); }\n',
            })
            git(root, 'add', '.')
            found = check.hits(root, check.added_lines(root, 'HEAD'))
        self.assertEqual([(rel.removeprefix(SOURCE), line, name) for rel, line, name, _ in found], [
            ('crates/f/src/checks.rs', 1, 'shader-text-test')])

    def test_added_lines_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            commit(root, BASE)
            self.assertEqual(check.hits(root, check.added_lines(root, 'HEAD')), [])
            write(root, ADDED)
            git(root, 'add', '.')
            found = check.hits(root, check.added_lines(root, 'HEAD'))
            listed = check.hits(root, None)
        self.assertEqual([(rel.removeprefix(SOURCE), line, name) for rel, line, name, _ in found], [
            ('rendering/bevy-explorer/docs/guidelines/running.md', 1, 'other-client'),
            ('Cargo.toml', 6, 'test-feature'),
            ('crates/b/src/lib.rs', 2, 'other-client'),
            ('crates/b/src/lib.rs', 7, 'test-feature'),
            ('crates/b/src/lib.rs', 14, 'shader-text-test'),
            ('crates/b/src/lib.rs', 15, 'shader-text-test'),
        ])
        self.assertIn((SOURCE + 'crates/a/src/lib.rs', 2, 'other-client', ''), listed)
        self.assertEqual(check.exit_status(found), 1)

    def test_other_client_only_warns(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            commit(root, BASE)
            write(root, WARN_ONLY)
            git(root, 'add', '.')
            result = run(root)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(re.findall(r'::warning file=(\S+?),line=(\d+)::\[([\w-]+)\]', result.stdout), [
                (SOURCE + 'crates/ipfs/src/web_cache.rs', '1', 'other-client')])
            write(root, {SOURCE + 'crates/x/src/lib.rs': '#[cfg(feature = "gen-tests")]\nfn g() {}\n'})
            git(root, 'add', '.')
            result = run(root)
        self.assertEqual(result.returncode, 1)
        self.assertIn('crates/x/src/lib.rs:1: [test-feature]', result.stderr)

if __name__ == '__main__':
    unittest.main()
