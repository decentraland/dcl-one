"""Bake DCL gait transitions for the local arcade portable with Blender's Python."""

import bisect
import json
import math
from pathlib import Path
import shutil
import struct
import sys

from mathutils import Quaternion, Vector


ROOT = Path(__file__).resolve().parents[1]
STOCK = ROOT / '.local' / 'baseline' / 'stock-clips'
SCENE = ROOT / '.local' / 'arcade-scene'
ASSETS = SCENE / 'assets' / 'animations'
RATE = 60
UP = Vector((0, 1, 0))
FLOW = json.loads((ROOT / 'arcade' / 'flow-profile.json').read_text(encoding='utf-8'))
LEGS = {f'Avatar_{side}{joint}' for side in ('Left', 'Right')
        for joint in ('UpLeg', 'Leg', 'Foot', 'ToeBase')}
MODES = {'translation': ('VEC3', (0, 0, 0)), 'rotation': ('VEC4', (0, 0, 0, 1)), 'scale': ('VEC3', (1, 1, 1))}


def quat(xyzw):
    x, y, z, w = xyzw
    return Quaternion((w, x, y, z)).normalized()


class Clip:
    def __init__(self, path):
        raw = path.read_bytes()
        size = struct.unpack_from('<I', raw, 12)[0]
        self.doc = json.loads(raw[20:20 + size])
        self.nodes = self.doc['nodes']
        self.root = self.doc['scenes'][self.doc.get('scene', 0)]['nodes'][0]
        self.tracks = {}

        def read(index, width):
            accessor = self.doc['accessors'][index]
            view = self.doc['bufferViews'][accessor['bufferView']]
            assert accessor['componentType'] == 5126
            offset = 28 + size + view.get('byteOffset', 0) + accessor.get('byteOffset', 0)
            stride = view.get('byteStride', width * 4)
            return [struct.unpack_from(f'<{width}f', raw, offset + i * stride) for i in range(accessor['count'])]

        anim = self.doc['animations'][0]
        for channel in anim['channels']:
            node = self.nodes[channel['target']['node']]['name']
            path = channel['target']['path']
            if path not in MODES:
                continue
            sampler = anim['samplers'][channel['sampler']]
            times = [time for (time,) in read(sampler['input'], 1)]
            values = read(sampler['output'], len(MODES[path][1]))
            self.tracks[node, path] = times, values, sampler.get('interpolation', 'LINEAR')
        self.duration = round(max(times[-1] for times, _, _ in self.tracks.values()) * RATE) / RATE

    def sample(self, node, path, time):
        default = tuple(node.get(path, MODES[path][1]))
        track = self.tracks.get((node['name'], path))
        if track is None:
            return default
        times, values, interpolation = track
        end = bisect.bisect_right(times, time)
        if end == 0:
            return values[0]
        a = values[end - 1]
        if end == len(times) or interpolation == 'STEP':
            return a
        b = values[end]
        t = (time - times[end - 1]) / (times[end] - times[end - 1])
        if path == 'rotation':
            q = quat(a).slerp(quat(b), t)
            return q.x, q.y, q.z, q.w
        return tuple(x + (y - x) * t for x, y in zip(a, b))

    def fk(self, time, sample=None):
        sample = self.sample if sample is None else sample
        points, rotations = {}, {}

        def fk(i, pos, rot, scale):
            node = self.nodes[i]
            pos = pos + rot @ (scale * Vector(sample(node, 'translation', time)))
            rot = rot @ quat(sample(node, 'rotation', time))
            scale = scale * Vector(sample(node, 'scale', time))
            points[node['name']] = pos
            rotations[node['name']] = rot
            for child in node.get('children', ()):
                fk(child, pos, rot, scale)

        fk(self.root, Vector((0, 0, 0)), Quaternion(), Vector((1, 1, 1)))
        return points, rotations

    def pose_metric(self, time):
        points, _ = self.fk(time)
        shoulders = points['Avatar_LeftShoulder'] - points['Avatar_RightShoulder']
        roll = math.degrees(math.atan2(shoulders.y, math.hypot(shoulders.x, shoulders.z)))
        return roll, points


def wrap(time, duration):
    return time % duration


def smoothstep(t):
    t = min(1, max(0, t))
    return t * t * (3 - 2 * t)


def choose_source(gait, pivot, phase, source_frames):
    nodes = {n['name']: n for n in gait.nodes if n['name'] in LEGS}
    targets = {bone: quat(gait.sample(node, 'rotation', phase * gait.duration)) for bone, node in nodes.items()}

    def distance(frame):
        return sum(1 - abs(target.dot(quat(pivot.sample(nodes[bone], 'rotation', frame / 30))))
                   for bone, target in targets.items())

    return min(source_frames, key=distance) / 30


def quat_values(q):
    return q.x, q.y, q.z, q.w


def flow_transform(t, side, forward, pace, profile):
    brake, plant, push = (profile[name] for name in ('brake', 'plant', 'push'))
    before = min(1, t / brake)
    after = max(0, min(1, (t - brake - plant) / push))
    recovery = max(0, t - brake - plant - push)
    distance = pace * (brake * (before - before**3 + .5 * before**4) - push * (after**3 - .5 * after**4) - recovery)
    yaw = side * math.pi * smoothstep((t - profile['yawStart']) / (profile['yawEnd'] - profile['yawStart']))
    return forward * distance, Quaternion(UP, yaw)


def leg_rotations(points, rotations, bones, target, sole):
    thigh, shin, ankle = bones
    hip, knee, foot = (points[name] for name in bones)
    upper, lower = knee - hip, foot - knee
    axis = (target - hip).normalized()
    distance = min(upper.length + lower.length - .002, max(abs(upper.length - lower.length) + .002, (target - hip).length))
    along = (upper.length_squared - lower.length_squared + distance**2) / (2 * distance)
    bend = (upper - axis * upper.dot(axis)).normalized()
    knee_target = hip + axis * along + bend * math.sqrt(max(0, upper.length_squared - along**2))
    thigh_delta = upper.rotation_difference(knee_target - hip)
    thigh_rot = thigh_delta @ rotations[thigh]
    shin_delta = (thigh_delta @ lower).rotation_difference(hip + axis * distance - knee_target)
    shin_rot = shin_delta @ thigh_delta @ rotations[shin]
    return {thigh: quat_values(rotations['Avatar_Hips'].inverted() @ thigh_rot),
            shin: quat_values(thigh_rot.inverted() @ shin_rot), ankle: quat_values(shin_rot.inverted() @ sole)}


def planted_pose(gait, sample, times, side, idle, pace, profile, trajectory=None):
    start = min(.055, .65 * profile['brake'])
    end = profile['brake'] + profile['plant'] + .42 * profile['push']
    plant_pose = .78 * profile['brake']
    neutral, _ = idle.fk(0)
    forward = sum((neutral[f'Avatar_{leg}ToeBase'] - neutral[f'Avatar_{leg}Foot'] for leg in ('Left', 'Right')), Vector())
    forward.y = 0
    forward.normalize()
    points, rotations = gait.fk(plant_pose, sample)
    leg = min(('Left', 'Right'), key=lambda leg: points[f'Avatar_{leg}ToeBase'].y)
    bones = tuple(f'Avatar_{leg}{name}' for name in ('UpLeg', 'Leg', 'Foot'))
    ankle, toe = bones[2], f'Avatar_{leg}ToeBase'
    free_side = 'Right' if leg == 'Left' else 'Left'
    free_bones = tuple(f'Avatar_{free_side}{name}' for name in ('UpLeg', 'Leg', 'Foot'))
    free_ankle, free_toe = free_bones[2], f'Avatar_{free_side}ToeBase'
    transform = trajectory or (lambda t: flow_transform(t, side, forward, pace, profile))
    origin, facing = transform(plant_pose)
    anchor = origin + facing @ points[ankle]
    anchor.y -= min(points[ankle].y - neutral[ankle].y, points[toe].y - neutral[toe].y)
    foot_rotation = facing @ rotations[ankle]
    hips = next(node for node in gait.nodes if node['name'] == 'Avatar_Hips')
    root = gait.nodes[gait.root]
    keys = {}
    for t in times:
        weight = smoothstep(t / start) * smoothstep((end + .092 - t) / .092)
        if weight <= 0:
            continue
        points, rotations = gait.fk(t, sample)
        origin, facing = transform(t)
        to_local = facing.inverted()
        target = points[ankle].lerp(to_local @ (anchor - origin), weight)
        sole = rotations[ankle].slerp(to_local @ foot_rotation, weight)
        thigh, shin, _ = bones
        length = (points[shin] - points[thigh]).length + (points[ankle] - points[shin]).length - .006
        direction = points[thigh] - target
        reach = math.sqrt(max(0, length**2 - direction.x**2 - direction.z**2))
        drop = min(.14, max(0, direction.y - reach))
        # Ease the pelvis down only when the planted target would otherwise straighten the leg.
        for bone in bones:
            points[bone].y -= drop
        hips_move = Vector(sample(hips, 'translation', t)) - (rotations[root['name']].inverted() @ (UP * drop)) / root['scale'][0]
        keys[t] = {(name, 'rotation'): q for name, q in leg_rotations(points, rotations, bones, target, sole).items()}
        keys[t]['Avatar_Hips', 'translation'] = tuple(hips_move)
        clearance = min(points[free_ankle].y - neutral[free_ankle].y, points[free_toe].y - neutral[free_toe].y) - drop
        if clearance < -.008:
            for bone in free_bones:
                points[bone].y -= drop
            lifted = points[free_ankle] + UP * ((-.008 - clearance) * weight)
            for name, rotation in leg_rotations(points, rotations, free_bones, lifted, rotations[free_ankle]).items():
                keys[t][name, 'rotation'] = rotation
    return keys, ankle, anchor, transform


def write_transition(name, gait, pivot, phase, first, side, angle, idle=None, pace=0, profile=None,
                     *, recovery=0, destination=None, trajectory=None):
    flow = idle is not None
    frames = round((sum(profile[key] for key in ('brake', 'plant', 'push')) + recovery) * RATE) if flow else (21 if angle == 180 else 18)
    duration = frames / RATE
    doc = {'asset': {'version': '2.0', 'generator': 'DCL arcade turn bake' if pivot else 'DCL procedural pivot bake'},
           'scene': 0, 'scenes': [{'nodes': [gait.root]}],
           'nodes': [{k: v for k, v in n.items() if k in ('name', 'children', 'translation', 'rotation', 'scale')}
                     for n in gait.nodes], 'animations': [{'name': f'{name}_Avatar', 'channels': [], 'samplers': []}],
           'bufferViews': [], 'accessors': []}
    blob = bytearray()

    def accessor(values, kind):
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

    times = [frame / RATE for frame in range(frames + 1)]
    timeline = accessor([(t,) for t in times], 'SCALAR')
    constant_timeline = accessor([(0,), (duration,)], 'SCALAR')
    anim = doc['animations'][0]
    hips = next(node for node in gait.nodes if node['name'] == 'Avatar_Hips')
    root_rotation = quat(gait.nodes[gait.root]['rotation'])

    def transition_sample(node, path, t):
        gait_time = wrap(phase * gait.duration + t, gait.duration)
        value = gait.sample(node, path, gait_time)
        if pivot is not None and node['name'] in LEGS and path == 'rotation':
            strength = .72 if flow else (.95 if angle == 180 else .82)
            envelope = strength * smoothstep(t / (duration * .23 if flow else .055)) * smoothstep((duration - t) / (duration * .34 if flow else .11))
            leg = pivot.sample(node, path, first + t * (1.25 if flow else 1.6))
            return quat_values(quat(value).slerp(quat(leg), envelope))
        if node['name'] == 'Avatar_Spine' and path == 'rotation':
            # Vertical-axis twist leaves the shoulder roll in the original DCL pose.
            parent = root_rotation @ quat(gait.sample(hips, 'rotation', gait_time))
            axis = parent.inverted() @ UP
            twist = side * (12 if flow else (21 if angle == 180 else 14))
            twist *= smoothstep(t / (.10 if flow else .055)) * smoothstep(((.30 if flow else .23) - t) / .16)
            return quat_values(Quaternion(axis, math.radians(twist)) @ quat(value))
        return value

    locks, ankle, anchor, transform = planted_pose(gait, transition_sample, times, side, idle, pace, profile, trajectory) if flow else ({}, None, None, None)
    for index, node in enumerate(gait.nodes):
        for path, (kind, _) in MODES.items():
            if (node['name'], path) not in gait.tracks:
                continue
            values = []
            for t in times:
                value = transition_sample(node, path, t)
                if t in locks:
                    value = locks[t].get((node['name'], path), value)
                if path == 'rotation' and values and sum(a * b for a, b in zip(value, values[-1])) < 0:
                    value = tuple(-v for v in value)
                values.append(value)
            constant = all(max(abs(x - y) for x, y in zip(value, values[0])) < 1e-6 for value in values)
            if constant:
                default = node.get(path, MODES[path][1])
                if max(abs(x - y) for x, y in zip(default, values[0])) < 1e-6:
                    continue
                values = [values[0], values[0]]
            anim['channels'].append({'sampler': len(anim['samplers']), 'target': {'node': index, 'path': path}})
            anim['samplers'].append({'input': constant_timeline if constant else timeline,
                                     'output': accessor(values, kind), 'interpolation': 'LINEAR'})
    doc['buffers'] = [{'byteLength': len(blob)}]
    encoded = json.dumps(doc, separators=(',', ':')).encode()
    encoded += b' ' * (-len(encoded) % 4)
    path = (ASSETS if destination is None else destination) / f'{name}.glb'
    path.write_bytes(struct.pack('<4s4I', b'glTF', 2, 28 + len(encoded) + len(blob), len(encoded), 0x4E4F534A)
                     + encoded + struct.pack('<2I', len(blob), 0x004E4942) + blob)
    generated = Clip(path)
    max_roll_diff = 0
    leg_motion = 0
    anchor_error = 0
    for t in times:
        roll, posed = generated.pose_metric(t)
        base_roll, base = gait.pose_metric(wrap(phase * gait.duration + t, gait.duration))
        max_roll_diff = max(max_roll_diff, abs(roll - base_roll))
        for foot in ('Avatar_LeftFoot', 'Avatar_RightFoot'):
            leg_motion = max(leg_motion, (posed[foot] - base[foot]).length)
        if flow and profile['brake'] <= t <= profile['brake'] + profile['plant']:
            origin, facing = transform(t)
            anchor_error = max(anchor_error, (origin + facing @ posed[ankle] - anchor).length)
    if max_roll_diff > 0.05 or leg_motion < 0.025:
        raise ValueError(f'{name}: roll mismatch {max_roll_diff:.3f}°, foot motion {leg_motion:.3f} m')
    print(f'{name}: max shoulder roll delta {max_roll_diff:.3f}°, foot motion {leg_motion:.3f} m')
    if flow:
        if anchor_error > .035:
            raise ValueError(f'{name}: stance-foot anchor error {anchor_error:.3f} m')
        print(f'{name}: stance-foot anchor error {anchor_error:.3f} m on nominal path ({ankle})')
    return {'src': f'assets/animations/{name}.glb', 'duration': duration, 'side': side,
            'entryTime': phase * gait.duration, 'exitTime': wrap(phase * gait.duration + duration, gait.duration)}


def add_pose_rows(path, poses, rows, loop):
    clip = Clip(path)
    count = 32 if loop else 21
    poses[f'assets/animations/{path.name}'] = {'first': len(rows) // 10, 'count': count,
                                                'duration': clip.duration, 'loop': loop}
    points = []
    for i in range(count):
        t = clip.duration * i / (count if loop else count - 1)
        _, landmarks = clip.pose_metric(t)
        pelvis = landmarks['Avatar_Hips']
        points.append([[landmarks[f'Avatar_{side}{bone}'] - pelvis for bone in ('Foot', 'ToeBase')]
                       for side in ('Left', 'Right')])
    for i, feet in enumerate(points):
        before = (i - 1) % count if loop else max(0, i - 1)
        after = (i + 1) % count if loop else min(count - 1, i + 1)
        delta = clip.duration * (2 if loop else after - before) / (count if loop else count - 1)
        for side, (foot, _) in enumerate(feet):
            toe_velocity = (points[after][side][1] - points[before][side][1]) / delta
            rows.extend(round(value, 4) for value in (*foot, toe_velocity.y * .045, toe_velocity.z * .045))


def main():
    ASSETS.mkdir(parents=True, exist_ok=True)
    src = SCENE / 'src'
    src.mkdir(exist_ok=True)
    for file in ('tsconfig.json', 'main.crdt', '.dclignore'):
        shutil.copy2(ROOT / file, SCENE / file)
    package = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))
    port = {'arcade-contact': '8130', 'arcade-staging': '8129'}.get(SCENE.name, '8128')
    package['scripts'] = {'build': package['scripts']['build'], 'preview': package['scripts']['preview'].replace('8127', port)}
    (SCENE / 'package.json').write_text(json.dumps(package), encoding='utf-8')
    metadata = json.loads((ROOT / 'scene.json').read_text(encoding='utf-8'))
    metadata['display'] = {'title': 'Arcade Motion Matching', 'description': 'Decentraland gait with phase-matched reversals'}
    (SCENE / 'scene.json').write_text(json.dumps(metadata), encoding='utf-8')
    for file in ('index.ts', 'controller.ts', 'pose-match.ts', 'dcl-pivot-brake.ts'):
        shutil.copy2(ROOT / 'arcade' / file, src / file)
    lengths, turns, flows, poses, rows = {}, {}, {}, {}, []
    idle = Clip(STOCK / 'Idle.glb')
    sources = {angle: {side: Clip(ROOT / 'assets' / 'animations' / f'{stem}.glb') for side, stem in clips.items()}
               for angle, clips in {180: {-1: 'accad_pivot', 1: 'accad_pivot_mirror'},
                                    90: {-1: 'accad_run_turn_right', 1: 'accad_run_turn_left'}}.items()}
    walking_pivots = {side: Clip(ROOT / 'assets' / 'animations' / f'accad_walk_pivot{suffix}.glb')
                      for side, suffix in ((-1, ''), (1, '_mirror'))}
    for name in ('Idle', 'Walk', 'Jog', 'Run', 'Jog_Stop'):
        path = STOCK / f'{name}.glb'
        shutil.copy2(path, ASSETS / path.name)
        gait = Clip(path)
        lengths[name] = gait.duration
        add_pose_rows(ASSETS / path.name, poses, rows, name != 'Jog_Stop')
        if name in ('Jog', 'Run'):
            turns[name] = {}
            for angle in (180, 90):
                variants = [(-1, 0), (1, .5)] if angle == 180 else [(-1, 0), (-1, .5), (1, 0), (1, .5)]
                stem, window = ('Pivot', range(5, 13)) if angle == 180 else ('Cut', range(12, 23))
                turns[name][angle] = []
                for i, (side, phase) in enumerate(variants):
                    source = sources[angle][side]
                    turn_name = f'{name}_{stem}_{i}'
                    first = choose_source(gait, source, phase, window)
                    turns[name][angle].append(write_transition(turn_name, gait, source, phase, first, side, angle))
                    add_pose_rows(ASSETS / f'{turn_name}.glb', poses, rows, False)
        if name in FLOW:
            flows[name] = []
            for i, (side, phase) in enumerate(((-1, 0), (1, .5))):
                source = walking_pivots[side] if name == 'Walk' else sources[180][side]
                first = choose_source(gait, source, phase, range(9, 23) if name == 'Walk' else range(5, 13))
                flow_name = f'{name}_Flow_{i}'
                flows[name].append(write_transition(flow_name, gait, source, phase, first, side, 180,
                                                    idle, {'Walk': 1.5, 'Jog': 8, 'Run': 10}[name], FLOW[name]))
                add_pose_rows(ASSETS / f'{flow_name}.glb', poses, rows, False)
    data = json.dumps({'lengths': lengths, 'turns': turns, 'flows': flows, 'flowTiming': FLOW, 'poses': poses}, separators=(',', ':'))
    (src / 'turn-data.ts').write_text(f'export default {data} as const\nexport const features = new Float32Array({json.dumps(rows)})\n',
                                      encoding='utf-8')


if __name__ == '__main__':
    if '--contact' in sys.argv:
        SCENE = ROOT / '.local' / 'arcade-contact'
        ASSETS = SCENE / 'assets' / 'animations'
    elif '--staging' in sys.argv:
        SCENE = ROOT / '.local' / 'arcade-staging'
        ASSETS = SCENE / 'assets' / 'animations'
    main()
