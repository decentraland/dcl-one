"""A module reaches another area's table only through an edge docs/table-edges.toml lists."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('table_edge_check', Path(__file__).parents[1] / 'table-edge-check.py')
check = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(check)

SCHEMA = '''CREATE TABLE content.deployments (id bigint);
CREATE TABLE IF NOT EXISTS social.communities (id uuid);
CREATE UNLOGGED TABLE social.notifications (id uuid);
CREATE MATERIALIZED VIEW worlds.scene_counts AS SELECT 1;
'''
MANIFEST = '''[schemas]
content = "content"
social = "social"
worlds = "worlds"
[edges]
social = ["content.deployments"]
'''
CARGO = '[package]\nname = "x"\n'


def write(root, rel, text):
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')


def tree(root, manifest=MANIFEST):
    write(root, 'schemas/00_all.sql', SCHEMA)
    write(root, 'docs/table-edges.toml', manifest)
    for crate in ('content', 'social', 'worlds'):
        write(root, f'services/catalyst/{crate}/Cargo.toml', CARGO)
        write(root, f'services/catalyst/{crate}/src/lib.rs', '')
    write(root, 'services/catalyst/src/main.rs', '')
    write(root, 'services/catalyst/social/src/badges.rs',
          'fn f() { q("SELECT id FROM content.deployments WHERE id = $1"); q("SELECT 1 FROM social.communities"); }\n')


def messages(root):
    return check.problems(root)[0]


class TableEdgeTest(unittest.TestCase):
    def test_a_listed_edge_and_a_module_s_own_schema_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tree(root)
            self.assertEqual(messages(root), [])

    def test_an_unlisted_edge_names_its_place_and_owner(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tree(root)
            write(root, 'services/catalyst/worlds/src/policy.rs',
                  'fn f() {\n    q(r#"\n        UPDATE social.notifications SET id = $1"#);\n}\n')
            write(root, 'services/catalyst/content/src/queries/counts.sql',
                  '-- social.communities in a comment\nSELECT * FROM worlds.scene_counts\n')
            self.assertEqual(messages(root), [
                'services/catalyst/content/src/queries/counts.sql:2: content reaches worlds.scene_counts, owned by worlds; '
                "use its owner's interface or list the edge in docs/table-edges.toml",
                'services/catalyst/worlds/src/policy.rs:3: worlds reaches social.notifications, owned by social; '
                "use its owner's interface or list the edge in docs/table-edges.toml"])

    def test_a_listed_edge_the_code_lost_is_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tree(root)
            write(root, 'services/catalyst/social/src/badges.rs', '')
            self.assertEqual(messages(root), ['docs/table-edges.toml: social no longer reaches content.deployments; remove the edge'])

    def test_tests_comments_and_rust_expressions_are_no_edge(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tree(root)
            write(root, 'services/catalyst/worlds/src/lib.rs', '''// reads social.communities
/* and social.notifications */
fn f(social: Social, content: Content) -> char {
    let _ = social.communities.len() + content.deployments.len();
    audit("social.communities.renamed");
    '"'
}
#[cfg(test)]
mod tests {
    fn seed() { q("INSERT INTO social.communities VALUES ($1)"); }
}
#[cfg(test)]
mod store_cases;
#[cfg(any(test, feature = "test-support"))]
pub mod support {
    pub fn seed() { q("INSERT INTO content.deployments VALUES ($1)"); }
}
''')
            write(root, 'services/catalyst/worlds/src/store_cases.rs', 'fn f() { q("DELETE FROM social.communities"); }\n')
            write(root, 'services/catalyst/worlds/src/core/tests/partial.rs', 'fn f() { q("DELETE FROM social.communities"); }\n')
            write(root, 'services/catalyst/worlds/src/index_tests.rs', 'fn f() { q("DELETE FROM social.communities"); }\n')
            write(root, 'services/catalyst/testing/Cargo.toml', CARGO)
            write(root, 'services/catalyst/testing/src/lib.rs', 'fn f() { q("DELETE FROM social.communities"); }\n')
            self.assertEqual(messages(root), [])

    def test_code_after_a_test_module_and_a_quote_in_a_char_still_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tree(root)
            write(root, 'services/catalyst/worlds/src/lib.rs', '''#[cfg(test)]
mod tests {
    fn seed() { q("{}"); }
}
fn f<'a>(x: &'a str) -> (char, &'static str) { ('"', "SELECT 1 FROM social.communities") }
''')
            self.assertEqual([m.split(': ')[0] for m in messages(root)], ['services/catalyst/worlds/src/lib.rs:5'])

    def test_a_spanning_file_is_left_out_and_must_exist(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tree(root, MANIFEST + '[spanning]\n"services/catalyst/worlds/src/gc.rs" = "lists every table"\n')
            self.assertEqual(messages(root), ['docs/table-edges.toml: [spanning] services/catalyst/worlds/src/gc.rs does not exist'])
            write(root, 'services/catalyst/worlds/src/gc.rs', 'const T: &str = "social.communities";\n')
            self.assertEqual(messages(root), [])

    def test_a_schema_without_an_owner_and_an_owner_that_is_no_module_are_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tree(root, '[schemas]\ncontent = "content"\nsocial = "chat"\n[edges]\n')
            self.assertEqual(messages(root)[:2], [
                'docs/table-edges.toml: schema worlds has no owner in [schemas]',
                'docs/table-edges.toml: [schemas] social is owned by chat, which is no module'])

    def test_the_repository_passes(self):
        self.assertEqual(messages(check.ROOT), [])


if __name__ == '__main__':
    unittest.main()
