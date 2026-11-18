# Parse a Unity .unity YAML scene: world transforms of GameObjects with MeshFilter + BoxCollider.
import re, sys, json, math
path = sys.argv[1]
text = open(path, encoding='utf-8').read()
docs = re.split(r'^--- !u!(\d+) &(\d+).*$', text, flags=re.M)
objs = {}
for i in range(1, len(docs), 3):
    cls, fid, body = int(docs[i]), docs[i+1], docs[i+2]
    objs[fid] = (cls, body)
def vec(body, key):
    m = re.search(key + r': \{([^}]*)\}', body)
    if not m: return None
    return {k.strip(): float(v) for k, v in (p.split(':') for p in m.group(1).split(','))}
def ref(body, key):
    m = re.search(key + r': \{fileID: (-?\d+)', body); return m.group(1) if m else None
tr = {}; go = {}
for fid, (cls, body) in objs.items():
    if cls == 1:
        go[fid] = {'name': re.search(r'm_Name: ?(.*)', body).group(1), 'active': 'm_IsActive: 1' in body,
                   'comps': re.findall(r'component: \{fileID: (\d+)\}', body)}
    elif cls == 4:
        tr[fid] = {'go': ref(body, 'm_GameObject'), 'p': vec(body, 'm_LocalPosition'), 'r': vec(body, 'm_LocalRotation'),
                   's': vec(body, 'm_LocalScale'), 'father': ref(body, 'm_Father')}
def qmul(a, b):
    ax, ay, az, aw = a; bx, by, bz, bw = b
    return (aw*bx+ax*bw+ay*bz-az*by, aw*by-ax*bz+ay*bw+az*bx, aw*bz+ax*by-ay*bx+az*bw, aw*bw-ax*bx-ay*by-az*bz)
def qrot(q, v):
    x, y, z, w = q; vx, vy, vz = v
    t = qmul(qmul(q, (vx, vy, vz, 0)), (-x, -y, -z, w)); return t[:3]
def world(fid):
    t = tr[fid]; p = (t['p']['x'], t['p']['y'], t['p']['z']); r = (t['r']['x'], t['r']['y'], t['r']['z'], t['r']['w']); s = (t['s']['x'], t['s']['y'], t['s']['z'])
    f = t['father']
    if f and f != '0' and f in tr:
        fp, fr, fs, fa = world(f)
        sp = (p[0]*fs[0], p[1]*fs[1], p[2]*fs[2])  # approx (no shear)
        return tuple(a+b for a, b in zip(fp, qrot(fr, sp))), qmul(fr, r), tuple(a*b for a, b in zip(fs, s)), fa and go[t['go']]['active']
    return p, r, s, go[t['go']]['active']
def euler(q):
    x, y, z, w = q
    # Unity ZXY order: return X, Y, Z degrees
    sinx = 2*(w*x - y*z); sinx = max(-1, min(1, sinx)); ex = math.degrees(math.asin(sinx))
    ey = math.degrees(math.atan2(2*(w*y + x*z), 1 - 2*(x*x + y*y)))
    ez = math.degrees(math.atan2(2*(w*z + x*y), 1 - 2*(x*x + z*z)))
    return ex, ey, ez
out = []
for fid, t in tr.items():
    g = go.get(t['go'])
    if not g: continue
    classes = [objs[c][0] for c in g['comps'] if c in objs]
    if 33 not in classes: continue
    mesh = [ref(objs[c][1], 'm_Mesh') for c in g['comps'] if c in objs and objs[c][0] == 33][0]
    box = [objs[c][1] for c in g['comps'] if c in objs and objs[c][0] == 65]
    p, r, s, act = world(fid)
    chain = []; f = t['father']
    while f and f != '0' and f in tr: chain.append(go[tr[f]['go']]['name']); f = tr[f]['father']
    out.append({'name': g['name'], 'path': '/'.join(reversed(chain)), 'active': act, 'mesh': mesh, 'box': bool(box),
                'pos': [round(v, 3) for v in p], 'rot': [round(v, 2) for v in euler(r)], 'scale': [round(v, 3) for v in s]})
json.dump(out, sys.stdout, indent=0)
