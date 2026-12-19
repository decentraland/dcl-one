"""Audit a Cancun block against an independently supplied header hash."""
import argparse
import json
import re
from pathlib import Path
import subprocess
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
    fields = "parentHash sha3Uncles miner stateRoot transactionsRoot receiptsRoot logsBloom difficulty number gasLimit gasUsed timestamp extraData mixHash nonce baseFeePerGas withdrawalsRoot blobGasUsed excessBlobGas parentBeaconBlockRoot"
    numbers = "difficulty number gasLimit gasUsed timestamp baseFeePerGas blobGasUsed excessBlobGas".split()
    return keccak(rlp.encode([(q if k in numbers else raw)(b[k]) for k in fields.split()]))


def transaction(t):
    kind = q(t["type"])
    check(kind in range(4), "unsupported transaction")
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


def main():
    p = argparse.ArgumentParser()
    p.add_argument("height", type=int)
    p.add_argument("anchor", help="trusted block hash from an independent source")
    p.add_argument("file", type=Path)
    p.add_argument("--rpc")
    p.add_argument("--first", type=int, help="inclusive first height for range mode")
    a = p.parse_args()
    if a.rpc:
        def call(method, *params):
            payload = json.dumps(dict(jsonrpc="2.0", id=1, method=method, params=params))
            data = json.loads(subprocess.check_output(["curl", "-fsS", "--max-time", "45", "--retry", "2",
                              "-H", "Content-Type: application/json", "--data-binary", "@-", a.rpc], input=payload.encode()))
            check("result" in data, str(data.get("error")))
            return data["result"]
        first = a.height if a.first is None else a.first
        check(0 <= first <= a.height, "invalid bounds")
        blocks = [[call("eth_getBlockByNumber", hex(h), True), call("eth_getBlockReceipts", hex(h))]
                  for h in range(first, a.height + 1)]
        logs = call("eth_getLogs", dict(fromBlock=hex(first), toBlock=hex(a.height)))
        data = [*blocks[0], logs] if a.first is None else [blocks, logs]
        a.file.write_text(json.dumps(data))
    if a.first is not None:
        blocks, logs = json.loads(a.file.read_text())
        audit_range(a.first, a.height, a.anchor, blocks, logs)
        print(len(blocks), "linked blocks,", len(logs), "logs match authenticated receipts in order")
        return
    block, receipts, logs = json.loads(a.file.read_text())
    audit(a.height, a.anchor, block, receipts, logs)
    print(a.height, len(receipts), "receipts,", len(logs), "logs match both authenticated tries")


if __name__ == "__main__":
    main()
