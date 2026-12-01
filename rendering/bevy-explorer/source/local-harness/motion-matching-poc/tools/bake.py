"""Bake ACCAD Male 1 BVH into DCL animation-only GLBs and a 30 Hz feature table.

Run with Blender's bundled Python for mathutils. The DCL template supplies
joint paths, dimensions and an idle calibration pose. Only ACCAD drives motion.
"""

import argparse
from dataclasses import dataclass
import json
import math
from pathlib import Path
import re
import struct
import sys
from zipfile import ZipFile

from mathutils import Quaternion, Vector


PROJECT = Path(__file__).resolve().parents[1]
UP = Vector((0, 1, 0))
RATE = 30
HORIZONS = (6, 12, 20)
DIMENSIONS = 27
MAP = {
    'Hips': 'Hips', 'Spine': 'ToSpine', 'Spine1': 'Spine', 'Spine2': 'Spine1',
    'Neck': 'Neck', 'Head': 'Head',
    **{side + bone: side + bone for side in ('Left', 'Right') for bone in (
        'Shoulder', 'Arm', 'ForeArm', 'Hand', 'UpLeg', 'Leg', 'Foot', 'ToeBase',
    )},
}


@dataclass
class Joint:
    parent: str | None
    offset: Vector | None = None
    channels: tuple = ()
    start: int = 0


@dataclass
class Pose:
    positions: dict
    rotations: dict
    yaw: float = 0


def yaw_rotation(yaw):
    return Quaternion(UP, yaw)


def yaw_delta(a, b):
    return math.atan2(math.sin(a - b), math.cos(a - b))


def read_bvh(archive, name):
    return parse_bvh(archive.read(name).decode('utf-8-sig'), name)


def parse_bvh(source, name, *, source_rate=RATE, first=0, last=None, stride=1):
    hierarchy, motion = source.split('MOTION', 1)
    joints, stack, pending, count = {}, [], None, 0
    for line in hierarchy.splitlines():
        values = line.strip().split()
        if not values:
            continue
        token = values[0]
        if token in ('ROOT', 'JOINT'):
            pending = values[1]
            joints[pending] = Joint(stack[-1] if stack else None)
        elif token == 'End':
            pending = None
        elif token == '{':
            stack.append(pending)
        elif token == '}':
            stack.pop()
        elif token == 'OFFSET' and stack[-1] is not None:
            joints[stack[-1]].offset = Vector(map(float, values[1:]))
        elif token == 'CHANNELS':
            joint = joints[stack[-1]]
            joint.start, joint.channels = count, tuple(values[2:])
            count += len(joint.channels)

    header = re.search(r'Frames:\s*(\d+)\s*Frame Time:\s*([\d.]+)\s*', motion)
    if not header or abs(float(header[2]) - 1 / source_rate) > 0.00001:
        raise ValueError(f'{name}: expected {source_rate} Hz BVH')
    lines = motion[header.end():].strip().splitlines()
    if len(lines) != int(header[1]):
        raise ValueError(f'{name}: frame count mismatch')
    out = []
    axes = {'X': Vector((1, 0, 0)), 'Y': UP, 'Z': Vector((0, 0, 1))}
    for line in lines[first:last:stride]:
        values = list(map(float, line.split()))
        if len(values) != count:
            raise ValueError(f'{name}: {len(values)} channels, expected {count}')
        positions, rotations = {}, {}
        for bone, joint in joints.items():
            rot = Quaternion()
            position = joint.offset.copy() if joint.parent else Vector((0, 0, 0))
            for i, channel in enumerate(joint.channels):
                value = values[joint.start + i]
                if channel.endswith('rotation'):
                    rot @= Quaternion(axes[channel[0]], math.radians(value))
                else:
                    position += axes[channel[0]] * value
            if joint.parent:
                position = positions[joint.parent] + rotations[joint.parent] @ position
                rot = rotations[joint.parent] @ rot
            positions[bone], rotations[bone] = position, rot
        out.append(Pose(positions, rotations))
    return out


def assign_heading(frames, sign):
    angles = []
    for pose in frames:
        side = pose.positions['LeftUpLeg'] - pose.positions['RightUpLeg']
        angle = math.atan2(side.z * sign, -side.x * sign)
        angles.append(angles[-1] + yaw_delta(angle, angles[-1]) if angles else angle)
    for i, pose in enumerate(frames):
        nearby = angles[max(0, i - 2):i + 3]
        pose.yaw = sum(nearby) / len(nearby)


def gltf_quaternion(values):
    if values is None:
        return Quaternion()
    x, y, z, w = values
    return Quaternion((w, x, y, z)).normalized()


def read_template(path):
    raw = path.read_bytes()
    if raw[:4] != b'glTF':
        raise ValueError(f'Not a GLB: {path}')
    end = 20 + struct.unpack_from('<I', raw, 12)[0]
    doc = json.loads(raw[20:end])
    animation = doc['animations'][0]
    by_node = {}
    for channel in animation['channels']:
        target = channel['target']
        if target['path'] not in ('translation', 'rotation'):
            continue
        accessor = doc['accessors'][animation['samplers'][channel['sampler']]['output']]
        view = doc['bufferViews'][accessor['bufferView']]
        offset = end + 8 + view.get('byteOffset', 0) + accessor.get('byteOffset', 0)
        values = struct.unpack_from('<4f' if target['path'] == 'rotation' else '<3f', raw, offset)
        by_node.setdefault(target['node'], {})[target['path']] = values

    nodes = []
    parents = []

    def add(index, parent):
        node = doc['nodes'][index]
        name = node['name']
        if name != 'Armature' and not name.startswith('Avatar_'):
            return None
        animated = by_node.get(index, {})
        current = len(nodes)
        nodes.append({
            'name': name, 'translation': list(animated.get('translation', node.get('translation', (0, 0, 0)))),
            'rotation': list(animated.get('rotation', node.get('rotation', (0, 0, 0, 1)))),
            **({'scale': node['scale']} if 'scale' in node else {}),
        })
        parents.append(parent)
        children = [child for child in (add(child, current) for child in node.get('children', [])) if child is not None]
        if children:
            nodes[current]['children'] = children
        return current

    root = doc['scenes'][doc.get('scene', 0)]['nodes'][0]
    if add(root, None) != 0 or nodes[0]['name'] != 'Armature':
        raise ValueError('Expected DCL Armature root')
    return nodes, parents


def reflected(rotation):
    return Quaternion((rotation.w, rotation.x, -rotation.y, -rotation.z))


def opposite(bone):
    if bone.startswith('Left'):
        return 'Right' + bone[4:]
    if bone.startswith('Right'):
        return 'Left' + bone[5:]
    return bone


class Rig:
    def __init__(self, template, neutral):
        self.nodes, self.parents = read_template(template)
        self.names = {n['name'].removeprefix('Avatar_'): i for i, n in enumerate(self.nodes)}
        if not set(MAP) <= self.names.keys():
            raise ValueError('Template is missing DCL locomotion bones')
        self.scale = self.nodes[0]['scale'][0]
        self.base_local = [gltf_quaternion(n['rotation']) for n in self.nodes]
        self.translation = [Vector(n['translation']) for n in self.nodes]
        self.base_rotations, self.base_positions = self.fk(self.base_local, self.translation)
        foot, toe = self.names['LeftFoot'], self.names['LeftToeBase']
        self.model_yaw = 0 if self.base_positions[toe].z > self.base_positions[foot].z else math.pi
        self.model_facing = yaw_rotation(self.model_yaw)
        self.reference = {name: (yaw_rotation(-neutral.yaw) @ rot).inverted() for name, rot in neutral.rotations.items()}
        self.neutral_height = neutral.positions['Hips'].y

    def fk(self, local, translation):
        rotations, positions = [], []
        for i, parent in enumerate(self.parents):
            if parent is None:
                rotations.append(local[i])
                positions.append(translation[i])
            else:
                rotations.append(rotations[parent] @ local[i])
                positions.append(positions[parent] + rotations[parent] @ (translation[i] * self.scale))
        return rotations, positions

    def retarget(self, pose, mirror):
        turns = yaw_rotation(-pose.yaw)
        rotations, local = [], []
        for i, parent in enumerate(self.parents):
            bone = self.nodes[i]['name'].removeprefix('Avatar_')
            if bone in MAP:
                source = MAP[opposite(bone) if mirror else bone]
                delta = turns @ pose.rotations[source] @ self.reference[source]
                if mirror:
                    delta = reflected(delta)
                rotation = self.model_facing @ delta @ self.model_facing.inverted() @ self.base_rotations[i]
                local.append((rotations[parent].inverted() @ rotation).normalized())
                rotations.append(rotation)
            else:
                local.append(self.base_local[i])
                rotations.append(self.base_local[i] if parent is None else rotations[parent] @ self.base_local[i])
        hips = self.names['Hips']
        translation = self.translation.copy()
        dy = (pose.positions['Hips'].y - self.neutral_height) * 0.01
        translation[hips] = translation[hips] + self.base_rotations[self.parents[hips]].inverted() @ Vector((0, dy, 0)) / self.scale
        _, assigned = self.fk(local, translation)
        feet = [self.model_facing.inverted() @ assigned[self.names[name]] for name in ('LeftFoot', 'RightFoot')]
        return local, translation[hips], feet


def export_clip(rig, name, poses, *, rate=RATE, destination=None, credit='ACCAD/The Ohio State University (CC BY 3.0)'):
    blob, views, accessors, tracks, channels = bytearray(), [], [], [], []

    def accessor(values, kind):
        values = list(values)
        floats = [f for item in values for f in item]
        exact = struct.pack('<' + str(len(floats)) + 'f', *floats)
        view = len(views)
        views.append({'buffer': 0, 'byteOffset': len(blob), 'byteLength': len(exact)})
        blob.extend(exact)
        record = {'bufferView': view, 'componentType': 5126, 'type': kind, 'count': len(values)}
        if kind == 'SCALAR':
            record.update(min=[values[0][0]], max=[values[-1][0]])
        accessors.append(record)
        return len(accessors) - 1

    timeline = accessor(((i / rate,) for i in range(len(poses))), 'SCALAR')

    def track(index, property_name, values, kind):
        channels.append({'sampler': len(tracks), 'target': {'node': index, 'path': property_name}})
        tracks.append({'input': timeline, 'output': accessor(values, kind), 'interpolation': 'LINEAR'})

    track(rig.names['Hips'], 'translation', (tuple(p[1]) for p in poses), 'VEC3')
    for bone in MAP:
        index = rig.names[bone]
        quaternions = [p[0][index].copy() for p in poses]
        for i in range(1, len(quaternions)):
            if quaternions[i].dot(quaternions[i - 1]) < 0:
                quaternions[i].negate()
        track(index, 'rotation', ((q.x, q.y, q.z, q.w) for q in quaternions), 'VEC4')

    doc = {
        'asset': {'version': '2.0', 'generator': 'DCL Motion Matching PoC', 'copyright': credit},
        'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': rig.nodes,
        'animations': [{'name': f'{name}_Avatar', 'channels': channels, 'samplers': tracks}],
        'buffers': [{'byteLength': len(blob)}], 'bufferViews': views, 'accessors': accessors,
    }
    packed = json.dumps(doc, separators=(',', ':')).encode()
    packed += b' ' * (-len(packed) % 4)
    path = (destination or PROJECT / 'assets' / 'animations') / f'{name}.glb'
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(struct.pack('<4s4I', b'glTF', 2, 28 + len(packed) + len(blob), len(packed), 0x4E4F534A)
                     + packed + struct.pack('<2I', len(blob), 0x004E4942) + blob)


def feature_row(source, sampled, offset, i, loop, mirror):
    source_i = offset + i
    frame = source[source_i]
    to_local = yaw_rotation(-frame.yaw)
    a = max(source_i - 1, 0)
    b = min(source_i + 1, len(source) - 1)
    v = to_local @ ((source[b].positions['Hips'] - source[a].positions['Hips']) * (0.01 * RATE / (b - a)))
    direction = -1 if mirror else 1
    local_a, local_b = max(0, i - 1), min(i + 1, len(sampled) - 1)
    pose_feet = sampled[i][2]
    velocities = [(sampled[local_b][2][j] - sampled[local_a][2][j]) * (RATE / (local_b - local_a)) for j in range(2)]
    row = [*pose_feet[0], *pose_feet[1], *velocities[0], *velocities[1], v.x * direction, v.y, v.z]
    for span in HORIZONS:
        end = min(source_i + span, len(source) - 1)
        prediction = to_local @ ((source[end].positions['Hips'] - frame.positions['Hips']) * 0.01)
        if loop and source_i + span >= len(source):
            prediction += v * ((source_i + span - end) / RATE)
        facing = yaw_delta(source[end].yaw, frame.yaw) * direction
        row.extend((prediction.x * direction, prediction.z, math.sin(facing), math.cos(facing)))
    assert len(row) == DIMENSIONS
    return [round(value, 5) for value in row]


def loop_window(poses, gait):
    # Choose an interior, stride-length window whose end returns to the entry pose.
    minimum, maximum = (0.76, 1.23) if gait == 'walk' else (0.48, 0.88)
    best = (math.inf, 0, min(len(poses) - 1, RATE))
    for first in range(5, max(6, len(poses) - round(minimum * RATE) - 3)):
        for length in range(round(minimum * RATE), round(maximum * RATE) + 1):
            last = first + length
            if last >= len(poses) - 4:
                continue
            a, b = poses[first], poses[last]
            energy = sum((a[2][j] - b[2][j]).length_squared for j in range(2))
            energy += sum((1 - abs(a[0][j].dot(b[0][j]))) for j in range(len(a[0]))) * 0.12
            best = min(best, (energy, first, last))
    return best[1:]


@dataclass(frozen=True)
class Take:
    name: str
    kind: str
    gait: str
    source: str
    frames: tuple[int, int] | None = None
    mirror: bool = False


TAKES = (
    Take('idle', 'idle', 'run', 'A1_Stand', (10, 39)),
    Take('start', 'start', 'run', 'C01_StandToRun', (42, 81)),
    Take('run', 'run', 'run', 'C03_Run'),
    Take('run_mirror', 'run', 'run', 'C03_Run', mirror=True),
    Take('pivot', 'pivot', 'run', 'C17_RunTurnAround', (35, 81)),
    Take('pivot_mirror', 'pivot', 'run', 'C17_RunTurnAround', (35, 81), True),
    Take('stop', 'stop', 'run', 'C02_RunToStand', (22, 78)),
    Take('run_turn_left', 'turn', 'run', 'C11_RunTurnLeft90', (11, 63)),
    Take('run_turn_right', 'turn', 'run', 'C14_RunTurnRight90', (11, 62)),
    Take('walk_start', 'start', 'walk', 'B1_StandToWalk', (78, 128)),
    Take('walk', 'run', 'walk', 'B3_Walk'),
    Take('walk_mirror', 'run', 'walk', 'B3_Walk', mirror=True),
    Take('walk_stop', 'stop', 'walk', 'B2_WalkToStand', (127, 179)),
    Take('walk_pivot', 'pivot', 'walk', 'B15_WalkTurnAround', (144, 222)),
    Take('walk_pivot_mirror', 'pivot', 'walk', 'B15_WalkTurnAround', (144, 222), True),
    Take('walk_turn_left', 'turn', 'walk', 'B9_WalkToTurnLeft90', (137, 205)),
    Take('walk_turn_right', 'turn', 'walk', 'B12_WalkTurnRight90', (126, 186)),
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', required=True, type=Path)
    parser.add_argument('--template', required=True, type=Path)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else None)
    with ZipFile(args.archive) as archive:
        captures = {source: read_bvh(archive, f'Male1_{source}.bvh') for source in sorted({take.source for take in TAKES})}
    pivot = captures['C17_RunTurnAround']
    side = pivot[5].positions['LeftUpLeg'] - pivot[5].positions['RightUpLeg']
    displacement = pivot[10].positions['Hips'] - pivot[0].positions['Hips']
    sign = 1 if Vector((side.z, 0, -side.x)).dot(displacement) > 0 else -1
    for frames in captures.values():
        assign_heading(frames, sign)
    idle = captures['A1_Stand']
    rig = Rig(args.template, idle[min(30, len(idle) - 1)])

    clips, features = [], []
    for take in TAKES:
        kind = take.kind
        capture = captures[take.source]
        all_poses = [rig.retarget(frame, take.mirror) for frame in capture]
        first, last = take.frames or loop_window(all_poses, take.gait)
        last = min(last, len(capture) - 1)
        poses = all_poses[first:last + 1]
        loop = kind in ('idle', 'run')
        if loop:
            poses[-1] = poses[0]
        name = f'accad_{take.name}'
        turn = 0
        if kind in ('pivot', 'turn'):
            accumulated = capture[last].yaw - capture[first].yaw
            turn = (1 if accumulated >= 0 else -1) * (-1 if take.mirror else 1)
        entry = 3 if kind == 'pivot' else 0
        last_entry = {'idle': 0, 'start': 7, 'run': len(poses) - 2, 'pivot': 10, 'turn': 12, 'stop': 10}[kind]
        average_speed = (capture[last].positions['Hips'] - capture[first].positions['Hips']).length * 0.01 * RATE / (last - first)
        clips.append(dict(name=name, kind=kind, gait=take.gait, loop=loop, offset=len(features) // DIMENSIONS,
                          frames=len(poses), entry=entry, lastEntry=last_entry, turn=turn,
                          duration=(len(poses) - 1) / RATE, speed=round(average_speed, 4)))
        export_clip(rig, name, poses)
        for i in range(len(poses)):
            features.extend(feature_row(capture, poses, first, i, loop, take.mirror))
        print(f'{name}: source Male1_{take.source}.bvh frames {first}–{last}, {average_speed:.2f} m/s, turn {turn}')
    (PROJECT / 'src' / 'motion-data.ts').write_text(
        '// Generated by tools/bake.py from ACCAD Male 1.\nexport default '
        + json.dumps({'clips': clips, 'features': features}, separators=(',', ':')) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
