"""Exercise the audit against a previously captured nonempty Ethereum block."""
import copy
import json
import sys
from pathlib import Path
from rpc_audit import audit

height, anchor, path = sys.argv[1:]
data = json.loads(Path(path).read_text())
audit(int(height), anchor, *data)
for change in ["missing", "duplicate", "reorder", "payload", "receipt", "transaction", "header", "both"]:
    b, rs, ls = copy.deepcopy(data)
    if change == "missing":
        ls.pop()
    elif change == "duplicate":
        ls.append(ls[0])
    elif change == "reorder":
        ls[0], ls[1] = ls[1], ls[0]
    elif change == "payload":
        ls[0]["data"] += "00"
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
