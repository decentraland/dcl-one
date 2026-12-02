"""Bake two moving 180-degree donor takes onto the stock DCL Jog cycle."""

import argparse
import csv
import json
import math
from pathlib import Path
import struct
import sys

from mathutils import Quaternion, Vector
import numpy as np


sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bake
import prepare_arcade as arcade


LAB = Path(__file__).resolve().parents[2]
LOCAL = LAB / '.local'
FOOT_NAMES = ('Avatar_LeftFoot', 'Avatar_RightFoot')
RECOVERY_STANCE = 4 / 60
STYLE_BONES = {
    'Chest': 'ToSpine', 'Chest2': 'Spine', 'Chest3': 'Spine1',
    **{side + src: side + target for side in ('Left', 'Right')
       for src, target in (('Collar', 'Shoulder'), ('Shoulder', 'Arm'),
                           ('Elbow', 'ForeArm'), ('Wrist', 'Hand'),
                           ('Hip', 'UpLeg'), ('Knee', 'Leg'),
                           ('Ankle', 'Foot'), ('Toe', 'ToeBase'))},
}


def continuous_headings(positions, hip_sides):
    spans = np.empty_like(positions)
    spans[1:-1] = positions[2:] - positions[:-2]
    spans[0], spans[-1] = spans[1], spans[-2]
    faces = np.column_stack((hip_sides[:, 1], -hip_sides[:, 0]))
    # Select the 180-degree ambiguity from the measured direction of locomotion.
    if np.sum(faces * spans) < 0:
        faces *= -1
    return np.unwrap(np.arctan2(faces[:, 0], faces[:, 1]))


def local_root_clip(points, headings, first, last, rate):
    xz = points[first:last + 1] - points[first]
    c, s = math.cos(headings[first]), math.sin(headings[first])
    local = np.column_stack((xz[:, 0] * c - xz[:, 1] * s, xz[:, 0] * s + xz[:, 1] * c))
    return [dict(t=round(i / rate, 6), x=round(float(x), 6), z=round(float(z), 6),
                 yaw=round(float(headings[first + i] - headings[first]), 6))
            for i, (x, z) in enumerate(local)]


def discover_windows(points, headings, rate, discarded):
    """Find reversals with motion before and after the pivot, excluding marked ranges."""
    result = []
    incoming = round(.20 * rate)
    for first in range(incoming, len(points) - round(1.85 * rate), 2):
        for span in range(round(.48 * rate), round(1.65 * rate) + 1, 2):
            last = first + span
            if any(first / rate <= end and last / rate >= start for start, end in discarded):
                continue
            a = (points[first] - points[first - incoming]) * rate / incoming
            b = (points[last + incoming] - points[last]) * rate / incoming
            speed_in = float(np.linalg.norm(a))
            speed_out = float(np.linalg.norm(b))
            if min(speed_in, speed_out) < 1.15:
                continue
            direction = math.degrees(math.acos(float(np.clip(np.dot(a, b) / (speed_in * speed_out), -1, 1))))
            yaw = math.degrees(headings[last] - headings[first])
            if direction < 156 or not 151 <= abs(yaw) <= 211:
                continue
            cost = (abs(180 - direction) + abs(180 - abs(yaw)) + 15 * span / rate
                    - 5 * min(speed_in, speed_out))
            result.append((cost, first, last, direction, yaw, speed_in, speed_out))
    windows = []
    for hit in sorted(result):
        if all(abs(hit[1] - selected[1]) > rate for selected in windows):
            windows.append(hit)
    return windows


def load_o3de(local):
    native = local / 'o3de-native'
    port = local / 'o3de-port-data'
    # RunPivotTurn1 contains cuts but no qualifying moving 180-degree reversal.
    source = local / 'o3de-upstream/Gems/MotionMatching/Assets/Animations/Run1.fbx'
    motions = json.loads((port / 'manifest.json').read_text(encoding='utf-8'))['motions']
    take = next(i for i, record in enumerate(motions) if record['fbx'] == 'Animations/' + source.name)
    with (native / 'clips.csv').open() as stream:
        clip = next(row for row in csv.DictReader(stream) if int(row['motion']) == take)
    with (native / 'rig.csv').open() as stream:
        bones = list(csv.DictReader(stream))
    names = [row['name'] for row in bones]
    base, count = int(clip['first']), int(clip['count'])
    poses = np.memmap(native / 'local-poses.f32', dtype='<f4', mode='r',
                      offset=base * len(bones) * 40, shape=(count, len(bones), 10))
    # Native EMotionFX X/Y ground plane. Match the existing retarget basis.
    root = poses[:, names.index('root'), :3]
    positions = root[:, [0, 1]].astype(float)
    positions[:, 0] *= -1
    root_q = poses[:, names.index('root'), 3:7]
    yaw = 2 * np.arctan2(root_q[:, 2], root_q[:, 3])
    headings = np.unwrap(yaw)
    candidates = discover_windows(positions, headings, 30, motions[take]['discardInclusiveSeconds'])
    if not candidates:
        raise ValueError(f'No moving O3DE reversal, root xz spans {np.ptp(positions, axis=0)}, yaw span {np.ptp(headings)}')
    first, last = candidates[0][1:3]
    chunks = json.loads((port / 'player-clips.json').read_text(encoding='utf-8'))
    info = next(row for row in chunks if row['take'] == take and row['first'] <= base + first
                and row['last'] >= base + last)
    path = local / 'carousel-tape-scene/assets/player' / (info['key'] + '.glb')
    print(f'O3DE {source.name}: strongest native windows {candidates[:5]}', flush=True)
    return arcade.Clip(path), (base - info['first']) / 30, local_root_clip(positions, headings, first, last, 30), {
        'name': 'O3DE', 'asset': source.name, 'upstream': 'https://github.com/o3de/o3de/tree/development/Gems/MotionMatching/Assets/Animations',
        'license': 'Apache-2.0 OR MIT (MotionMatching Gem)', 'rate': 30, 'sourceFrames': [first, last],
        'travelTurnDeg': round(candidates[0][3], 3), 'entrySpeed': round(candidates[0][5], 3),
        'exitSpeed': round(candidates[0][6], 3),
    }


def load_style(local, output, idle_path):
    path = local / '100style-prior-art-audit/Rushed_FR.bvh'
    first, last = 1341, 1401
    full = bake.parse_bvh(path.read_text(encoding='utf-8-sig'), path.name,
                          source_rate=60, first=first - 12, last=last + 13)
    for pose in full:
        pose.positions = {STYLE_BONES.get(key, key): value for key, value in pose.positions.items()}
        pose.rotations = {STYLE_BONES.get(key, key): value for key, value in pose.rotations.items()}
    points = np.array([tuple(pose.positions['Hips']) for pose in full])[:, [0, 2]] * .01
    side = np.array([tuple(pose.positions['LeftUpLeg'] - pose.positions['RightUpLeg']) for pose in full])[:, [0, 2]]
    headings = continuous_headings(points, side)
    for i, pose in enumerate(full):
        pose.yaw = float(np.mean(headings[max(0, i - 2):i + 3]))
    # BVH local channels define the zero-angle rest calibration; its stored
    # first sample already contains a performance, not a bind pose.
    neutral = bake.Pose({'Hips': Vector((0, float(np.median([p.positions['Hips'].y for p in full])), 0))},
                        {name: Quaternion() for name in full[0].rotations})
    rig = bake.Rig(idle_path, neutral)
    native_name = 'source_100STYLE_Rushed_FR'
    native = output / (native_name + '.glb')
    poses = [rig.retarget(pose, False) for pose in full]
    bake.export_clip(rig, native_name, poses, destination=output, rate=60,
                     credit='100STYLE: Ian Mason, Sebastian Starke and Taku Komura, CC BY 4.0; retargeted to DCL')
    return arcade.Clip(native), -(first - 12) / 60, local_root_clip(points, headings, 12, 72, 60), {
        'name': '100STYLE', 'asset': path.name, 'upstream': 'https://zenodo.org/records/8127870',
        'license': 'CC BY 4.0', 'credit': 'Ian Mason, Sebastian Starke and Taku Komura',
        'rate': 60, 'sourceFrames': [first, last], 'travelTurnDeg': 179.15, 'entrySpeed': 2.79, 'exitSpeed': 1.61,
    }


def stock_values(node, path, _time):
    return tuple(node.get(path, arcade.MODES[path][1]))


def ground_point(t, side, forward, trajectory):
    frame = t * trajectory['fps']
    first = math.floor(frame + 1e-8)
    a = trajectory['samples'][first]
    b = trajectory['samples'][min(first + 1, len(trajectory['samples']) - 1)]
    fraction = max(0, frame - first)
    right = Vector((forward.z, 0, -forward.x))
    origin = forward * (a['z'] + (b['z'] - a['z']) * fraction)
    origin += right * side * (a['x'] + (b['x'] - a['x']) * fraction)
    yaw = side * (a['yaw'] + (b['yaw'] - a['yaw']) * fraction)
    return origin, yaw


def plant_support(gait, idle, sample, times, side, trajectory):
    profile = trajectory['timing']
    recovery_contact = profile['yawEnd']
    recovery_liftoff = recovery_contact + RECOVERY_STANCE
    recovery_blend_start = recovery_contact - (13 / 60 - .145)
    neutral, neutral_rotations = idle.fk(0)
    forward = sum((neutral[f'Avatar_{leg}ToeBase'] - neutral[f'Avatar_{leg}Foot'] for leg in ('Left', 'Right')), Vector())
    forward.y = 0
    forward.normalize()
    planted_at = profile['brake']
    initial, _ = gait.fk(planted_at, sample)
    support = min(('Left', 'Right'), key=lambda leg: initial[f'Avatar_{leg}ToeBase'].y)
    primary = tuple(f'Avatar_{support}{part}' for part in ('UpLeg', 'Leg', 'Foot'))
    other = 'Right' if support == 'Left' else 'Left'
    secondary = tuple(f'Avatar_{other}{part}' for part in ('UpLeg', 'Leg', 'Foot'))
    ankle, toe = primary[-1], f'Avatar_{support}ToeBase'
    free, free_toe = secondary[-1], f'Avatar_{other}ToeBase'

    def foot_anchor(t, foot, toe):
        points, rotations = gait.fk(t, sample)
        origin, yaw = ground_point(t, side, forward, trajectory)
        orientation = Quaternion(arcade.UP, yaw)
        anchor = origin + orientation @ points[foot]
        anchor.y -= min(points[foot].y - neutral[foot].y, points[toe].y - neutral[toe].y)
        return anchor, orientation @ rotations[foot]

    anchor, plant_rotation = foot_anchor(planted_at, ankle, toe)
    # Plant the first outbound step near the middle of the reachable interval.
    # Locking the source's airborne ankle directly would leave it behind the 8 m/s capsule.
    center, recovery_yaw = ground_point((recovery_contact + recovery_liftoff) * .5, side, forward, trajectory)
    recovery_orientation = Quaternion(arcade.UP, recovery_yaw)
    neutral_offset = neutral[free] - neutral['Avatar_Hips']
    neutral_offset -= forward * neutral_offset.dot(forward)
    neutral_offset.y = neutral[free].y
    recovery_anchor = center + recovery_orientation @ neutral_offset
    recovery_rotation = recovery_orientation @ neutral_rotations[free]
    end = profile['brake'] + profile['plant'] + .28 * profile['push']
    hips = next(node for node in gait.nodes if node['name'] == 'Avatar_Hips')
    root = gait.nodes[gait.root]
    keys = {}
    for t in times:
        primary_weight = arcade.smoothstep(t / (.75 * profile['brake'])) * arcade.smoothstep((end + .085 - t) / .085)
        recovery_weight = (arcade.smoothstep((t - recovery_blend_start) / (recovery_contact - recovery_blend_start))
                           * arcade.smoothstep((recovery_liftoff + .105 - t) / .105))
        if max(primary_weight, recovery_weight) <= 0:
            continue
        points, rotations = gait.fk(t, sample)
        origin, yaw = ground_point(t, side, forward, trajectory)
        to_local = Quaternion(arcade.UP, -yaw)
        targets = []
        drop = 0.
        for bones, ground, rotation, weight in ((primary, anchor, plant_rotation, primary_weight),
                                                (secondary, recovery_anchor, recovery_rotation, recovery_weight)):
            if weight <= 0:
                continue
            thigh, shin, foot = bones
            target = points[foot].lerp(to_local @ (ground - origin), weight)
            orientation = rotations[foot].slerp(to_local @ rotation, weight)
            length = (points[shin] - points[thigh]).length + (points[foot] - points[shin]).length - .003
            delta = points[thigh] - target
            reach = math.sqrt(max(0, length * length - delta.x * delta.x - delta.z * delta.z))
            drop = min(.13, max(drop, delta.y - reach))
            targets.append((bones, target, orientation))
        for name in (*primary, *secondary):
            points[name].y -= drop
        shift = rotations[root['name']].inverted() @ (arcade.UP * drop) / root['scale'][0]
        corrections = {}
        for bones, target, orientation in targets:
            corrections.update(arcade.leg_rotations(points, rotations, bones, target, orientation))
        for bones, foot, toe, weight in ((primary, ankle, toe, primary_weight), (secondary, free, free_toe, recovery_weight)):
            if weight > 0:
                continue
            clearance = min(points[foot].y - neutral[foot].y, points[toe].y - neutral[toe].y - drop)
            if clearance < -.008:
                lifted = points[foot] + arcade.UP * ((-.008 - clearance) * max(primary_weight, recovery_weight))
                corrections.update(arcade.leg_rotations(points, rotations, bones, lifted, rotations[foot]))
        keys[t] = {(name, 'rotation'): q for name, q in corrections.items()}
        keys[t]['Avatar_Hips', 'translation'] = tuple(Vector(sample(hips, 'translation', t)) - shift)
    return keys, (ankle, anchor), (free, recovery_anchor), forward


def pack_glb(path, gait, times, sample, copyright):
    blob = bytearray()
    anim = {'name': path.stem + '_Avatar', 'channels': [], 'samplers': []}
    doc = {'asset': {'version': '2.0', 'generator': 'DCL donor 180-degree pivot adaptation', 'copyright': copyright},
           'scene': 0, 'scenes': [{'nodes': [gait.root]}],
           'nodes': [{k: v for k, v in n.items() if k in ('name', 'children', 'translation', 'rotation', 'scale')}
                     for n in gait.nodes], 'animations': [anim], 'bufferViews': [], 'accessors': []}

    def add(values, kind):
        width = len(values[0])
        view = len(doc['bufferViews'])
        doc['bufferViews'].append({'buffer': 0, 'byteOffset': len(blob), 'byteLength': len(values) * width * 4})
        for value in values:
            blob.extend(struct.pack(f'<{width}f', *value))
        record = {'bufferView': view, 'componentType': 5126, 'count': len(values), 'type': kind}
        if kind == 'SCALAR':
            record.update(min=list(values[0]), max=list(values[-1]))
        doc['accessors'].append(record)
        return len(doc['accessors']) - 1

    timeline = add([(t,) for t in times], 'SCALAR')
    constant_timeline = add([(0,), (times[-1],)], 'SCALAR')
    for index, node in enumerate(gait.nodes):
        for key, (kind, _) in arcade.MODES.items():
            if (node['name'], key) not in gait.tracks:
                continue
            values = [sample(node, key, t) for t in times]
            if key == 'rotation':
                for i in range(1, len(values)):
                    if sum(x * y for x, y in zip(values[i], values[i - 1])) < 0:
                        values[i] = tuple(-value for value in values[i])
            steady = all(max(abs(x - y) for x, y in zip(value, values[0])) < 1e-6 for value in values)
            if steady and max(abs(x - y) for x, y in zip(values[0], stock_values(node, key, 0))) < 1e-6:
                continue
            anim['channels'].append({'sampler': len(anim['samplers']), 'target': {'node': index, 'path': key}})
            anim['samplers'].append({'input': constant_timeline if steady else timeline,
                                     'output': add([values[0], values[0]] if steady else values, kind),
                                     'interpolation': 'LINEAR'})
    doc['buffers'] = [{'byteLength': len(blob)}]
    encoded = json.dumps(doc, separators=(',', ':')).encode()
    encoded += b' ' * (-len(encoded) % 4)
    path.write_bytes(struct.pack('<4s4I', b'glTF', 2, 28 + len(encoded) + len(blob), len(encoded), 0x4E4F534A)
                     + encoded + struct.pack('<2I', len(blob), 0x004E4942) + blob)


def create_clip(path, gait, idle, donor, phase, side, controller):
    donor_clip, offset, source_root, source = donor
    native_side = 1 if source_root[-1]['yaw'] > 0 else -1
    mirror = side != native_side
    root = [dict(p, x=-p['x'], yaw=-p['yaw']) for p in source_root] if mirror else source_root
    start = source['sourceFrames'][0] / source['rate'] + offset
    stop = source['sourceFrames'][1] / source['rate'] + offset
    # Keep one physical pivot from the whole take, then fade to the phase-correct Jog stride.
    pivot_time = source_root[min(range(1, len(source_root) - 1), key=lambda i:
        math.hypot(source_root[i + 1]['x'] - source_root[i - 1]['x'],
                   source_root[i + 1]['z'] - source_root[i - 1]['z']))]['t'] + start
    profile = controller['timing']
    pivot_target = profile['brake'] + profile['plant'] * .5
    active = sum(profile[key] for key in ('brake', 'plant', 'push'))
    duration = controller['markers']['clipEnd']
    entry = phase * gait.duration
    times = [frame / 60 for frame in range(round(60 * duration) + 1)]
    _, donor_bind = donor_clip.fk(0, stock_values)
    _, gait_bind = gait.fk(0, stock_values)
    sampled = {}
    for t in times:
        if t <= pivot_target:
            source_time = start + (pivot_time - start) * t / pivot_target
        else:
            source_time = pivot_time + (stop - pivot_time) * min(1, (t - pivot_target) / (active - pivot_target))
        _, donor_rotations = donor_clip.fk(source_time)
        _, gait_rotations = gait.fk(arcade.wrap(entry + t, gait.duration))
        poses = {}
        for leg in ('Left', 'Right'):
            other = 'Right' if leg == 'Left' else 'Left'
            parent = gait_rotations['Avatar_Hips']
            for joint in ('UpLeg', 'Leg', 'Foot', 'ToeBase'):
                name = 'Avatar_' + leg + joint
                source_name = 'Avatar_' + (other if mirror else leg) + joint
                delta = donor_rotations[source_name] @ donor_bind[source_name].inverted()
                if mirror:
                    delta = bake.reflected(delta)
                bind_to_hip = gait_bind['Avatar_Hips'].inverted() @ gait_bind[name]
                desired = gait_rotations['Avatar_Hips'] @ gait_bind['Avatar_Hips'].inverted() @ delta @ gait_bind['Avatar_Hips'] @ bind_to_hip
                q = (parent.inverted() @ desired).normalized()
                parent = desired
                poses[name] = q
        sampled[t] = poses

    def transition_sample(node, key, t):
        value = gait.sample(node, key, arcade.wrap(entry + t, gait.duration))
        name = node['name']
        if key == 'rotation' and name in arcade.LEGS:
            gain = .88 * arcade.smoothstep(t / .055) * arcade.smoothstep((duration - t) / .145)
            return arcade.quat_values(arcade.quat(value).slerp(sampled[t][name], gain))
        return value

    locked, (support, anchor), (recovery_foot, recovery_anchor), forward = plant_support(gait, idle, transition_sample, times, side, controller)

    def sample(node, key, t):
        return locked.get(t, {}).get((node['name'], key), transition_sample(node, key, t))

    copyright = f"{source.get('credit', source['name'])}, {source['license']}; retargeted and adapted to DCL Jog"
    pack_glb(path, gait, times, sample, copyright)
    generated = arcade.Clip(path)
    metrics = dict(stanceErrorM=0., recoveryErrorM=0., maxShoulderRollDeltaDeg=0., maxFootOffsetM=0.,
                   maxBelowIdleToeM=0., maxPivotToeClearanceM=0.)
    neutral_points, _ = idle.fk(0)
    trajectory = []
    for t in times:
        roll, points = generated.pose_metric(t)
        stock_roll, stock_points = gait.pose_metric(arcade.wrap(entry + t, gait.duration))
        origin, yaw = ground_point(t, side, forward, controller)
        heading = Quaternion(arcade.UP, yaw)
        is_plant = profile['brake'] <= t <= profile['brake'] + profile['plant'] + 1e-8
        is_recovery = profile['yawEnd'] <= t <= profile['yawEnd'] + RECOVERY_STANCE + 1e-8
        if is_plant:
            metrics['stanceErrorM'] = max(metrics['stanceErrorM'], (origin + heading @ points[support] - anchor).length)
        if is_recovery:
            metrics['recoveryErrorM'] = max(metrics['recoveryErrorM'], (origin + heading @ points[recovery_foot] - recovery_anchor).length)
        metrics['maxShoulderRollDeltaDeg'] = max(metrics['maxShoulderRollDeltaDeg'], abs(roll - stock_roll))
        metrics['maxFootOffsetM'] = max(metrics['maxFootOffsetM'], *((points[n] - stock_points[n]).length for n in FOOT_NAMES))
        toes = [f'Avatar_{name}ToeBase' for name in ('Left', 'Right')]
        metrics['maxBelowIdleToeM'] = max(metrics['maxBelowIdleToeM'], *(neutral_points[n].y - points[n].y for n in toes))
        if profile['brake'] <= t <= .32:
            metrics['maxPivotToeClearanceM'] = max(metrics['maxPivotToeClearanceM'], min(points[n].y - neutral_points[n].y for n in toes))
        right = Vector((forward.z, 0, -forward.x))
        grounded = support if is_plant else recovery_foot if is_recovery else None
        trajectory.append(dict(t=round(t, 6), x=round(float(origin.dot(right)), 6), z=round(float(origin.dot(forward)), 6),
                               yaw=round(yaw, 6),
                               support=grounded.removeprefix('Avatar_').removesuffix('Foot').lower() if grounded else None))
    exit_time = arcade.wrap(entry + duration, gait.duration)
    for label, t, stock_t in (('entry', 0, entry), ('exit', duration, exit_time)):
        actual, _ = generated.fk(t)
        expected, _ = gait.fk(stock_t)
        difference = max((actual[k] - expected[k]).length for k in actual)
        if difference >= 1e-4:
            raise ValueError(f'{path.name} {label} differs from Jog by {difference:.5f} m')
    if max(metrics['stanceErrorM'], metrics['recoveryErrorM']) >= .065 or metrics['maxShoulderRollDeltaDeg'] >= .05 or metrics['maxFootOffsetM'] < .025:
        raise ValueError(f'{path.name} failed pose checks: {metrics}')
    print(path.name, metrics, flush=True)
    return dict(file=path.name, donor=source['name'], side=side, duration=duration, entryTime=entry, exitTime=exit_time,
                source=source, sourceMirrored=mirror, sourceTrajectory=root, trajectory=trajectory,
                support=support, recoveryFoot=recovery_foot, metrics={k: round(v, 6) for k, v in metrics.items()})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--local', type=Path, default=LOCAL)
    parser.add_argument('--out', type=Path, default=LOCAL / 'dcl-pivot-ab/donor')
    parser.add_argument('--trajectory', type=Path)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else [])
    args.out.mkdir(parents=True, exist_ok=True)
    idle_path = args.local / 'baseline/stock-clips/Idle.glb'
    gait = arcade.Clip(args.local / 'baseline/stock-clips/Jog.glb')
    idle = arcade.Clip(idle_path)
    controller_path = args.trajectory or args.local / 'dcl-pivot-ab/brake/jog-w-to-s-60hz.json'
    controller = json.loads(controller_path.read_text(encoding='utf-8-sig'))
    clips = []
    for donor in (load_o3de(args.local), load_style(args.local, args.out, idle_path)):
        name = donor[3]['name']
        for i, (side, phase) in enumerate(((-1, 0.), (1, .5))):
            path = args.out / f'DCL_Pivot_{name}_{i}.glb'
            clips.append(create_clip(path, gait, idle, donor, phase, side, controller))
    (args.out / 'manifest.json').write_text(json.dumps(dict(profile=controller['timing'], pace=controller['speed'],
        clips=clips), indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
