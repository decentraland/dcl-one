"""Bake locally acquired GASP player-animation pieces onto the existing DCL rig."""

import json
import math
import runpy
import struct
import sys
from pathlib import Path

import numpy as np
from mathutils import Quaternion, Vector


def reflected(q):
    return Quaternion((q.w, q.x, -q.y, -q.z)).normalized()


def main():
    common = runpy.run_path(str(Path(__file__).with_name('player-clips.py')))
    folder_name = sys.argv[sys.argv.index('--')+1] if '--' in sys.argv else 'export'
    if folder_name not in ('export','export-cmc'):
        raise ValueError('Use a local GASP export directory')
    folder = common['local'] / 'night-gasp' / folder_name
    metadata = json.loads((folder / 'motion.json').read_text())
    names, parents = metadata['bones'], metadata['parents']
    glb = (folder / 'GaspMannequin.glb').read_bytes()
    gltf = json.loads(glb[20:20+struct.unpack_from('<I', glb, 12)[0]])
    nodes = {node.get('name'): node for node in gltf['nodes']}
    yaw = lambda radians: Quaternion((0, 1, 0), radians)

    # The exporter uses UE (X,Z,Y). The SDK recording uses UE (Y,Z,X).
    # The mesh sits at -90 degrees inside the default Mover capsule.
    gltf_to_sdk_basis = yaw(-math.pi/2)
    mesh_rotation = yaw(-math.pi/2)
    rest_world, rest_points = [], []
    for name, parent in zip(names, parents):
        node = nodes[name]
        x, y, z, w = node.get('rotation', [0, 0, 0, 1])
        px, py, pz = node.get('translation', [0, 0, 0])
        q = gltf_to_sdk_basis @ Quaternion((w,-x,-y,z)) @ gltf_to_sdk_basis.inverted()
        p = gltf_to_sdk_basis @ Vector((px,py,-pz))
        base, origin = (mesh_rotation, Vector((0,0,0))) if parent<0 else (rest_world[parent],rest_points[parent])
        rest_world.append(base @ q)
        rest_points.append(origin+base @ p)

    mapping = {'Hips':'pelvis','Spine':'spine_01','Spine1':'spine_03','Spine2':'spine_05','Neck':'neck_01','Head':'head'}
    for side, suffix in [('Left','l'),('Right','r')]:
        for target, source in [('UpLeg','thigh'),('Leg','calf'),('Foot','foot'),('ToeBase','ball'),
                               ('Shoulder','clavicle'),('Arm','upperarm'),('ForeArm','lowerarm'),('Hand','hand')]:
            mapping[side+target] = source+'_'+suffix
    indices = [names.index(mapping[name.removeprefix('Avatar_')]) for name in common['names']]
    thigh, calf, foot = [rest_points[names.index(name)] for name in ['thigh_l','calf_l','foot_l']]
    source_leg = (thigh-calf).length + (calf-foot).length
    dcl_leg = sum(Vector(common['bind'][common['names'].index('Avatar_Left'+limb)]['offset']).length
                  for limb in ('Leg','Foot'))
    ref = [reflected(q).inverted() for q in rest_world]
    rest = {'scale': dcl_leg/source_leg, 'rotations': [[q.x,q.y,q.z,q.w] for q in ref], 'correction': [0,0,0,1]}
    (folder/'gasp-bind.ts').write_text('export const source = '+json.dumps(indices)+'\nexport const rest = '+
                                      json.dumps(rest,separators=(',',':'))+'\n')

    rig, sample = common['rig_and_sampler'](9,indices,rest)
    frames = np.memmap(folder/'motion.bin','<f4',mode='r').reshape((-1,5+len(names)*7))
    pieces = []
    for take, segment in enumerate(metadata['segments']):
        first, count = segment['first'], segment['count']
        motion = []
        for frame in frames[first:first+count]:
            undo_heading = yaw(-float(frame[2]))
            points, orientations = [], []
            for px, py, pz, x, y, z, w in frame[5:].reshape((-1,7)):
                p = undo_heading @ Vector((px,py,pz))
                points.append(Vector((-p.x,p.y,p.z)))
                orientations.append(reflected(undo_heading @ Quaternion((w,x,y,z))))
            motion.append(sample.world(points,orientations))
        key = f'mm_gasp_{take}'
        common['bake'].export_clip(rig,key,motion,rate=metadata['rate'],destination=folder,
                                   credit='Epic Games, Game Animation Sample, Fab Standard License')
        pieces.append({'key':key,'take':take,'first':first,'last':first+count-1,'rate':metadata['rate']})
    (folder/'gasp-player-clips.json').write_text(json.dumps(pieces,separators=(',',':'))+'\n')
    print(f'Baked {len(pieces)} GASP playback assets for the DCL player')


if __name__ == '__main__':
    main()
