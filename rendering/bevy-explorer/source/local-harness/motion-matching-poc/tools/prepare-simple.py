"""Bake the instrumented Simple player's final 60 Hz output onto the DCL avatar."""
from pathlib import Path
import json
import math
import shutil
import sys

from mathutils import Matrix, Quaternion, Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))
import bake
from prepare_arcade import ROOT, STOCK

SCENE = ROOT / '.local/simple-scene'
ASSETS = SCENE / 'assets/animations'
R = 60
GAITS = ('Walk', 'Jog', 'Run')
UP = Vector((0, 1, 0))
SOURCE = {**bake.MAP, 'Spine': 'LowerBack', 'Spine1': 'Spine', 'Spine2': 'Spine1', 'Neck': 'Neck1'}
AIM = {side + a: side + b for side in ('Left', 'Right') for a, b in
       [('UpLeg', 'Leg'), ('Leg', 'Foot'), ('Foot', 'ToeBase'), ('Arm', 'ForeArm'), ('ForeArm', 'Hand')]}


def capture(path):
    frames = []
    with path.open() as f:
        names = next(f).split()
        for line in f:
            phase, tick, dbframe, x, z, yaw, *bones = map(float, line.split())
            assert len(bones) == len(names) * 12
            root = Vector((x, 0, z))
            inverse = Quaternion(UP, -yaw)
            points, rotations = {}, {}
            for i, name in enumerate(names):
                m = Matrix([bones[12*i+j:12*i+j+4] for j in (0, 4, 8)] + [[0, 0, 0, 1]])
                points[name] = inverse @ (m.translation - root)
                rotations[name] = inverse @ m.to_quaternion()
            frames.append((int(phase), int(tick), int(dbframe), root, yaw, points, rotations))
    return frames


def retargeter(neutral):
    _, _, _, _, _, rest, rest_rot = neutral
    rig = bake.Rig(STOCK / 'Idle.glb', bake.Pose({'Hips': rest['Hips']}, {}))
    gpos = {name: rig.base_positions[i] for name, i in rig.names.items()}
    def leg_length(points):
        return sum((points[a] - points[b]).length for a, b in
                   [('LeftUpLeg', 'LeftLeg'), ('LeftLeg', 'LeftFoot')])
    scale = leg_length(gpos) / leg_length(rest)
    hips = rig.names['Hips']
    def apply(frame):
        _, _, _, _, _, points, rot = frame
        local, world = [], []
        for i, parent in enumerate(rig.parents):
            name = rig.nodes[i]['name'].removeprefix('Avatar_')
            p = Quaternion() if parent is None else world[parent]
            if name in SOURCE:
                src = SOURCE[name]
                delta = rot[src] @ rest_rot[src].inverted()
                q = delta @ rig.base_rotations[i]
                if name in AIM:
                    child = AIM[name]
                    target = points[child] - points[src]
                    actual = delta @ (gpos[child] - gpos[name])
                    q = actual.rotation_difference(target) @ q
                world.append(q)
                local.append((p.inverted() @ q).normalized())
            else:
                local.append(rig.base_local[i])
                world.append(p @ local[-1])
        move = rig.translation.copy()
        offset = (points['Hips'] - rest['Hips']) * scale
        inv = rig.base_rotations[rig.parents[hips]].inverted()
        move[hips] = move[hips] + inv @ offset / rig.scale
        _, posed = rig.fk(local, move)
        # Preserve clearance of the lower toe in the source, including real flight.
        toes = ['LeftToeBase', 'RightToeBase']
        src_floor = min(rest[k].y for k in toes)
        desired = min(gpos[k].y for k in toes) + (min(points[k].y for k in toes) - src_floor) * scale
        dy = desired - min(posed[rig.names[k]].y for k in toes)
        move[hips] += inv @ (UP * dy) / rig.scale
        feet = [posed[rig.names[side + 'Foot']] + UP * dy for side in ('Left', 'Right')]
        return local, move[hips], feet
    return rig, scale, apply


def main():
    frames = capture(Path(sys.argv[sys.argv.index('--') + 1]))
    phase = {i: [f for f in frames if f[0] == i] for i in range(22)}
    assert all(phase.values()), 'Capture the reference reversals and the straight/turn/stop library'
    rig, scale, apply = retargeter(phase[0][-1])
    ASSETS.mkdir(parents=True, exist_ok=True)
    src = SCENE / 'src'
    src.mkdir(exist_ok=True)
    for name in ('main.crdt', '.dclignore', 'tsconfig.json'):
        shutil.copy2(ROOT / name, SCENE / name)
    shutil.copy2(ROOT / 'simple/index.ts', src / 'index.ts')
    shutil.copy2(STOCK / 'Idle.glb', ASSETS / 'Idle.glb')
    pkg = json.loads((ROOT / 'package.json').read_text())
    pkg['scripts']['preview'] = pkg['scripts']['preview'].replace('8127', '8131')
    (SCENE / 'package.json').write_text(json.dumps(pkg))
    meta = json.loads((ROOT / 'scene.json').read_text())
    meta['display']['title'] = 'Simple Motion Study'
    (SCENE / 'scene.json').write_text(json.dumps(meta))
    manifest = []
    for g, gait in enumerate(GAITS):
        for reference, start, end in [(True, 1 + g*3, 2 + g*3), (False, 10 + g*4, 13 + g*4)]:
            seq = [phase[start-1][-1]] + [f for p in range(start, end+1) for f in phase[p]]
            name = gait + ('Reference' if reference else 'Library')
            posed = [apply(f) for f in seq]
            bake.export_clip(rig, name, posed, rate=R, destination=ASSETS,
                             credit='Local study of Simple Motion Matching / PFNN locomotion (Daniel Holden et al.)')
            root, feet = [], []
            for f, pose in zip(seq, posed):
                root.extend(round(v, 5) for v in (f[3].x * scale, f[3].z * scale, f[4]))
                feet.extend(round(v, 4) for foot in pose[2] for v in foot)
            manifest.append(dict(name=name, pace=g, reference=reference, root=root, feet=feet))
    (src/'library.ts').write_text('export default ' + json.dumps(manifest, separators=(',', ':')) + '\n')
    print(f'{sum(len(c["root"])//3 for c in manifest)} poses; DCL scale {scale:.6f} m/source unit')
    print(f'{sum(f.stat().st_size for f in ASSETS.glob("*.glb"))/1048576:.2f} MiB of GLB')

if __name__ == '__main__':
    main()
