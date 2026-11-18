# pass rate of each stage check over the release-phase sweep: python -I passrate.py <sweep.json> <stage dirs...>
import json, sys
sw = json.load(open(sys.argv[1]))['sweep']
M = {'stopDistPos': 'stopD', 'stopT': 'stopT', 'heldDist': 'held', 'peakSpeed': 'peak', 'over': 'over', 'totalDist': 'total'}
def ok(c, v):
    k = c['kind']
    if k == 'abs': return abs(v - c['expect']) <= c['tol'] + 1e-9
    if k == 'max': return v <= c['expect'] + 1e-9
    if k == 'min': return v >= c['expect'] - 1e-9
    if k == 'range': return c['lo'] <= v <= c['hi']
for st in sys.argv[2:]:
    e = json.load(open(f'{st}/expect.json'))
    runs = {}
    for c in e['checks']:
        key = f"{c['scenario']}__fps{c['fps']}"
        if key not in sw or M.get(c['metric']) not in sw[key]: continue
        vals = sw[key][M[c['metric']]]['values']
        p = [ok(c, v) for v in vals]
        runs.setdefault(key, [True] * len(p)); runs[key] = [a and b for a, b in zip(runs[key], p)]
        r = sum(p) / len(p)
        want = f"{c['expect']} +- {c['tol']}" if c['kind'] == 'abs' else f"{c['lo']}..{c['hi']}" if c['kind'] == 'range' else f"{c['kind']} {c['expect']}"
        print(f"{st.split('/')[-1]:22} {key:38} {c['metric']:12} {want:22} pass {r*100:5.1f}%  (n {len(p)})")
    for k, p in runs.items(): print(f"{st.split('/')[-1]:22} {k:38} ALL CHECKS   pass {sum(p)/len(p)*100:5.1f}%")
