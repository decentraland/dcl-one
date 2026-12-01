"""Compare rendered clip feedback with native root and support toe over the entire reversal."""
import json
import math
from pathlib import Path
import runpy
import statistics
import sys

from mathutils import Quaternion, Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))
from prepare_arcade import Clip, UP

study = runpy.run_path(str(Path(__file__).with_name('prepare-simple.py')))
capture_path, traces = map(Path, sys.argv[sys.argv.index('--') + 1:])
frames = study['capture'](capture_path)
neutral = [f for f in frames if f[0] == 0][-1]
_, scale, _ = study['retargeter'](neutral)
def flat(v):
    return Vector((v.x, 0, v.z))

for g, (key, take) in enumerate(zip(('walk', 'jog', 'sprint'), ('WalkReference', 'JogReference', 'RunReference'))):
    seq = [f for f in frames if f[0] in [1+3*g, 2+3*g]]
    seq.insert(0,[f for f in frames if f[0] == 3*g][-1])
    clip = Clip(study['ASSETS'] / (take+'.glb'))
    trace = [json.loads(line) for line in (traces / ('side-'+key+'.jsonl')).read_text().splitlines()]
    rows = [r for r in trace if r['type']=='frame']
    edge = next(r['t'] for r in rows if r['in']['right']<0)
    angle = -math.pi/2-math.atan2(82.533562,-56.464249)
    ref_to_scene = Quaternion(UP,angle)
    initial = Vector(rows[0]['pos'])
    samples, phase_errors, root_errors, heading_errors = [], [], [], []
    for r in rows:
        if not edge-.15 <= r['t'] < edge+1.05:
            continue
        active = next((a for a in r['extra']['anim'] if a['clip']==take and a['w']>.98),None)
        if not active:
            continue
        phase = active['t']*3
        j = min(180,round(phase*60))
        _, _, _, root, yaw, points, _ = seq[j]
        def scene(v):
            q = ref_to_scene @ v
            return Vector((-q.x,q.y,q.z))
        ref = scene((root-seq[0][3])*scale)
        position = Vector(r['pos'])-initial
        observed_yaw = -math.radians(r['yaw_avatar'])
        error_yaw = observed_yaw-yaw-angle
        root_errors.append(flat(position-ref).length)
        heading_errors.append(abs(math.degrees(math.atan2(math.sin(error_yaw), math.cos(error_yaw)))))
        phase_errors.append(abs(phase-(r['t']-edge+1.5)))
        baked, _ = clip.fk(phase)
        recorded, observed = {}, {}
        for side in ('Left','Right'):
            toe = side+'ToeBase'
            recorded[side] = ref + scene(Quaternion(UP,yaw) @ (points[toe]*scale))
            foot = Quaternion(UP,observed_yaw) @ baked['Avatar_'+toe]
            observed[side] = position + Vector((-foot.x,foot.y,foot.z))
        samples.append((r['t'],recorded,observed))
    slip = []
    for i, (t,a,b) in enumerate(samples):
        # 100 ms with little horizontal travel in the source and the toe near its floor.
        later = next((s for s in samples[i+1:] if s[0]>=t+.10),None)
        if not later or later[0]-t>.16:
            continue
        for side in a:
            native_floor = neutral[5][side+'ToeBase'].y*scale
            span = [x[1][side] for x in samples[i:] if x[0]<=later[0]]
            if max(p.y for p in span)-native_floor>.035 or max(flat(p-a[side]).length for p in span)>.025:
                continue
            slip.append(flat(later[2][side]-b[side]).length*100)
    assert len(samples)>20
    result = dict(gait=key, samples=len(samples), phaseMedianMs=round(statistics.median(phase_errors)*1000,1),
                  rootMedianCm=round(statistics.median(root_errors)*100,1),
                  yawMedianDeg=round(statistics.median(heading_errors),1), supportWindows=len(slip),
                  supportMedianCm=round(statistics.median(slip),1) if slip else None,
                  supportMaxCm=round(max(slip),1) if slip else None)
    print(json.dumps(result))
    assert result['phaseMedianMs'] < 50 and result['rootMedianCm'] < 12 and result['yawMedianDeg'] < 10, result
