"""Select index and proof inputs for CI routing and the reviewed-source check."""
import hashlib
from pathlib import Path
import re
import subprocess
import sys

from guards import uncommented

ROOT = Path(__file__).resolve().parents[2]
CATALYST = "services/catalyst/"
MARKET = CATALYST + "shop/src/market/"
LAND = CATALYST + "land-authz/src/"
CHAIN = CATALYST + "chain-index/src/"
CREDITS = CATALYST + "shop/src/credits/"
RENTALS = CATALYST + "shop/src/rentals/"
SHOP_SCHEMA = "schemas/30_shop.sql"
LAND_SCHEMA = "schemas/33_land_authz.sql"
PROOF = "tooling/index-proof/"
WORKFLOW = ".github/workflows/index-verification.yml"
SWITCHES = {CATALYST + "config/src/shop.rs", CATALYST + "src/settings.rs"}
SWITCH_FIELDS = (b"idle_backoff", b"adaptive_windows", b"share_timestamps")
# Only the lines that run a table test count in these files.
TABLE_TESTS = {CREDITS + "mod.rs": (b"price_tests", b"wallet_cases_tests"),
               RENTALS + "mod.rs": (b"verdict_tests",), LAND + "tests.rs": (b"land_cases",)}
FILES = {
    *SWITCHES, *TABLE_TESTS,
    SHOP_SCHEMA, LAND_SCHEMA, WORKFLOW,
    "tooling/migration/rebind-legacy-catalogue-to-testnet.sql",
    "tooling/migration/rebuild-quarantined-legacy-sepolia-trades.sql",
    "schemas/60_ops.sql", "schemas/35_shop_account_listing.sql",
    CATALYST + "jobs/src/lib.rs", CATALYST + "jobs/src/dispatch.rs",
    CATALYST + "shared/src/casts.rs",
    CATALYST + "Cargo.lock", CATALYST + "Cargo.toml",
    CATALYST + "shop/src/evm/addresses.json",
    # The rules Price, Debt, Wallet, WalletPasses, Rentals and Land state, with their tables and tests.
    CATALYST + "shop/src/types.rs",
    *(CREDITS + name for name in ("settlement.rs", "authorize.rs", "wallet.rs", "usage.rs", "alerts.rs",
                                  "price_cases.txt", "price_tests.rs", "wallet_cases.txt", "wallet_cases_tests.rs")),
    *(RENTALS + name for name in ("index.rs", "status.rs", "handlers.rs", "db.rs",
                                  "verdict_cases.txt", "verdict_tests.rs")),
    LAND + "tests/land_cases.txt", LAND + "tests/land_cases.rs",
    *(CATALYST + crate + "/Cargo.toml" for crate in ("chain-index", "shop", "land-authz", "jobs", "shared")),
}
PARTS = SWITCHES | TABLE_TESTS.keys()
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


# Only normalize comments before the first Rust token. Beyond that point
# even a line starting with // may be part of a literal or a block comment.
def review_bytes(path, data):
    if not path.startswith(CATALYST) or not path.endswith(".rs"):
        return data
    prefix = []
    offset = 0
    for line in data.splitlines(keepends=True):
        stripped = line.lstrip(b" \t")
        if stripped.startswith(b"//") and not stripped.startswith((b"///", b"//!")):
            prefix.append(line[:len(line)-len(stripped)] + b"//" + stripped[len(stripped.rstrip(b"\r\n")):])
        elif stripped.strip(b"\r\n"):
            break
        else:
            prefix.append(line)
        offset += len(line)
    return b"".join(prefix) + data[offset:]


def switch(data, field):
    # Include the full clap attribute and each runtime assignment, even
    # when formatted across lines. A commented-out declaration has no effect.
    config = rb"#\[arg\([^]]*\)\]\s*pub marketplace_index_" + field + rb"\s*:[^,]+,"
    wiring = rb"\b" + field + rb"\s*:[^,]+,"
    return re.findall(config + b"|" + wiring, uncommented(data.decode()).encode())


def switches(data):
    # A tree can lack a switch. Match removals by comparing both trees.
    return b"\n".join(found for field in SWITCH_FIELDS for found in switch(data, field))


def modules(path, data):
    code = uncommented(data.decode()).encode()
    return b"\n".join(found for name in TABLE_TESTS[path]
                      for found in re.findall(rb"(?:#\[[^]]*\]\s*)*\bmod " + name + rb"\s*;", code))


def part(path, data):
    return switches(data) if path in SWITCHES else modules(path, data)


def reviewed():
    names = paths("ls-files", "-z", "--cached", "--", *TREES, LAND, *FILES)
    entries = {}
    for p in names:
        if not selected(p) or p == PROOF + "sources.sha256" or not (ROOT / p).is_file():
            continue
        data = (ROOT / p).read_bytes()
        if p in SWITCHES:
            for field in SWITCH_FIELDS:
                if len(switch(data, field)) != 1:
                    raise SystemExit(f"Expected one supported {field.decode()} declaration in {p}")
        if p in PARTS:
            data = part(p, data)
        if not p.startswith(MIGRATIONS) or INDEX_SQL.search(data):
            entries[p] = hashlib.sha256(review_bytes(p, data)).hexdigest()
    return entries


def changed(base, head):
    # Treat renames as deletion plus addition so moving code out is visible.
    names = paths("diff", "--no-renames", "--name-only", "-z", base, head, "--")
    migrations = {p for p in names if p.startswith(MIGRATIONS) and selected(p)}
    for path in names & PARTS:
        def snapshot(tree):
            if not paths("ls-tree", "-r", "--name-only", "-z", tree, "--", path):
                return None
            return part(path, git("show", f"{tree}:{path}"))
        if snapshot(base) != snapshot(head):
            return True
    if any(map(selected, names - migrations - PARTS)):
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
