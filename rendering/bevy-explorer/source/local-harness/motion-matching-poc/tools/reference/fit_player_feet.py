"""Fit relative native toe heights on the DCL rig, into a separate comparison bank."""
import json
import math
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from mathutils import Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bake
from prepare_arcade import Clip, quat

def fit_leg(rig, side, world, rotations, local_q, dy):
    keys = ['Avatar_'+side+s for s in ('UpLeg','Leg','Foot')]
    h,k,a = [world[name] for name in keys]
    goal = a + Vector((0,dy,0)) - h
    direction = goal.normalized()
    l1, l2 = (k-h).length,(a-k).length
    distance = max(abs(l1-l2)+1e-6,min(l1+l2-1e-6,goal.length))
    knee_plane = k-h-direction*(k-h).dot(direction)
    if knee_plane.length < 1e-7:
        return False
    along = (l1*l1-l2*l2+distance*distance)/(2*distance)
    knee = h+direction*along+knee_plane.normalized()*math.sqrt(max(0,l1*l1-along*along))
    ankle = h+direction*distance
    upper = (k-h).rotation_difference(knee-h) @ rotations[keys[0]]
    lower = (a-k).rotation_difference(ankle-knee) @ rotations[keys[1]]
    # Preserve the native foot orientation. Only the two proximal bones change
    # in world space; compensate their rotation on the local foot transform.
    local_q[rig.names[side+'UpLeg']] = rotations['Avatar_Hips'].inverted() @ upper
    local_q[rig.names[side+'Leg']] = upper.inverted() @ lower
    local_q[rig.names[side+'Foot']] = lower.inverted() @ rotations[keys[2]]
    return abs(distance-goal.length)>1e-4


def bake_piece(piece, source_dir, output, heights):
    clip = Clip(source_dir/(piece['key']+'.glb'))
    rig = SimpleNamespace(nodes=clip.nodes,names={n['name'].removeprefix('Avatar_'):i for i,n in enumerate(clip.nodes)})
    times = next(iter(clip.tracks.values()))[0]
    frame_count = piece['last']-piece['first']
    stride = frame_count // (len(times)-1)
    assert stride >= 1 and stride * (len(times)-1) == frame_count
    poses, corrections = [], []
    clipped = 0
    for i,time in enumerate(times):
        world,rotations = clip.fk(time)
        local_q = [quat(clip.sample(n,'rotation',time)) for n in clip.nodes]
        hip = clip.sample(clip.nodes[rig.names['Hips']],'translation',time)
        native = heights[piece['first']+i*stride]
        original = [world['Avatar_'+side+'ToeBase'].y for side in ('Left','Right')]
        for j,side in enumerate(('Left','Right')):
            dy = float(native[j]-min(native))+min(original)-original[j]
            corrections.append(dy)
            if abs(dy)>1e-6:
                clipped += fit_leg(rig,side,world,rotations,local_q,dy)
        poses.append((local_q,hip))
    bake.export_clip(rig,piece['key'],poses,rate=piece['rate']/stride,destination=output,
                     credit=clip.doc['asset'].get('copyright',''))
    return dict(key=piece['key'],frames=len(times),clamped=clipped,
                toeCorrectionRmsCm=float(np.sqrt(np.mean(np.square(corrections)))*100))
