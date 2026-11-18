# Speed dip after a grounded switch between a diagonal and a cardinal key combo (W<->WD etc.).
# Usage: python -I diag_dip.py <trace.jsonl> [...]
# Speed = horizontal speed from pos deltas (pos after the frame's movement), so it is what the player sees.
import json, sys, math
def load(f):
    fr = [json.loads(l) for l in open(f, encoding='utf-8')]
    return [d for d in fr if d.get('type') == 'frame']
def hs(fr, i):
    a, b = fr[i-1], fr[i]
    dt = b['dt'] or (b['t'] - a['t'])
    if dt <= 0: return None
    return math.hypot(b['pos'][0]-a['pos'][0], b['pos'][2]-a['pos'][2]) / dt
for f in sys.argv[1:]:
    fr = load(f)
    print('#', f)
    out = []
    for i in range(2, len(fr)):
        a, b = fr[i-1]['in'], fr[i]['in']
        ka, kb = (a['fwd'], a['right']), (b['fwd'], b['right'])
        if ka == kb or ka == (0, 0) or kb == (0, 0): continue
        da = all(ka); db = all(kb)
        if da == db: continue
        # same gait, grounded around
        if a.get('sprint') != b.get('sprint') or a.get('walk') != b.get('walk'): continue
        if not all(fr[j].get('grounded') for j in range(max(1, i-3), min(len(fr), i+25))): continue
        before = [hs(fr, j) for j in range(i-3, i)]
        before = [x for x in before if x is not None]
        if not before: continue
        v0 = sum(before)/len(before)
        if v0 < 3: continue  # only from a steady jog/run
        t0 = fr[i]['t']
        after = [(fr[j]['t']-t0, hs(fr, j)) for j in range(i, len(fr)) if fr[j]['t']-t0 <= 0.35]
        after = [(t, v) for t, v in after if v is not None]
        tmin, vmin = min(after, key=lambda p: p[1])
        # stop if keys change again within window
        nxt = next((fr[j]['t']-t0 for j in range(i+1, len(fr)) if (fr[j]['in']['fwd'], fr[j]['in']['right']) != kb), 9)
        out.append((t0, ka, kb, v0, vmin, tmin, nxt))
    for t0, ka, kb, v0, vmin, tmin, nxt in out:
        print(f"t={t0:7.2f} {ka}->{kb} v0={v0:5.2f} min={vmin:5.2f} ({100*(1-vmin/v0):4.1f}% dip at +{tmin:.2f}s) next change +{nxt:.2f}s")
