"""Translate only the two supported Rust guards. Reject edits outside the grammar."""
from pathlib import Path
import re

SERVICE = Path(__file__).resolve().parents[2] / "services/catalyst"


def guards():
    jobs = (SERVICE / "jobs/src/lib.rs").read_text()
    check, = re.findall(r"pub async fn check\(&self, tx: &mut PgConnection\) -> Result<\(\), FenceError> \{(.*?)\n    }", jobs, re.S)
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
    scan = (SERVICE / "chain-index/src/runtime/scan.rs").read_text()
    admits, = re.findall(r"pub fn admits\(self, estimate: usize\) -> bool \{\s*([^{}]+?)\s*}", scan)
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
