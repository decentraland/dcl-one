"""Fit DCL support-foot placement to the unmodified source Simple database, offline."""
import argparse
import hashlib
import json
import struct
import sys
from pathlib import Path

import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0,str(Path(__file__).resolve().parent))
from fit_player_feet import bake_piece

local = Path(__file__).resolve().parents[2] / '.local'

def toe_heights():
    database=local/'simple-port-build/simple.db'
    with database.open('rb') as f:
        header=f.read(356)
        _,frames,bones,_=struct.unpack_from('<4i',header)
        floor=struct.unpack_from('<d',header,24)[0]
        joints=[struct.unpack('<i3d',f.read(28)) for _ in range(bones)]
    hip_offset=356+28*bones+frames*(4+1+27*4+3*8)
    hip=np.memmap(database,dtype='<f8',mode='r',offset=hip_offset,shape=(frames,3))
    local_q=np.memmap(database,dtype='<f8',mode='r',offset=hip_offset+frames*24,shape=(frames,bones,4))
    lines=(local/'dcl-retarget/dcl-bind.ts').read_text().splitlines()
    bind,rests=[json.loads(line.split(' = ',1)[1]) for line in lines]
    toes=[next(j['source'][0] for j in bind if j['name']=='Avatar_'+side+'ToeBase') for side in ('Left','Right')]
    points,world=[],[]
    for i,(parent,*offset) in enumerate(joints[:max(toes)+1]):
        b=local_q[:,i]
        if parent<0:
            world.append(b)
            points.append(hip)
            continue
        a=world[parent]
        av,bv=a[:,:3],b[:,:3]
        aw,bw=a[:,3:4],b[:,3:4]
        world.append(np.column_stack((aw*bv+bw*av+np.cross(av,bv),
                                     (aw*bw).ravel()-np.einsum('ij,ij->i',av,bv))))
        t=2*np.cross(av,offset)
        points.append(points[parent]+offset+aw*t+np.cross(av,t))
    return (np.column_stack([points[j][:,1] for j in toes])-floor)*rests[0]['scale']

def analyze(reports, heights):
    db_hash=hashlib.sha256((local/'simple-port-build/simple.db').read_bytes()).hexdigest()
    for path in reports:
        report=json.loads(path.read_text())
        assert report['source']=='simple'
        pin=report['captureBank']
        if pin!='legacy/unpinned':
            bank=json.loads((local/'capture-banks'/(pin+'.json')).read_bytes())
            assert bank['runtime']['simple.db']==db_hash, 'Source DB differs from the capture'
        rows=report['samples']
        pairs={}
        for a,b in [('raw','source'),('ideal','raw'),('presented','ideal'),('ideal','source'),('presented','source')]:
            def point(row,key):
                return heights[int(row['sourceFrame'])] if key=='raw' else row[key]
            A=np.asarray([point(row,a) for row in rows])
            B=np.asarray([point(row,b) for row in rows])
            source_delta=B[:,1]-B[:,0]
            selected=np.abs(source_delta)>.02
            matching=source_delta*(A[:,1]-A[:,0])>0
            pairs[a+'Minus'+b.title()]=dict(rmsCm=round(float(np.sqrt(np.mean((A-B)**2)))*100,3),
                                            matching=int(np.sum(matching[selected])),distinct=int(np.sum(selected)))
        print(json.dumps(dict(capture=str(path),pairs=pairs)))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--samples',type=Path,nargs='*',help='Bake pieces active in these foot reports; default is the complete bank')
    parser.add_argument('--analyze',type=Path,nargs='+',help='Decompose toe error on recorded source frames without baking')
    args=parser.parse_args(sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else [])
    heights=toe_heights()
    if args.analyze:
        analyze(args.analyze,heights)
        raise SystemExit(0)
    source_dir=local/'player-clips'
    output=local/'simple-fit-bank'
    output.mkdir(exist_ok=True)
    pieces=json.loads((source_dir/'manifest.json').read_text())['simple']
    if args.samples:
        keys=set()
        for path in args.samples:
            for sample in json.loads(path.read_text())['samples']:
                keys.update(a['clip'] for a in sample['active'])
                keys.add(sample['requested'])
                keys.update(p['key'] for p in pieces if p['first']<=sample['sourceFrame']<=p['last'])
        pieces=[p for p in pieces if p['key'] in keys]
    for p in pieces:
        print(json.dumps(bake_piece(p,source_dir,output,heights)),flush=True)
