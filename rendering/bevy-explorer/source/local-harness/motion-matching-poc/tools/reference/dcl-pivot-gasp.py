"""Bake a matched GASP 180-degree run-turn pair at its native playback rate."""

import json
import math
from pathlib import Path
import runpy
import sys

from mathutils import Quaternion, Vector
import numpy as np


sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bake
from prepare_arcade import Clip


LOCAL = Path(__file__).resolve().parents[2] / '.local'
RATE = 60
FIRST = 52
LAST = 104
Y = Vector((0, 1, 0))
TARGETS = ((-1, 'M_Relaxed_Run_Turn_L_180_Rfoot'), (1, 'M_Relaxed_Run_Turn_R_180_Lfoot'))
TOES = ('Avatar_LeftToeBase', 'Avatar_RightToeBase')


def load_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def component_pose(frame, parents):
    positions, rotations = [], []
    for row, parent in zip(frame, parents):
        x, y, z, a, b, c, d = (float(value) for value in row)
        if parent < 0:
            # The capsule receives source translation and yaw through the sidecar.
            positions.append(Vector())
            rotations.append(Quaternion())
            continue
        positions.append(positions[parent] + rotations[parent] @ (Vector((x, y, z)) * .01))
        rotations.append(rotations[parent] @ Quaternion((d, a, b, c)).normalized())
    return positions, rotations


def normalized_motion(frame, parents):
    source_positions, source_rotations = component_pose(frame, parents)
    mesh_yaw = Quaternion(Y, -math.pi / 2)
    points = [Vector((p.x, p.z, p.y)) for p in source_positions]
    rotations = [bake.reflected(mesh_yaw @ Quaternion((q.w, q.y, q.z, q.x))) for q in source_rotations]
    return points, rotations


def normalized_root(rows, contacts, side):
    positions_cm = rows[:, :2].astype(float)
    headings = np.unwrap(2 * np.arctan2(rows[:, 5], rows[:, 6]))
    first_heading = float(headings[FIRST])
    first_position = positions_cm[FIRST].copy()
    speed = np.gradient(positions_cm * .01, axis=0) * RATE
    result = []
    for i in range(FIRST, LAST + 1):
        left, forward = (positions_cm[i] - first_position) * .01
        # UE root X is left of incoming travel; the animation progresses along UE +Y.
        # Convert to SDK X/Z and remove the source's small angle at the cut.
        x = -left * math.cos(first_heading) - forward * math.sin(first_heading)
        z = -left * math.sin(first_heading) + forward * math.cos(first_heading)
        yaw = float(headings[i]) - first_heading
        result.append(dict(t=round((i - FIRST) / RATE, 8), x=round(float(x), 6), z=round(float(z), 6),
                           yaw=round(yaw, 6), contactL=round(float(contacts['contact_l'][i][1]), 6),
                           contactR=round(float(contacts['contact_r'][i][1]), 6)))
    if not 3.05 < side * result[-1]['yaw'] <= math.pi + .001:
        raise ValueError(f'Native turn does not cover 180 degrees for side {side}')
    speed_in = float(np.linalg.norm(speed[FIRST]))
    speed_out = float(np.linalg.norm(speed[LAST]))
    speed_min = float(np.linalg.norm(speed[FIRST:LAST + 1], axis=1).min())
    return result, dict(entry=speed_in, exit=speed_out, minimum=speed_min)


def best_phase(gait, pose, t):
    actual, _ = pose.fk(t)
    names = ('Avatar_LeftFoot', 'Avatar_RightFoot', 'Avatar_LeftLeg', 'Avatar_RightLeg',
             'Avatar_LeftHand', 'Avatar_RightHand')
    hip = actual['Avatar_Hips']

    def cost(i):
        candidate, _ = gait.fk(i * gait.duration / RATE)
        root = candidate['Avatar_Hips']
        return sum(((candidate[name] - root) - (actual[name] - hip)).length_squared for name in names)

    chosen = min(range(RATE), key=cost)
    return chosen * gait.duration / RATE, math.sqrt(cost(chosen) / len(names))


def torso_lean(axis):
    return math.degrees(math.atan2(math.hypot(axis.x, axis.z), axis.y))


def measure(clip, duration, path, source_points, scale):
    lows, pelvis, lean, source_lean, contact_heights, contact_differences = [], [], [], [], [], []
    for i, t in enumerate(np.linspace(0, duration, LAST - FIRST + 1)):
        joints, _ = clip.fk(float(t))
        midpoint = (joints['Avatar_LeftArm'] + joints['Avatar_RightArm']) / 2
        hip = joints['Avatar_Hips']
        lean.append(torso_lean(midpoint - hip))
        source_hip, source_arm_l, source_arm_r, source_toe_l, source_toe_r = source_points[i]
        source_lean.append(torso_lean((source_arm_l + source_arm_r) / 2 - source_hip))
        floors = [joints[toe].y for toe in TOES]
        lows.append(min(floors))
        pelvis.append(hip.y)
        if max(path[i]['contactL'], path[i]['contactR']) >= .75:
            index = 0 if path[i]['contactL'] >= path[i]['contactR'] else 1
            contact_heights.append(floors[index])
            native_toe = (source_toe_l, source_toe_r)[index].y * scale
            contact_differences.append(abs(floors[index] - native_toe))
    pelvis_drop = float(np.max(pelvis[:5]) - min(pelvis))
    source_heights = [points[0].y for points in source_points]
    source_drop = float((np.max(source_heights[:5]) - min(source_heights)) * scale)
    return dict(pelvisDropM=pelvis_drop, sourcePelvisDropScaledM=source_drop, maxTorsoLeanDeg=max(lean),
                maxSourceTorsoLeanDeg=max(source_lean), maxTorsoLeanDeltaDeg=max(abs(a - b) for a, b in zip(lean, source_lean)),
                lowestToeM=min(lows), maxLowerToeM=max(lows), maxAuthoredContactToeM=max(contact_heights),
                maxAuthoredContactToeDeltaM=max(contact_differences))


def main():
    common = runpy.run_path(str(Path(__file__).with_name('player-clips.py')))
    origin = LOCAL / 'night-gasp'
    data = origin / 'mover-rework/planar-runtime'
    timing_dir = origin / 'mover-rework/planar-timing-v5'
    output = LOCAL / 'dcl-pivot-ab/gasp'
    output.mkdir(parents=True, exist_ok=True)
    bank = load_json(data / 'clips.json')
    if bank['rate'] != RATE or not bank['runtimePoses'] or bank.get('encoding'):
        raise ValueError('Expected stock 60 Hz float runtime poses')
    for line in (origin / 'export/gasp-bind.ts').read_text(encoding='utf-8').splitlines():
        name, value = line.split(' = ', 1)
        if name == 'export const source':
            source_indices = json.loads(value)
        elif name == 'export const rest':
            rest = json.loads(value)
    rig, sample = common['rig_and_sampler'](9, source_indices, rest)
    frames = np.memmap(data / 'clips.bin', dtype='<f4', mode='r').reshape((-1, len(bank['bones']), 7))
    roots = np.memmap(timing_dir / 'root-tracks.bin', dtype='<f4', mode='r').reshape((-1, 7))
    timing = load_json(timing_dir / 'clip-timing.json')
    gait = Clip(LOCAL / 'baseline/stock-clips/Jog.glb')
    landmarks = [bank['bones'].index(name) for name in ('pelvis', 'upperarm_l', 'upperarm_r', 'ball_l', 'ball_r')]
    duration = (LAST - FIRST) / RATE
    records = []
    for side, asset in TARGETS:
        row = next(clip for clip in bank['clips'] if clip['name'] == asset)
        take = timing[row['path']]
        track = take['rootTrack']
        if track['rate'] != RATE or track['count'] != row['count']:
            raise ValueError('GASP root and pose samples do not align')
        native_root, speed = normalized_root(roots[track['first']:track['first'] + track['count']], take['curves'], side)
        full_body, source_points = [], []
        for frame in frames[row['first'] + FIRST:row['first'] + LAST + 1]:
            points, rotations = normalized_motion(frame, bank['parents'])
            source_points.append([points[index] for index in landmarks])
            full_body.append(sample.world(points, rotations))
        key = f'DCL_Pivot_GASP_{0 if side < 0 else 1}'
        bake.export_clip(rig, key, full_body, rate=RATE, destination=output,
                         credit='Epic Games, Game Animation Sample, Fab Standard License; local comparison')
        file = key + '.glb'
        clip = Clip(output / file)
        if abs(clip.duration - duration) > 1e-6 or 'Armature' not in [node['name'] for node in clip.nodes]:
            raise ValueError('Unexpected baked clip duration or skeleton')
        entry, initial_delta = best_phase(gait, clip, 0)
        exit, final_delta = best_phase(gait, clip, duration)
        quality = measure(clip, duration, native_root, source_points, rest['scale'])
        quality.update(stockEntryBoneRmsM=initial_delta, stockExitBoneRmsM=final_delta)
        records.append(dict(file=file, side=side, duration=duration, entryTime=entry, exitTime=exit,
                            donor='GASP (native timing)', trajectory=native_root, rootSpeedMps=speed,
                            source=dict(asset=asset, path=row['path'], sourceFrames=[FIRST, LAST],
                                        license='Fab Standard License, local comparison'), metrics=quality))
        print(file, quality, speed, flush=True)
    manifest = dict(rate=RATE, coordinates='SDK +Z incoming, +X right, relative yaw positive toward +X',
                    replay='x_world = x*cos(h) + z*sin(h); z_world = -x*sin(h) + z*cos(h); yaw_world = h + yaw',
                    clips=records)
    (output / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
