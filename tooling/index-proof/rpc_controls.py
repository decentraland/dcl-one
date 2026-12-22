"""Exercise the audit against a previously captured nonempty Ethereum block."""
import copy
import json
import sys
from pathlib import Path
from rpc_audit import audit, audit_range

height, anchor, path, *parents = sys.argv[1:]
data = json.loads(Path(path).read_text())
audit(int(height), anchor, *data)
for change in ["missing", "duplicate", "reorder", "payload", "receipt", "transaction", "header", "timestamp", "bytes", "sign", "both"]:
    b, rs, ls = copy.deepcopy(data)
    if change == "missing":
        ls.pop()
    elif change == "duplicate":
        ls.append(ls[0])
    elif change == "reorder":
        ls[0], ls[1] = ls[1], ls[0]
    elif change == "payload":
        ls[0]["data"] += "00"
    elif change == "timestamp":
        ls[0]["blockTimestamp"] = hex(int(b["timestamp"], 16) + 1)
    elif change == "bytes":
        ls[0]["data"] += "  "
    elif change == "sign":
        ls[0]["blockNumber"] = "+" + ls[0]["blockNumber"]
    elif change == "receipt":
        rs.pop()
    elif change == "transaction":
        b["transactions"][0]["input"] += "00"
    elif change == "header":
        b["receiptsRoot"] = "0x" + "00"*32
    else:
        next(r for r in rs if r["logs"])["logs"][0]["data"] += "00"
        ls[0]["data"] += "00"
    try:
        audit(int(height), anchor, b, rs, ls)
    except ValueError as exc:
        print("rejected", change, exc)
    else:
        raise AssertionError(change)

if parents:
    parent, = parents
    prev = json.loads(Path(parent).read_text())
    pair = [prev[:2], data[:2]]
    logs = prev[2] + data[2]
    first, last = int(height) - 1, int(height)
    audit_range(first, last, anchor, pair, logs)
    for label, blocks, response in [
        ("truncated range", pair[1:], logs),
        ("wrong parent", [pair[1], pair[1]], logs),
        ("range omission", pair, logs[1:]),
        ("range duplicate", pair, [logs[0]] + logs),
        ("reversed range", pair, list(reversed(logs))),
    ]:
        try:
            audit_range(first, last, anchor, blocks, response)
        except ValueError as exc:
            print("rejected", label, exc)
        else:
            raise AssertionError(label)
