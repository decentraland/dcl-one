import argparse
import json
import math
from pathlib import PurePosixPath
from zipfile import ZipFile


def read_root(archive, member, meters_per_unit):
    channels = None
    with archive.open(member) as source:
        for line in source:
            fields = line.split()
            if channels is None and fields and fields[0] == b'CHANNELS':
                channels = fields[2:]
            if line.startswith(b'Frame Time:'):
                dt = float(fields[-1])
                break
        else:
            raise ValueError(f'No motion frames in {member}')
        x = channels.index(b'Xposition')
        z = channels.index(b'Zposition')
        root = [tuple(float(fields[index]) * meters_per_unit for index in (x, z))
                for line in source if (fields := line.split(maxsplit=len(channels)))]
    return dt, root


def scan(dt, root, min_speed, near_seconds, far_seconds, brake_ratio):
    near = round(near_seconds / dt)
    far = round(far_seconds / dt)
    tangent = round(0.09 / dt)

    def velocity(first, last):
        return tuple((root[last][axis] - root[first][axis]) / ((last - first) * dt) for axis in (0, 1))

    matches = []
    edge = max(far, near + tangent)
    for i in range(edge, len(root) - edge, max(1, round(0.04 / dt))):
        before = velocity(i - far, i - near)
        after = velocity(i + near, i + far)
        speed_in, speed_out = math.hypot(*before), math.hypot(*after)
        floor = min(speed_in, speed_out)
        if floor < min_speed:
            continue
        cosine = sum(a * b for a, b in zip(before, after)) / (speed_in * speed_out)
        angle = math.degrees(math.acos(max(-1, min(1, cosine))))
        if angle < 155:
            continue
        lowest = min(math.hypot(*velocity(j - tangent, j + tangent)) for j in range(i - near, i + near + 1))
        if lowest <= brake_ratio * floor:
            matches.append((i * dt, angle, speed_in, speed_out, lowest))

    distinct = []
    for match in sorted(matches, key=lambda item: min(item[2], item[3]), reverse=True):
        if all(abs(match[0] - previous[0]) >= 0.85 for previous in distinct):
            distinct.append(match)
    return distinct


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('archive')
    parser.add_argument('pattern', help='Glob over member paths inside the ZIP')
    parser.add_argument('--meters-per-unit', type=float, default=1)
    parser.add_argument('--min-speed', type=float, default=2.5)
    parser.add_argument('--near', type=float, default=0.18, help='Seconds from turn center to the nearest speed sample')
    parser.add_argument('--far', type=float, default=0.45, help='Seconds from turn center to the farthest speed sample')
    parser.add_argument('--brake-ratio', type=float, default=0.65, help='Maximum center speed relative to the slower side')
    args = parser.parse_args()
    if not 0 < args.near < args.far:
        parser.error('Require 0 < near < far')
    with ZipFile(args.archive) as archive:
        members = [name for name in archive.namelist() if PurePosixPath(name).match(args.pattern)]
        if not members:
            parser.error('No archive members matched')
        for member in members:
            dt, root = read_root(archive, member, args.meters_per_unit)
            matches = scan(dt, root, args.min_speed, args.near, args.far, args.brake_ratio)
            labels = ('timeS', 'angleDeg', 'speedInMps', 'speedOutMps', 'slowestMps')
            print(json.dumps({'source': member, 'durationS': round(len(root) * dt, 2), 'count': len(matches),
                              'best': [dict(zip(labels, (round(value, 3) for value in match)))
                                       for match in matches[:4]]}))


if __name__ == '__main__':
    main()
