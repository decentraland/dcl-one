"""Audit Ethereum and Polygon Bor blocks against an independently supplied header hash."""
import argparse
import json
import re
from pathlib import Path
import subprocess
from urllib.parse import urlsplit
import rlp
from eth_hash.auto import keccak
from trie import HexaryTrie


def check(ok, msg):
    if not ok:
        raise ValueError(msg)


def raw(s):
    check(re.fullmatch(r"0x(?:[a-fA-F0-9]{2})*", s), "invalid byte string")
    return bytes.fromhex(s[2:])


def q(s):
    check(re.fullmatch(r"0x[a-fA-F0-9]+", s), "invalid unsigned hexadecimal")
    return int(s, 16)


def block_hash(b):
    fields = "parentHash sha3Uncles miner stateRoot transactionsRoot receiptsRoot logsBloom difficulty number gasLimit gasUsed timestamp extraData mixHash nonce"
    optional = "baseFeePerGas withdrawalsRoot blobGasUsed excessBlobGas parentBeaconBlockRoot requestsHash".split()
    present = [k for k in optional if b.get(k) is not None]
    check(present == optional[:len(present)] and len(present) in (0, 1, 2, 5, 6), "header layout")
    fields += " " + " ".join(present)
    numbers = "difficulty number gasLimit gasUsed timestamp baseFeePerGas blobGasUsed excessBlobGas".split()
    return keccak(rlp.encode([(q if k in numbers else raw)(b[k]) for k in fields.split()]))


def transaction(t):
    kind = q(t["type"])
    check(kind in range(5), "unsupported transaction")
    fields = [q(t["nonce"])]
    if kind:
        fields.insert(0, q(t["chainId"]))
    if kind < 2:
        fields.append(q(t["gasPrice"]))
    else:
        fields.extend([q(t["maxPriorityFeePerGas"]), q(t["maxFeePerGas"])])
    fields.extend([q(t["gas"]), raw(t["to"] or "0x"), q(t["value"]), raw(t["input"])])
    if kind:
        fields.append([[raw(a["address"]), list(map(raw, a["storageKeys"]))] for a in t["accessList"]])
    if kind == 3:
        fields.extend([q(t["maxFeePerBlobGas"]), list(map(raw, t["blobVersionedHashes"]))])
    if kind == 4:
        fields.append([[q(a["chainId"]), raw(a["address"]), q(a["nonce"]),
                        q(a["yParity"]), q(a["r"]), q(a["s"])] for a in t["authorizationList"]])
    fields.extend(q(t[k]) for k in ["v", "r", "s"])
    return (bytes([kind]) if kind else b"") + rlp.encode(fields)


def audit(height, anchor, b, receipts, logs):
    check(q(b["number"]) == height and block_hash(b) == raw(anchor) == raw(b["hash"]), "header")
    txs, rs = HexaryTrie({}), HexaryTrie({})
    expected = []

    def position(l):
        check(raw(l["blockHash"]) == raw(anchor) and q(l["blockNumber"]) == height
              and l.get("removed") is False, "wrong block or removed")
        if l.get("blockTimestamp") is not None:
            check(q(l["blockTimestamp"]) == q(b["timestamp"]), "wrong log timestamp")
        return (q(l["transactionIndex"]), raw(l["transactionHash"]), q(l["logIndex"]),
                raw(l["address"]), list(map(raw, l["topics"])), raw(l["data"]))

    for i, (t, r) in enumerate(zip(b["transactions"], receipts, strict=True)):
        key = rlp.encode(i)
        check(q(t["transactionIndex"]) == i and raw(t["blockHash"]) == raw(anchor)
              and q(t["blockNumber"]) == height, "transaction position")
        if q(t["type"]) and t.get("yParity") is not None:
            check(q(t["v"]) == q(t["yParity"]), "transaction parity")
        txs[key] = transaction(t)
        txid = keccak(txs[key])
        check(txid == raw(t["hash"]) == raw(r["transactionHash"]) and q(r["transactionIndex"]) == i
              and raw(r["blockHash"]) == raw(anchor) and q(r["blockNumber"]) == height, "receipt identity")
        kind = q(r["type"])
        check(kind == q(t["type"]), "type")
        events = []
        for l in r["logs"]:
            row = position(l)
            check(row[:3] == (i, txid, len(expected)), "log identity")
            expected.append(row)
            events.append(list(row[3:]))
        rs[key] = (bytes([kind]) if kind else b"") + rlp.encode([
            q(r["status"]), q(r["cumulativeGasUsed"]), raw(r["logsBloom"]), events])
    check(txs.root_hash == raw(b["transactionsRoot"]), "transaction root")
    check(rs.root_hash == raw(b["receiptsRoot"]), "receipt root")
    check(expected == list(map(position, logs)), "log mismatch")


def audit_range(first, last, anchor, blocks, logs):
    """Verify a single ordered range response against a trusted final block."""
    check(0 <= first <= last and len(blocks) == last - first + 1, "wrong range length")
    end = len(logs)
    for height, (block, receipts) in zip(range(last, first - 1, -1), reversed(blocks), strict=True):
        start = end - sum(len(r["logs"]) for r in receipts)
        check(start >= 0, "missing log")
        audit(height, anchor, block, receipts, logs[start:end])
        anchor = block["parentHash"]
        end = start
    check(end == 0, "extra log")


def client(endpoint):
    def call(method, *params):
        payload = json.dumps(dict(jsonrpc="2.0", id=1, method=method, params=params))
        data = json.loads(subprocess.check_output([
            "curl", "-q", "-fsS", "--max-time", "45", "--retry", "2", "--proto", "=https,http",
            "-H", "Content-Type: application/json", "--data-binary", "@-", "--", endpoint],
            input=payload.encode()))
        check(data.get("id") == 1 and "result" in data and data["result"] is not None,
              str(data.get("error", method)))
        return data["result"]
    return call


def finalized(reference, chain, height):
    check(q(reference("eth_chainId")) == chain, "reference chain")
    tip = reference("eth_getBlockByNumber", "finalized", False)
    check(q(tip["number"]) >= height, "unfinalized height")
    block = reference("eth_getBlockByNumber", hex(height), False)
    check(q(block["number"]) == height and block_hash(block) == raw(block["hash"]), "reference header")
    if q(tip["number"]) == height:
        check(raw(tip["hash"]) == raw(block["hash"]), "inconsistent reference")
    return block["hash"]


def main():
    p = argparse.ArgumentParser()
    p.add_argument("height", type=int)
    p.add_argument("anchor", help="trusted block hash, or finalized with --reference")
    p.add_argument("file", type=Path)
    p.add_argument("--rpc")
    p.add_argument("--reference", help="trusted independent finality RPC")
    p.add_argument("--chain-id", type=int, choices=(1, 137))
    p.add_argument("--first", type=int, help="inclusive first height for range mode")
    a = p.parse_args()
    if a.reference:
        check(a.chain_id is not None, "reference requires --chain-id")
        check(not a.rpc or urlsplit(a.reference).hostname != urlsplit(a.rpc).hostname,
              "reference must be independent")
        verified = finalized(client(a.reference), a.chain_id, a.height)
        check(a.anchor == "finalized" or raw(a.anchor) == raw(verified), "anchor disagreement")
        a.anchor = verified
    check(len(raw(a.anchor)) == 32, "expected a trusted block hash")
    if a.rpc:
        call = client(a.rpc)
        if a.chain_id is not None:
            check(q(call("eth_chainId")) == a.chain_id, "provider chain")
        first = a.height if a.first is None else a.first
        check(0 <= first <= a.height, "invalid bounds")
        blocks = [[call("eth_getBlockByNumber", hex(h), True), call("eth_getBlockReceipts", hex(h))]
                  for h in range(first, a.height + 1)]
        logs = call("eth_getLogs", dict(fromBlock=hex(first), toBlock=hex(a.height)))
        data = [*blocks[0], logs] if a.first is None else [blocks, logs]
    else:
        data = json.loads(a.file.read_text())
    if a.first is not None:
        blocks, logs = data
        audit_range(a.first, a.height, a.anchor, blocks, logs)
        print(len(blocks), "linked blocks,", len(logs), "logs match authenticated receipts in order")
    else:
        block, receipts, logs = data
        audit(a.height, a.anchor, block, receipts, logs)
        print(a.height, len(receipts), "receipts,", len(logs), "logs match both authenticated tries")
    if a.rpc:
        a.file.write_text(json.dumps(data))


if __name__ == "__main__":
    main()
