"""Export the Quaternius animation takes onto the SDK player's DCL rig."""
import json
import runpy
import struct
from pathlib import Path

import numpy as np
from mathutils import Quaternion, Vector


def read_gltf(path):
    with path.open("rb") as source:
        header = source.read(20)
        return json.loads(source.read(struct.unpack_from("<I", header, 12)[0]))


def fk(local, parents, model):
    positions, rotations = [], []
    for i, parent in enumerate(parents):
        p = Vector(local[i, :3])
        x, y, z, w = local[i, 3:]
        q = Quaternion((w, x, y, z))
        origin, rotation = model if parent < 0 else (positions[parent], rotations[parent])
        positions.append(origin + rotation @ p)
        rotations.append(rotation @ q)
    return positions, rotations


def main():
    common = runpy.run_path(str(Path(__file__).with_name("player-clips.py")))
    folder = common["local"] / "night-itsashn" / "data"
    meta = json.loads((folder / "itsashn.json").read_text())
    gltf = read_gltf(folder / "ItsAshn.glb")
    joints = meta["joints"]
    names = [bone["name"] for bone in joints]
    parents = [bone["parent"] for bone in joints]
    nodes = {node["name"]: node for node in gltf["nodes"] if "name" in node}
    bind_pose = np.array([nodes[name].get("translation", [0, 0, 0])
                          + nodes[name].get("rotation", [0, 0, 0, 1]) for name in names])
    assert max(abs(v-1) for name in names for v in nodes[name].get("scale", [1, 1, 1])) < .000001
    x, y, z, w = meta["skelRotation"]
    model = Vector(meta["skelPosition"]), Quaternion((w, x, y, z))
    positions, rotations = fk(bind_pose, parents, model)
    # The reference telemetry mirrors X for the SDK. Bake in the DCL bind basis,
    # where the named left thigh and arm are on positive X.
    assert max((Vector((-p.x, p.y, p.z)) - Vector(b["rest"])).length
               for p, b in zip(positions, joints)) < .00001

    mapping = {"Hips": "pelvis", "Spine": "spine_01", "Spine1": "spine_02",
               "Spine2": "spine_03", "Neck": "neck_01", "Head": "Head"}
    for side, suffix in (("Left", "l"), ("Right", "r")):
        for dcl, original in (("Shoulder", "clavicle"), ("Arm", "upperarm"),
                              ("ForeArm", "lowerarm"), ("Hand", "hand"), ("UpLeg", "thigh"),
                              ("Leg", "calf"), ("Foot", "foot"), ("ToeBase", "ball")):
            mapping[side + dcl] = f"{original}_{suffix}"
    indices = [names.index(mapping[name.removeprefix("Avatar_")]) for name in common["names"]]
    target = common["bind"]
    for part in ("UpLeg", "Arm"):
        left, right = (common["names"].index("Avatar_" + side + part) for side in ("Left", "Right"))
        assert positions[indices[left]].x > positions[indices[right]].x
        assert target[left]["position"][0] > target[right]["position"][0]
    dcl_leg = sum(Vector(target[common["names"].index("Avatar_Left"+part)]["offset"]).length
                  for part in ("Leg", "Foot"))
    thigh, calf, foot = (positions[names.index(part + "_l")] for part in ("thigh", "calf", "foot"))
    inverse_bind = [q.inverted() for q in rotations]
    rest = {"scale": dcl_leg / ((calf-thigh).length + (foot-calf).length),
            "rotations": [[q.x, q.y, q.z, q.w] for q in inverse_bind], "correction": [0, 0, 0, 1]}
    (folder / "itsashn-bind.ts").write_text(
        "export const source = " + json.dumps(indices) + "\n"
        "export const rest = " + json.dumps(rest, separators=(",", ":")) + "\n")

    rig, sample = common["rig_and_sampler"](8, indices, rest)
    field = meta["arrays"]["pose"]
    poses = np.memmap(folder / "itsashn.bin", "<f4", mode="r", offset=field["offset"],
                      shape=(field["bytes"] // (28*len(joints)), len(joints), 7))
    rate = meta["poseHz"]
    pieces = []
    for take, clip in enumerate(meta["clips"]):
        start, count = clip["poseFirst"], clip["poseCount"]
        motion = [sample.world(*fk(pose, parents, model)) for pose in poses[start:start+count]]
        key = f"mm_itsashn_{take}"
        common["bake"].export_clip(rig, key, motion, rate=rate, destination=common["output"],
                                    credit="Quaternius Universal Animation Library Standard v3.0, CC0")
        pieces.append(dict(key=key, take=take, first=start, last=start+count-1, rate=rate))
        print(f"{clip['name']}: {count} frames", flush=True)
    (folder / "itsashn-player-clips.json").write_text(json.dumps(pieces, separators=(",", ":")))


if __name__ == "__main__":
    main()
