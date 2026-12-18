"""One production input selector for PR routing and the reviewed-source check."""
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
MODULES = {
    "chain_group", "chain_jobs", "chain_walk", "checkpoint", "collections_fold",
    "collections_index", "committee_index", "coverage", "ethereum_bid_history",
    "ethereum_bid_refold", "ethereum_sales", "event_index", "legacy_order_rebuild",
    "mana_transfers", "nft_index", "notice_cursor", "ordered", "publication",
    "sale_fold", "sale_history", "sale_input_change", "sales_index", "store_sales",
    "third_party_registry", "third_party_registry_repair", "trade_events",
    "bid_fold_nft", "bid_fold_rows",
}
# The shared Shop schema also defines unrelated API and catalogue tables.
# Select whole DDL blocks, including the bodies of projection triggers.
INDEX_OBJECT = re.compile(
    rb"\bshop\.(?:chain_\w+|nft(?:_\w+)?|sale_\w+|committee_\w+|projection_write|"
    rb"note_projection_write|acknowledge_projection_writes|legacy_order_cursor|trade_chain_state)\b", re.I)


def selected(path):
    if path in (SHOP_SCHEMA, LAND_SCHEMA, MARKET + "mod.rs"):
        return True
    if not path.endswith((".rs", ".sql")) or path.endswith(("_tests.rs", "/tests.rs")) or "/tests/" in path:
        return False
    if path.startswith(CHAIN):
        return True
    if path.startswith(LAND):
        return path[len(LAND):].split("/")[0].removesuffix(".rs") in {"indexer", "publication", "events", "lib"}
    if path.startswith(MARKET):
        module = path[len(MARKET):].split("/")[0].split(".")[0]
        return module in MODULES or module.endswith(("_index", "_fold"))
    return False


def relevant(path, data):
    if path == SHOP_SCHEMA:
        blocks = re.split(rb"(?im)(?=^(?:CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|DO)\s)", data)
        return b"\n".join(block.rstrip() for block in blocks if INDEX_OBJECT.search(block))
    if path == MARKET + "mod.rs":
        return b"\n".join(line for line in data.splitlines()
                          if any(re.search(rb"\b" + m.encode() + rb"\b", line) for m in MODULES))
    return data


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def paths(*args):
    return {p.decode("utf-8", "surrogateescape") for p in git(*args).split(b"\0") if p}


def reviewed():
    names = paths("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
                  MARKET, LAND, CHAIN, SHOP_SCHEMA, LAND_SCHEMA)
    return {p: hashlib.sha256(relevant(p, (ROOT / p).read_bytes())).hexdigest()
            for p in names if selected(p) and (ROOT / p).is_file()}


def changed(base, head):
    # Treat renames as deletion plus addition so moving code out is visible.
    args = ("diff", "--no-renames", "--name-only", "-z")
    names = paths(*args, base, head, "--")
    for path in sorted(names):
        if not selected(path):
            continue
        if path in (SHOP_SCHEMA, MARKET + "mod.rs"):
            if paths(*args, "--diff-filter=M", base, head, "--", path):
                if relevant(path, git("show", f"{base}:{path}")) == relevant(path, git("show", f"{head}:{path}")):
                    continue
        return True
    return False


if __name__ == "__main__":
    print("run=" + str(changed(*sys.argv[1:])).lower())
