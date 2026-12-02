"""Synthesize a DCL Jog reversal from the stock cycle and an IK contact constraint."""

import argparse
import json
import math
from pathlib import Path
import sys

TOOLS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TOOLS))

from prepare_arcade import Clip, RATE, STOCK, UP, write_transition
from mathutils import Quaternion, Vector


def main(args):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('replay', type=Path, help='60 Hz trajectory exported by dcl-pivot-brake-replay.mjs')
    parser.add_argument('out', type=Path)
    config = parser.parse_args(args)
    replay = json.loads(config.replay.read_text(encoding='utf-8-sig'))
    profile, samples, speed = replay['timing'], replay['samples'], replay['speed']
    if replay['fps'] != RATE:
        raise ValueError(f'Expected a {RATE} Hz replay')
    duration = sum(profile[name] for name in ('brake', 'plant', 'push'))
    idle, jog = (Clip(STOCK / f'{name}.glb') for name in ('Idle', 'Jog'))
    config.out.mkdir(parents=True, exist_ok=True)
    ground, _ = idle.fk(0)
    forward = sum((ground[f'Avatar_{leg}ToeBase'] - ground[f'Avatar_{leg}Foot'] for leg in ('Left', 'Right')), Vector())
    forward.y = 0
    forward.normalize()
    clips = []
    for index, (side, phase) in enumerate(((-1, 0), (1, .5))):
        def root(time):
            frame = time * RATE
            start = min(int(frame), len(samples) - 1)
            end = min(start + 1, len(samples) - 1)
            a, b = samples[start], samples[end]
            alpha = min(1, frame - start)
            travel = a['z'] + (b['z'] - a['z']) * alpha
            travel -= speed * max(0, time - samples[-1]['t'])
            yaw = side * (abs(a['yaw']) + (abs(b['yaw']) - abs(a['yaw'])) * alpha)
            return travel, min(math.pi, max(-math.pi, yaw))

        def transform(time):
            travel, yaw = root(time)
            return forward * travel, Quaternion(UP, yaw)

        name = f'DCL_Pivot_Generated_{index}'
        record = write_transition(name, jog, None, phase, 0, side, 180, idle, speed, profile,
                                  recovery=replay['markers']['clipEnd'] - duration, destination=config.out, trajectory=transform)
        file = f'{name}.glb'
        clip = Clip(config.out / file)
        points = []
        for frame in range(round(clip.duration * RATE) + 1):
            time = frame / RATE
            offset, facing = transform(time)
            pose, _ = clip.fk(time)
            travel, yaw = root(time)
            points.append({'time': time, 'rootTravel': travel, 'yaw': yaw,
                           'leftToe': list(offset + facing @ pose['Avatar_LeftToeBase']),
                           'rightToe': list(offset + facing @ pose['Avatar_RightToeBase'])})
        for seconds, phase_time in ((0, record['entryTime']), (clip.duration, record['exitTime'])):
            actual, _ = clip.fk(seconds)
            expected, _ = jog.fk(phase_time)
            error = max((actual[name] - expected[name]).length for name in expected)
            if error > .0005:
                raise ValueError(f'{file}: DCL loop boundary differs by {error:.4f} m')
        (config.out / f'{name}-trajectory.json').write_text(json.dumps(points, indent=2), encoding='utf-8')
        clips.append({'file': file, 'side': side, 'duration': record['duration'],
                      'entryTime': record['entryTime'], 'exitTime': record['exitTime']})
    (config.out / 'manifest.json').write_text(json.dumps({'clips': clips}, indent=2), encoding='utf-8')


if __name__ == '__main__':
    main(sys.argv[sys.argv.index('--') + 1:])
