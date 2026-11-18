"""Count the movement scene's re-dispatches the traces hide.

A frame k+1 that dispatches while frame k's dispatch got no reply within frame k can only be a
re-dispatch (the scene was in flight when frame k+1 queued its scenes). Its reply landed in time
when frame k+1 applies a reply with scene_reply_frames 0.
"""
import glob
import json
import os
import sys

tot = {"late_dispatch": 0, "redispatch": 0, "re_on_time": 0, "held": 0, "flag_true": 0}
for d in sys.argv[1:]:
    c = dict.fromkeys(tot, 0)
    offs = []
    for f in sorted(glob.glob(os.path.join(d, "*.jsonl"))):
        with open(f) as fh:
            t = [json.loads(line) for line in fh]
        t = [r["extra"] for r in t if r.get("type") == "frame"]
        for a, b in zip(t, t[1:]):
            c["flag_true"] += bool(b.get("scene_redispatch"))
            a_sent = a.get("scene_sent") is not None
            a_on_time = a.get("scene_reply_frames") == 0
            if not a_sent or a_on_time:
                continue
            c["late_dispatch"] += 1
            if b.get("scene_sent") is not None:
                c["redispatch"] += 1
                offs.append(b["scene_sent"])
                c["re_on_time"] += b.get("scene_reply_frames") == 0
            else:
                c["held"] += 1
    for k in tot:
        tot[k] += c[k]
    offs.sort()
    print(os.path.basename(d.rstrip("/\\")), c,
          "redispatch sent ms p50/max", offs[len(offs) // 2] if offs else None, offs[-1] if offs else None)
print("total", tot)
