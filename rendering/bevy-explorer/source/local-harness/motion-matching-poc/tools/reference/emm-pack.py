"""Pack the original Unity corpus. Root motion and search vectors stay float32."""
import argparse
import json
import struct
from pathlib import Path

import numpy as np


def uint(reader):
    return struct.unpack("<I", reader.read(4))[0]


def string(reader):
    length = reader.read(1)[0]
    if length >= 128:
        raise ValueError("Unexpected long Unity name")
    return reader.read(length).decode("utf-8")


def pack(folder):
    stem = folder / "EnvironmentObstaclesMMData"
    with stem.with_suffix(".mmskeleton").open("rb") as reader:
        count = uint(reader)
        joints = []
        for index in range(count):
            name = string(reader)
            ordinal, parent, x, y, z, _ = struct.unpack("<II3fI", reader.read(24))
            assert ordinal == index and (index == 0 or parent < index)
            joints.append(dict(name=name, parent=parent if index else -1, offset=dict(x=x, y=y, z=z)))
    with stem.with_suffix(".mmpose").open("rb") as reader:
        clips = [struct.unpack("<IIf", reader.read(12)) for _ in range(uint(reader))]
        rows, bones, tags = struct.unpack("<3I", reader.read(12))
        assert bones == count and rows == clips[-1][1]
        assert all(round(1 / dt) == 60 for a, b, dt in clips)
        stride = count * 13 + 2
        raw = np.fromfile(reader, dtype="<f4", count=rows*stride).reshape(rows, stride)
    # Only root/hip translations + hip velocity are used during FK/inertialization.
    # Preserve all local quaternions and angular velocities.
    with (folder / "poses.bin").open("wb") as dest:
        np.column_stack((raw[:, :6], raw[:, count*7+3:count*7+6])).tofile(dest)
        np.rint(np.clip(raw[:, count*3:count*7], -1, 1) * 32767).astype("<i2").tofile(dest)
        angular = raw[:, count*10:count*13].astype("<f2")
        assert np.isfinite(angular).all()
        angular.tofile(dest)
        dest.write(bytes((-dest.tell()) % 4))
        raw[:, count*3:count*3+4].tofile(dest)
    with stem.with_suffix(".mmfeatures").open("rb") as reader:
        vectors, static, dims, groups = struct.unpack("<4I", reader.read(16))
        assert vectors == rows and static == 27 and dims == 36
        stats = np.fromfile(reader, "<f4", static * 2).reshape(static, 2)
        schema = []
        for _ in range(groups):
            schema.append((string(reader), *struct.unpack("<II", reader.read(8))))
        assert schema[-1] == ("FutureEllipse", 3, 3)
        raw = np.fromfile(reader, "<f4", rows*(dims+1)).reshape(rows, dims+1)
        assert not reader.read(1)
    valid = raw[:, 0].view("<u4").astype("u1")
    assert set(np.unique(valid)) == {0, 1}
    with (folder / "features.bin").open("wb") as dest:
        raw[:, 1:].tofile(dest)
        valid.tofile(dest)
    environment = json.loads((folder / "environment.json").read_text())
    meta = dict(rows=rows, joints=joints, clips=clips, mean=stats[:, 0].tolist(),
                deviation=stats[:, 1].tolist(), circles=environment["circles"],
                adaptive=np.fromfile(folder / "adaptive.bin", "<i4").tolist(),
                float32RootRotations=True)
    (folder / "meta.json").write_text(json.dumps(meta, separators=(",", ":")))
    print(f"{len(clips)} clips, {rows} frames, {bones} joints, {len(meta['circles'])} obstacles")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("folder", type=Path)
    pack(parser.parse_args().folder)
