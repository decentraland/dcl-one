"""Select index and proof inputs for CI routing and the reviewed-source check."""
import hashlib
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
CATALYST = "services/catalyst/"
MARKET = CATALYST + "shop/src/market/"
LAND = CATALYST + "land-authz/src/"
CHAIN = CATALYST + "chain-index/src/"
SHOP_SCHEMA = "schemas/30_shop.sql"
LAND_SCHEMA = "schemas/33_land_authz.sql"
PROOF = "tooling/index-proof/"
WORKFLOW = ".github/workflows/index-verification.yml"
FILES = {
    SHOP_SCHEMA, LAND_SCHEMA, WORKFLOW,
    "tooling/migration/rebind-legacy-catalogue-to-testnet.sql",
    "tooling/migration/rebuild-quarantined-legacy-sepolia-trades.sql",
    "schemas/60_ops.sql", "schemas/35_shop_account_listing.sql",
    CATALYST + "jobs/src/lib.rs", CATALYST + "jobs/src/dispatch.rs",
    CATALYST + "shared/src/casts.rs",
    CATALYST + "Cargo.lock", CATALYST + "Cargo.toml",
    CATALYST + "shop/src/evm/addresses.json",
    *(CATALYST + crate + "/Cargo.toml" for crate in ("chain-index", "shop", "land-authz", "jobs", "shared")),
}
# Include new folds, nested SQL, oracle fixtures and replay harnesses by default.
FIXTURES = CATALYST + "tests/fixtures/shop/"
MIGRATIONS = "schemas/migrations/"
TREES = (CHAIN, MARKET, PROOF, FIXTURES, MIGRATIONS)
# Include schema references, search paths and unqualified fence references.
INDEX_SQL = re.compile(rb"\b(?:shop|land_authz|job_lease_fence|chain_cursor|trade_event|projection_write)\b", re.I)
# API routes, payment provider integrations and their standalone test data.
UNRELATED = {"orders.rs", "profiles", "profiles.rs", "search", "search.rs",
             "transak.rs", "transak_tests.rs", "wert.rs", "wert_tests.rs"}


def selected(path):
    if path in FILES:
        return True
    if path.endswith(".md"):
        return False
    if path.startswith(FIXTURES):
        family = path[len(FIXTURES):].split("/")[0].split("@")[0]
        if family in {"credit-hash", "credits-server", "rentals-graph", "across-name-route"}:
            return False
        return not Path(path).name.startswith(("CollectionDiscountCoupon", "CouponManager", "CreditsManager"))
    if path.startswith(MARKET):
        return path[len(MARKET):].split("/")[0] not in UNRELATED
    if path.startswith(LAND):
        return path[len(LAND):].split("/")[0].removesuffix(".rs") in {"indexer", "publication", "events", "lib"}
    return path.startswith(TREES)


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def paths(*args):
    return {p.decode("utf-8", "surrogateescape") for p in git(*args).split(b"\0") if p}


# Ignore only the prose in ordinary standalone Rust line comments. Consume
# literals before looking for comments, preserving SQL, docs and line numbers.
# Fall back to byte comparison for block comments and unclosed literals.
TOKEN = re.compile(rb'//[^\n]*|/\*|\b[bc]?r(#*)".*?"\1|\x27"\x27|"(?:[^"\\]|\\.)*"|"', re.S)


def review_bytes(path, data):
    if not path.startswith(CATALYST) or not path.endswith(".rs"):
        return data
    chunks = []
    start = 0
    for token in TOKEN.finditer(data):
        value = token[0]
        if value in (b"/*", b'"'):
            return data
        if value.startswith(b"//") and not value.startswith((b"///", b"//!")):
            line = data.rfind(b"\n", 0, token.start()) + 1
            if not data[line:token.start()].strip(b" \t"):
                chunks.append(data[start:token.start()] + b"//")
                start = token.end()
    return b"".join(chunks) + data[start:]


def reviewed():
    names = paths("ls-files", "-z", "--cached", "--", *TREES, LAND, *FILES)
    entries = {}
    for p in names:
        if not selected(p) or p == PROOF + "sources.sha256" or not (ROOT / p).is_file():
            continue
        data = (ROOT / p).read_bytes()
        if not p.startswith(MIGRATIONS) or INDEX_SQL.search(data):
            entries[p] = hashlib.sha256(review_bytes(p, data)).hexdigest()
    return entries


def changed(base, head):
    # Treat renames as deletion plus addition so moving code out is visible.
    names = paths("diff", "--no-renames", "--name-only", "-z", base, head, "--")
    migrations = {p for p in names if p.startswith(MIGRATIONS) and selected(p)}
    if any(map(selected, names - migrations)):
        return True
    if not migrations:
        return False
    # Check both versions so dropping the last relevant statement still runs CI.
    for tree in (base, head):
        for path in migrations & paths("ls-tree", "-r", "--name-only", "-z", tree, "--", MIGRATIONS):
            if INDEX_SQL.search(git("show", f"{tree}:{path}")):
                return True
    return False


if __name__ == "__main__":
    print("run=" + str(changed(*sys.argv[1:])).lower())
