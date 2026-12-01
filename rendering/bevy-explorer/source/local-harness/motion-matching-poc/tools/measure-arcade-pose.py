"""Estimate torso heading and shoulder roll from recorded player clip phases and weights."""

import json
import math
from pathlib import Path
import sys

from mathutils import Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from prepare_arcade import ASSETS, ROOT, Clip


def angle_delta(a, b):
    return (a - b + 180) % 360 - 180


def axes(points):
    left = points['Avatar_LeftShoulder']
    right = points['Avatar_RightShoulder']
    side = left - right
    return math.degrees(math.atan2(-side.z, side.x)), math.degrees(math.atan2(side.y, math.hypot(side.x, side.z)))


def gait_transitions(frames, library):
    gaits = {'Walk', 'Jog', 'Run'}
    previous = None
    transitions = []
    for i, row in enumerate(frames):
        request = (row['extra'].get('anim_state') or {}).get('src')
        if not request:
            continue
        desired = Path(request).stem
        if desired == previous:
            continue
        old, previous = previous, desired
        if old not in gaits or desired not in gaits:
            continue
        for candidate in frames[i:i + 16]:
            clips = {clip['clip']: clip for clip in candidate['extra'].get('anim', [])}
            if old not in clips or desired not in clips or clips[desired]['w'] < .06:
                continue
            states = [library[name].pose_metric(clips[name]['t'] * library[name].duration)[1] for name in (old, desired)]
            feet = ('Avatar_LeftFoot', 'Avatar_RightFoot')
            spread = math.sqrt(sum((states[1][foot] - states[0][foot]).length_squared for foot in feet) / len(feet))
            transitions.append({'from': old, 'to': desired, 't': row['t'], 'firstOverlap': candidate['t'],
                                'incomingPhase': clips[desired]['t'], 'footSpreadCm': round(spread * 100, 1),
                                'cadenceFrom': round(clips[old]['speed'] / library[old].duration, 2),
                                'cadenceTo': round(clips[desired]['speed'] / library[desired].duration, 2)})
            break
    return transitions


def main(trace_path, assets, check_contact=False):
    trace = [json.loads(line) for line in trace_path.read_text(encoding='utf-8').splitlines()]
    frames = [row for row in trace if row['type'] == 'frame']
    library = {path.stem: Clip(path) for path in assets.glob('*.glb')}
    if trace[0]['scenario'] == 'gaits':
        report = gait_transitions(frames, library)
        print(json.dumps({'trace': str(trace_path), 'transitions': report}))
        trace_path.with_suffix('.gaits.json').write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
        return
    axis = 'right' if trace[0]['scenario'].startswith('side-') else 'fwd'
    start = next(row['t'] for row in frames if row['in'][axis] < 0)
    idle = library['Idle'].pose_metric(0)[1]
    neutral, _ = axes(idle)
    feet = {side: [f'Avatar_{side}Foot', f'Avatar_{side}ToeBase'] for side in ('Left', 'Right')}
    landmarks = ('Avatar_LeftShoulder', 'Avatar_RightShoulder', *feet['Left'], *feet['Right'])
    estimates = []
    for row in frames:
        if not start - .18 <= row['t'] <= start + .55:
            continue
        active = row['extra'].get('anim', [])
        if not active or any(a['clip'] not in library for a in active):
            continue
        blended = {name: Vector((0, 0, 0)) for name in landmarks}
        weight = sum(animation['w'] for animation in active)
        if weight <= 0:
            continue
        for animation in active:
            clip = library[animation['clip']]
            _, points = clip.pose_metric(animation['t'] * clip.duration)
            for name in blended:
                blended[name] += points[name] * (animation['w'] / weight)
        offset, roll = axes(blended)
        facing = angle_delta(row['yaw_avatar'] + angle_delta(offset, neutral), 0)
        speed = math.hypot(row['vel'][0], row['vel'][2])
        velocity_yaw = math.degrees(math.atan2(row['vel'][0], row['vel'][2])) if speed > .2 else None
        clearance = {side: round(100 * min(blended[name].y - idle[name].y for name in joints), 2)
                     for side, joints in feet.items()}
        estimates.append({'t': round(row['t'] - start, 4), 'dominant': active[0]['clip'], 'clips': active,
                          'soleClearanceCm': clearance,
                          'entityYaw': row['yaw_avatar'], 'cameraYaw': row['yaw_camera'], 'velocityYaw': velocity_yaw,
                          'torsoYawEstimate': round(facing, 2), 'shoulderRollEstimate': round(roll, 2)})
    if not estimates:
        raise ValueError(f'{trace_path}: no frames with known animation')
    window = [row for row in estimates if 0 <= row['t'] <= .33]
    airborne = [row for row in window if min(row['soleClearanceCm'].values()) > 3]
    turning_airborne = [row for row in airborne if .06 <= row['t'] <= .27]
    print(json.dumps({'trace': trace_path.name, 'windowFrames': len(window), 'bothFeetAbove3Cm': len(airborne),
                      'bothFeetAbove3CmFrom60To270Ms': len(turning_airborne),
                      'peakAbsRoll': max(abs(row['shoulderRollEstimate']) for row in window)}))
    trace_path.with_suffix('.pose.json').write_text(json.dumps(estimates, indent=2) + '\n', encoding='utf-8')
    if check_contact and len(turning_airborne) > 1:
        raise ValueError(f'{trace_path.name}: both soles above the rest contact height in {len(turning_airborne)} samples from 60–270 ms')


if __name__ == '__main__':
    args = sys.argv[sys.argv.index('--') + 1:]
    variant = 'arcade-contact' if '--contact' in args else 'arcade-staging' if '--staged' in args else None
    assets = ROOT / '.local' / variant / 'assets' / 'animations' if variant else ASSETS
    main(Path(args[0]), assets, '--check-contact' in args)
