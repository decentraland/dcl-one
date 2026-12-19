"""Select index and proof inputs for CI routing and the reviewed-source check."""
import hashlib
from pathlib import Path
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
    CATALYST + "Cargo.lock", CATALYST + "Cargo.toml",
    CATALYST + "shop/src/evm/addresses.json",
    *(CATALYST + crate + "/Cargo.toml" for crate in ("chain-index", "shop", "land-authz")),
}
# Include new folds, nested SQL, oracle fixtures and replay harnesses by default.
TREES = (CHAIN, MARKET, PROOF, CATALYST + "tests/fixtures/shop/")
# API routes, payment provider integrations and their standalone test data.
UNRELATED = {"orders.rs", "profiles", "profiles.rs", "search", "search.rs",
             "transak.rs", "transak_tests.rs", "wert.rs", "wert_tests.rs"}


def selected(path):
    if path in FILES:
        return True
    if path.endswith(".md"):
        return False
    if path.startswith(MARKET):
        return path[len(MARKET):].split("/")[0] not in UNRELATED
    if path.startswith(LAND):
        return path[len(LAND):].split("/")[0].removesuffix(".rs") in {"indexer", "publication", "events", "lib"}
    return path.startswith(TREES)


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def paths(*args):
    return {p.decode("utf-8", "surrogateescape") for p in git(*args).split(b"\0") if p}


def reviewed():
    names = paths("ls-files", "-z", "--cached", "--", *TREES, LAND, *FILES)
    return {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest()
            for p in names if selected(p) and p != PROOF + "sources.sha256" and (ROOT / p).is_file()}


def changed(base, head):
    # Treat renames as deletion plus addition so moving code out is visible.
    return any(map(selected, paths("diff", "--no-renames", "--name-only", "-z", base, head, "--")))


if __name__ == "__main__":
    print("run=" + str(changed(*sys.argv[1:])).lower())
