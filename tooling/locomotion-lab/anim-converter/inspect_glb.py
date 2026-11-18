import json, struct, sys
def load(p):
    b=open(p,'rb').read(); n=struct.unpack_from('<I',b,12)[0]; return json.loads(b[20:20+n])
for p in sys.argv[1:]:
    j=load(p); print('==',p.split('/')[-1], j['asset'])
    nodes=j['nodes']
    print('scenes',j.get('scenes'), 'scene', j.get('scene'))
    print('nodes', len(nodes), [n.get('name') for n in nodes][:12])
    roots=j['scenes'][0]['nodes']; print('roots',[ (nodes[r].get('name'), nodes[r].get('rotation'), nodes[r].get('scale'), nodes[r].get('translation'), nodes[r].get('children')) for r in roots])
    for i,n in enumerate(nodes[:6]): print(i, n)
    print('skins', len(j.get('skins',[])), 'meshes', len(j.get('meshes',[])))
    for a in j['animations']:
        paths={}
        for c in a['channels']:
            paths[c['target']['path']]=paths.get(c['target']['path'],0)+1
        s=a['samplers'][a['channels'][0]['sampler']]
        acc=j['accessors'][s['input']]
        print('anim',a['name'],paths,'interp',set(x.get('interpolation','LINEAR') for x in a['samplers']),'keys',acc['count'],acc.get('min'),acc.get('max'))
        tn=sorted(set(nodes[c['target']['node']]['name'] for c in a['channels']))
        print(' targets',len(tn), tn[:5])
