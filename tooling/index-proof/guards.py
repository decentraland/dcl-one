"""Translate only the two supported Rust guards. Reject edits outside the grammar."""
from pathlib import Path
import re

SERVICE = Path(__file__).resolve().parents[2] / "services/catalyst"
TOKEN = re.compile(r"""//[^\n]*|/\*|\b(?:r|br|cr)(\#*)"|"(?:\\.|[^"\\])*"|'(?:\\(?:x..|u\{[^}]*\}|.)|[^'\\])'|["]""", re.S)


def uncommented(source):
    """Drop Rust comments. Literals keep their contents, even ones resembling comments."""
    kept, at = [], 0
    while token := TOKEN.search(source, at):
        start, end = token.span()
        kept.append(source[at:start])
        if token[0] == "/*":
            depth = 1
            while depth:
                edge = re.compile(r"/\*|\*/").search(source, end)
                if not edge:
                    raise ValueError("Unterminated Rust comment")
                depth += 1 if edge[0] == "/*" else -1
                end = edge.end()
            kept.append(" ")
        elif not token[0].startswith("//"):
            if token[1] is not None:
                end = source.find('"' + token[1], end) + 1 + len(token[1])
                if end <= len(token[1]):
                    raise ValueError("Unterminated Rust raw string")
            elif token[0] == '"':
                raise ValueError("Unterminated Rust string")
            kept.append(source[start:end])
        at = end
    return "".join(kept) + source[at:]


def rust(path):
    return uncommented(path.read_text())


def only(pattern, source, name):
    found = re.findall(pattern, source, re.S)
    if len(found) != 1:
        raise ValueError(f"Expected one supported {name} guard")
    return found[0]


def guards():
    jobs = rust(SERVICE / "jobs/src/lib.rs")
    check = only(r"pub async fn check\(&self, tx: &mut PgConnection\) -> Result<\(\), FenceError> \{(.*?)\n    }", jobs, "fence")
    prefix, predicate = check.rsplit("if ", 1)
    expected = """let current: Option<i64> = sqlx::query_scalar(
        "SELECT generation FROM ops.job_lease_fence WHERE namespace = $1 AND name = $2 FOR SHARE",
        )
        .bind(&*self.namespace)
        .bind(&*self.name)
        .fetch_optional(tx)
        .await
        .map_err(FenceError::Database)?;"""
    if prefix.split() != expected.split():
        raise ValueError("unexpected fence precondition")
    test, = re.findall(r"^(current == Some\(self\.generation\)) \{\s*Ok\(\(\)\)\s*} else \{\s*"
                       r"Err\(FenceError::Fenced \{[^{}]*}\)\s*}\s*$", predicate)
    scan = rust(SERVICE / "chain-index/src/runtime/scan.rs")
    admits = only(r"pub fn admits\(self, estimate: usize\) -> bool \{\s*([^{}]+?)\s*}", scan, "budget")
    if admits != "!self.first_window_used || estimate.max(1) <= self.remaining":
        raise ValueError("unsupported budget expression")
    return test, admits


def lean():
    test, admits = guards()
    lease = test.replace("Some(self.generation)", "some held")
    budget = admits.replace("self.first_window_used", "used").replace(
        "estimate.max(1) <= self.remaining", "decide (max estimate 1 ≤ remaining)")
    return (f"\ndef leaseAllows (current : Option Int) (held : Int) : Bool := {lease}\n"
            f"def admitsWindow (used : Bool) (estimate remaining : Nat) : Bool := {budget}\n")
