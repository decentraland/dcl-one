# Count late replies the movement scene reads as on time (index.ts replyLateFrames: first published reply within 0.1
# of the requested velocity), from trace data only: a dispatch in the frame where the previous tick's reply landed
# late (scene_reply_frames 1), whose last two published replies are visible and differ.
import json, sys, glob, math
def d(a, b): return math.dist(a, b)
tot = mis = 0; ex = []
for f in sys.argv[1:]:
    F = [json.loads(l) for l in open(f) if l.strip()]; F = [x for x in F if x['type'] == 'frame']
    sent = [i for i, x in enumerate(F) if x['extra'].get('scene_sent') is not None]
    out = {}  # dispatch frame -> published velocity (visible reply)
    for i, x in enumerate(F):
        e = x['extra']
        if e.get('scene_tick') == 1 and isinstance(e.get('scene_reply_frames'), int): out[i - e['scene_reply_frames']] = e['vel_requested']
    for a, b, c in zip(sent, sent[1:], sent[2:]):
        # tick at c; previous ticks at b (late if its reply landed at c) and a
        e = F[c]['extra']
        if e.get('scene_reply_frames') != 1 or c - 1 != b: continue
        if b not in out or a not in out: continue
        if out[a] is None or out[b] is None: continue
        if d(out[a], out[b]) < 1e-3: continue  # equal replies: lateness does not matter
        req = F[c - 1]['extra']['vel_requested']
        if d(req, out[a]) > 1e-3: continue  # the applied one must be tick a's
        tot += 1
        if d(out[b], req) <= 0.1:
            mis += 1; ex.append(f"{f.split('/')[-1][:40]} tick@{c} pub {out[b][1]:.3f} req {req[1]:.3f}")
print('late ticks with distinct last replies', tot, 'read as on time', mis)
print('\n'.join(ex[:20]))
