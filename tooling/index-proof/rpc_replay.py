"""Replay pinned captures without asking the provider for an anchor in CI."""
import copy
import gzip
import json
from pathlib import Path

from rpc_audit import audit_range, check, finalized, q

HERE = Path(__file__).resolve().parent
PINS = {
    "ethereum": (1, 26665835, 26665835, "0xf921d8d64ba8e9c67e3f69b2ea79b41570929ea1a56ed8a88574b0a80ec61b1b"),
    "polygon": (137, 97012159, 97012160, "0x09800f1eeec34821a36e6e794b3972eb1311e6a32ffc98de90267d26f1fcb05b"),
}


def rejects(reason, fn, *args):
    try:
        fn(*args)
    except ValueError as exc:
        if str(exc) != reason:
            raise
        return
    raise AssertionError(reason)


def replay(chain):
    chain_id, lo, hi, anchor = PINS[chain]
    with gzip.open(HERE / (chain + ".json.gz")) as capture:
        data = json.load(capture)
    blocks = [item[:2] for item in data]
    logs = [log for item in data for log in item[2]]
    audit_range(lo, hi, anchor, blocks, logs)
    tip = blocks[-1][0]

    def reference(method, *params):
        return hex(chain_id) if method == "eth_chainId" else tip

    check(finalized(reference, chain_id, hi) == anchor, "wrong reference")
    rejects("reference chain", finalized, reference, chain_id + 1, hi)
    rejects("unfinalized height", finalized, reference, chain_id, hi + 1)
    rejects("header", audit_range, lo, hi, "0x" + "00" * 32, blocks, logs)
    rejects("missing log", audit_range, lo, hi, anchor, blocks, logs[1:])
    altered = copy.deepcopy(blocks)
    tx = altered[0][0]["transactions"][0]
    original = tx["transactionIndex"]
    tx["transactionIndex"] = "0x1"
    rejects("transaction position", audit_range, lo, hi, anchor, altered, logs)
    tx["transactionIndex"] = original
    if chain == "ethereum":
        auth = next(t for t in altered[0][0]["transactions"] if q(t["type"]) == 4)["authorizationList"][0]
        auth["nonce"] = hex(q(auth["nonce"]) + 1)
        rejects("receipt identity", audit_range, lo, hi, anchor, altered, logs)
    else:
        altered[0][0]["extraData"] += "00"
        rejects("header", audit_range, lo, hi, anchor, altered, logs)
        capture = HERE.parents[1] / "services/catalyst/tests/fixtures/shop/collections-polygon-logs.json"
        fixture = json.loads(capture.read_text())
        subset = [l for l in (fixture if isinstance(fixture, list) else fixture["logs"]) if q(l["blockNumber"]) == hi]
        by_index = {q(l["logIndex"]): l for l in data[-1][2]}
        check(subset and all(all(by_index[q(l["logIndex"])][k] == v for k, v in l.items()) for l in subset),
              "Polygon routing fixture differs from authenticated logs")
    print(chain, len(blocks), "blocks,", len(logs), "logs verified")


if __name__ == "__main__":
    for network in PINS:
        replay(network)
