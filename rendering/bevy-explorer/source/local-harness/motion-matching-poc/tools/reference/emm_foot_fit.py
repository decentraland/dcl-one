"""Fit EMM swing-toe heights offline while preserving the DCL support foot and torso."""
import struct

import numpy as np
from mathutils import Vector
from prepare_arcade import Clip, leg_rotations


def multiply(a, b):
    av, aw = a[..., :3], a[..., 3:]
    bv, bw = b[..., :3], b[..., 3:]
    return np.concatenate((aw*bv + bw*av + np.cross(av, bv), aw*bw - (av*bv).sum(axis=-1, keepdims=True)), axis=-1)


def limit_correction_speed(values):
    result = values.copy()
    # Log vectors store half angles. Apply one limit to the entire leg so the
    # hip, knee and ankle continue to compensate one another.
    limit = np.deg2rad(2)
    for i in range(1, len(values)):
        delta = values[i] - result[i-1]
        length = np.linalg.norm(delta, axis=1).max()
        if length > limit:
            result[i] = result[i-1] + delta * (limit / length)
    return result


def smooth_leg(original, fitted, swing_weight):
    original = original / np.linalg.norm(original, axis=-1, keepdims=True)
    fitted = fitted / np.linalg.norm(fitted, axis=-1, keepdims=True)
    inverse = original.copy()
    inverse[..., :3] *= -1
    delta = multiply(inverse, fitted)
    delta *= np.where(delta[..., 3:] < 0, -1, 1)
    length = np.linalg.norm(delta[..., :3], axis=-1, keepdims=True)
    angle = np.arctan2(length, delta[..., 3:])
    tangent = delta[..., :3] * angle / np.maximum(length, 1e-10)
    tangent *= np.minimum(1, np.deg2rad(12) / np.maximum(1e-10, angle.max(axis=1, keepdims=True)))

    # Smooth the correction only. Use the native pose and its timestamp unchanged.
    kernel = np.array([1, 2, 3, 4, 3, 2, 1]) / 16
    for joint in range(3):
        for axis in range(3):
            signal = tangent[:, joint, axis]
            tangent[:, joint, axis] = np.convolve(np.pad(signal, 3, mode='edge'), kernel, 'valid')
    limited = (limit_correction_speed(tangent) + limit_correction_speed(tangent[::-1])[::-1]) * .5
    limited *= swing_weight[:, None, None]
    angle = np.linalg.norm(limited, axis=-1, keepdims=True)
    correction = np.concatenate((limited*np.sinc(angle/np.pi), np.cos(angle)), axis=-1)
    return multiply(original, correction).astype('<f4')


def fit_clip(path, source_heights):
    clip = Clip(path)
    data = bytearray(path.read_bytes())
    binary_offset = 28 + struct.unpack_from('<I', data, 12)[0]
    times = clip.tracks['Avatar_Hips', 'translation'][0]
    assert len(times) == len(source_heights)
    legs = [[f'Avatar_{side}{joint}' for joint in ('UpLeg', 'Leg', 'Foot')] for side in ('Left', 'Right')]
    toes = ['Avatar_LeftToeBase', 'Avatar_RightToeBase']
    original = np.array([[clip.tracks[name, 'rotation'][1] for name in names] for names in legs], dtype='float64').transpose(0, 2, 1, 3)
    fitted = original.copy()
    heights = np.empty((len(times), 2))
    for frame, time in enumerate(times):
        points, rotations = clip.fk(time)
        for side, names in enumerate(legs):
            height = points[toes[side]].y
            heights[frame, side] = height
            move = max(-.06, min(.06, source_heights[frame][side] - height))
            if abs(move) < .00005:
                continue
            ankle = names[-1]
            adjusted = leg_rotations(points, rotations, names, points[ankle] + Vector((0, move, 0)), rotations[ankle])
            fitted[side, frame] = [adjusted[name] for name in names]

    # The original bake already places the lower toe at the mocap support height.
    # Gradually enable the swing-leg correction over a 6.5 cm height difference.
    lift = np.clip((heights - heights.min(axis=1, keepdims=True)) / .065, 0, 1)
    weights = lift*lift*(3-2*lift)
    tracks = {}
    for side, names in enumerate(legs):
        result = smooth_leg(original[side], fitted[side], weights[:, side])
        for joint, name in enumerate(names):
            tracks[name] = result[:, joint]
    anim = clip.doc['animations'][0]
    for channel in anim['channels']:
        target = channel['target']
        name = clip.nodes[target['node']]['name']
        if target['path'] != 'rotation' or name not in tracks:
            continue
        accessor = clip.doc['accessors'][anim['samplers'][channel['sampler']]['output']]
        view = clip.doc['bufferViews'][accessor['bufferView']]
        assert accessor['type'] == 'VEC4' and accessor['componentType'] == 5126 and 'byteStride' not in view
        offset = binary_offset + view.get('byteOffset', 0) + accessor.get('byteOffset', 0)
        assert accessor['count'] == len(times)
        data[offset:offset + 16*len(times)] = tracks[name].tobytes()
    temporary = path.with_suffix('.fit.tmp')
    temporary.write_bytes(data)
    temporary.replace(path)
