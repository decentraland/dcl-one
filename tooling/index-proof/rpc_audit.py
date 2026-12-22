"""Audit a Cancun block against an independently supplied header hash."""
import argparse
import json
from pathlib import Path
import subprocess
import rlp
from eth_hash.auto import keccak
from trie import HexaryTrie


def check(ok, msg):
    if not ok:
        raise ValueError(msg)


def raw(s):
    check(s.startswith("0x"), "missing hex prefix")
    return bytes.fromhex(s[2:])


def q(s):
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


def main():
    p = argparse.ArgumentParser()
    p.add_argument("height", type=int)
    p.add_argument("anchor", help="trusted block hash from an independent source")
    p.add_argument("file", type=Path)
    p.add_argument("--rpc")
    a = p.parse_args()
    if a.rpc:
        def call(method, *params):
            payload = json.dumps(dict(jsonrpc="2.0", id=1, method=method, params=params))
            data = json.loads(subprocess.check_output(["curl", "-fsS", "--max-time", "45", "--retry", "2",
                              "-H", "Content-Type: application/json", "--data-binary", "@-", a.rpc], input=payload.encode()))
            check("result" in data, str(data.get("error")))
            return data["result"]
        n = hex(a.height)
        data = [call("eth_getBlockByNumber", n, True), call("eth_getBlockReceipts", n),
                call("eth_getLogs", dict(fromBlock=n, toBlock=n))]
        a.file.write_text(json.dumps(data))
    block, receipts, logs = json.loads(a.file.read_text())
    audit(a.height, a.anchor, block, receipts, logs)
    print(a.height, len(receipts), "receipts,", len(logs), "logs match both authenticated tries")


if __name__ == "__main__":
    main()
