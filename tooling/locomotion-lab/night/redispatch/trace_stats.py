"""Per-stage stats of the movement scene's tick timing keys in movement traces.

usage: python -I trace_stats.py <stage dir>...
"""
import glob
import json
import os
import sys


def q(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(p * len(xs)))] if xs else None


def tri(xs):
    if not xs:
        return "n=0"
    return f"n={len(xs)} min={min(xs):.2f} p10={q(xs,.1):.2f} p50={q(xs,.5):.2f} p90={q(xs,.9):.2f} max={max(xs):.2f}"


for d in sys.argv[1:]:
    traces = []
    for f in sorted(glob.glob(os.path.join(d, "*.jsonl"))):
        with open(f) as fh:
            rows = [json.loads(line) for line in fh]
        traces.append([r for r in rows if r.get("type") == "frame"])
    frames = [x for t in traces for x in t]
    ex = [x["extra"] for x in frames]
    sent = [e["scene_sent"] for e in ex if e.get("scene_sent") is not None]
    red = sum(1 for e in ex if e.get("scene_redispatch"))
    rep = [e for e in ex if e.get("scene_reply_late") is not None]
    ontime = [-e["scene_reply_late"] for e in rep if e["scene_reply_frames"] == 0]
    late = [e for e in rep if e["scene_reply_frames"] >= 1]
    late_ms = [e["scene_reply_late"] for e in late]
    late_nodisp = sum(1 for e in late if e.get("scene_sent") is None)
    nothing = sum(1 for e in ex if e.get("scene_sent") is None and e.get("scene_reply_late") is None)
    dts = [x["dt"] * 1000 for t in traces for x in t[1:]]
    print(os.path.basename(d.rstrip("/\\")))
    print(f" frames={len(frames)} dispatched={len(sent)} redispatch={red} replies={len(rep)} "
          f"ontime={len(ontime)} late={len(late)} late_applied_in_frame_without_dispatch={late_nodisp} "
          f"frames_no_send_no_reply={nothing}")
    kinds = sorted(set(e["scene_reply_frames"] for e in late))
    print(" lateFrames", {k: sum(1 for e in late if e["scene_reply_frames"] == k) for k in kinds})
    print(" sent_after_loop_start_ms", tri(sent))
    print(" ontime_margin_before_deadline_ms", tri(ontime))
    print(" late_after_deadline_ms", tri(late_ms))
    print(" dt_ms", tri(dts))
    # a late reply seen at the next loop's first poll: dt_next - late ~= the dispatch frame's
    # loop start->deadline span (the loop budget), give or take the loops' start offsets
    budget = []
    for t in traces:
        for a, b in zip(t, t[1:]):
            eb = b["extra"]
            if eb.get("scene_reply_late") is not None and eb["scene_reply_frames"] == 1:
                budget.append(b["dt"] * 1000 - eb["scene_reply_late"])
    print(" dt_next - late (~ loop budget of dispatch frame) ms", tri(budget))
