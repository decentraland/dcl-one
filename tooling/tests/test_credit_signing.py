"""Keep the direct credit signing sites limited to purchase authorizations."""
import importlib.util
from pathlib import Path
import re
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
CREDITS = Path('services/catalyst/shop/src/credits')
SPEC = importlib.util.spec_from_file_location('table_edge_check', ROOT / 'tooling/table-edge-check.py')
rust = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(rust)

# Include method references and qualified calls. Compare a list so a second
# call inside an approved function also needs review.
TOKEN = re.compile(r'\bfn\s+(\w+)|\bsign_credit\b|[{};]')


def references(text):
    code, _ = rust.split_rust(text)
    functions = []
    depth = 0
    pending = None
    for token in TOKEN.finditer(code):
        if token[1]:
            pending = token[1]
        elif token[0] == '{':
            depth += 1
            if pending:
                functions.append((depth, pending))
                pending = None
        elif token[0] == '}':
            if functions and functions[-1][0] == depth:
                functions.pop()
            depth -= 1
        elif token[0] == ';':
            pending = None
        else:
            yield functions[-1][1] if functions else '<module>'


class CreditSigning(unittest.TestCase):
    def test_signing_sites(self):
        paths = subprocess.check_output(
            ['git', 'grep', '--untracked', '-lzF', 'sign_credit', '--', '*.rs'], cwd=ROOT
        ).decode().split('\0')
        found = []
        for path in map(Path, filter(None, paths)):
            if path == Path('services/catalyst/tests/shop/credits_chain.rs'):
                continue
            if path == CREDITS / 'name_route/fork_tests.rs':
                parent = (ROOT / CREDITS / 'name_route/mod.rs').read_text(encoding='utf-8')
                self.assertRegex(rust.split_rust(parent)[0], r'#\[cfg\(test\)\]\s*mod fork_tests;')
                continue
            text = (ROOT / path).read_text(encoding='utf-8')
            if path == CREDITS / 'digest.rs':
                # The wallet has inline tests for the signature itself.
                spans, _ = rust.test_spans(rust.split_rust(text)[0])
                for start, end in reversed(spans):
                    text = text[:start] + text[end:]
            found.extend((str(path), name) for name in references(text))
        self.assertCountEqual(found, [
            (str(CREDITS / 'batch.rs'), 'credit_out'),
            (str(CREDITS / 'publication.rs'), 'answer'),
            (str(CREDITS / 'name_route/mod.rs'), 'signed_answer'),
        ])

    def test_duplicate_and_qualified_references(self):
        self.assertEqual(list(references('''
            // wallet.sign_credit(id)
            fn answer() {
                let label = r#"sign_credit"#;
                if ready { wallet.sign_credit(id); }
                wallet.sign_credit(id);
            }
            fn other() { let sign = Wallet::sign_credit; }
        ''')), ['answer', 'answer', 'other'])
