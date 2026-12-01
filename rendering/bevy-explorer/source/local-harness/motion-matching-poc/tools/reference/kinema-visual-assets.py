"""Build the five procedural Kinema takes and its locally imported reference skin."""
import bisect
import json
import math
from pathlib import Path
import runpy
import struct
from tempfile import TemporaryDirectory

import bpy
from mathutils import Matrix, Quaternion, Vector


def encoded(value):
    return json.dumps(value, separators=(",", ":"))


def quat(values):
    return Quaternion((values["w"], values["x"], values["y"], values["z"]))


def values(q):
    return [q.x, q.y, q.z, q.w]


def mirror(q):
    return Quaternion((q.w, q.x, -q.y, -q.z))


def flip_x(p):
    return Vector((-p.x, p.y, p.z))


def sample_curve(keys, times, time):
    high = bisect.bisect_right(times, time)
    if high == 0:
        return keys[0]["value"]
    if high == len(keys):
        return keys[-1]["value"]
    a, b = keys[high - 1], keys[high]
    span = times[high] - times[high - 1]
    t = (time - times[high - 1]) / span
    return (1 + 2*t)*(1-t)**2*a["value"] + t*(1-t)**2*a["outTangent"]*span \
        + t*t*(3-2*t)*b["value"] + t*t*(t-1)*b["inTangent"]*span


def sample_world(joints, channels=None, time=0):
    positions, rotations, scales = [], [], []
    for i, joint in enumerate(joints):
        position = dict(joint["position"])
        rotation = dict(joint["rotation"])
        parent = joint["parent"]
        if channels is not None:
            if parent < 0:
                position.update(x=0, z=0)
            for kind, axis, keys, times in channels[i]:
                target = position if kind == "m_LocalPosition" else rotation
                target[axis] = sample_curve(keys, times, time)
        p = Vector(tuple(position[k] for k in "xyz"))
        r = quat(rotation).normalized()
        scale = Vector(tuple(joint["scale"][k] for k in "xyz"))
        if parent >= 0:
            p = positions[parent] + rotations[parent] @ (scales[parent] * p)
            r = rotations[parent] @ r
            scale = scales[parent] * scale
        positions.append(p)
        rotations.append(r)
        scales.append(scale)
    return [flip_x(p) for p in positions], [mirror(r) for r in rotations]


def native_skin(local, folder, joints, source_positions, source_rotations):
    fbx, = (local / "day-kinema" / "Assets").rglob("Ch36_nonPBR.fbx")
    with TemporaryDirectory(dir=folder) as temp:
        raw = Path(temp) / "skin.glb"
        bpy.ops.object.select_all(action="SELECT")
        bpy.ops.object.delete()
        bpy.ops.import_scene.fbx(filepath=str(fbx), use_anim=False)
        for material in bpy.data.materials:
            if not material.use_nodes:
                continue
            tree = material.node_tree
            for node in tree.nodes:
                if node.type != "BSDF_PRINCIPLED":
                    continue
                for socket in node.inputs:
                    if socket.name != "Base Color":
                        for link in tuple(socket.links):
                            tree.links.remove(link)
                for link in node.inputs["Base Color"].links:
                    image = getattr(link.from_node, "image", None)
                    if image is not None and max(image.size) > 1024:
                        scale = 1024 / max(image.size)
                        image.scale(*(max(1, round(n * scale)) for n in image.size))
                        image.pack()
        bpy.ops.export_scene.gltf(filepath=str(raw), export_format="GLB", export_animations=False,
                                  export_image_format="JPEG", export_jpeg_quality=90)
        data = raw.read_bytes()
    end = 20 + struct.unpack_from("<I", data, 12)[0]
    doc = json.loads(data[20:end])
    nodes = doc["nodes"]
    roots = doc["scenes"][doc.get("scene", 0)]["nodes"]
    world = {}

    def visit(i, parent):
        node = nodes[i]
        x, y, z, w = node.get("rotation", [0, 0, 0, 1])
        transform = Matrix.LocRotScale(Vector(node.get("translation", [0, 0, 0])),
                                       Quaternion((w, x, y, z)), Vector(node.get("scale", [1, 1, 1])))
        world[i] = parent @ transform
        for child in node.get("children", []):
            visit(child, world[i])

    for root in roots:
        visit(root, Matrix.Identity(4))
    by_name = {joint["name"]: i for i, joint in enumerate(joints)}
    links = []
    driven = set(doc["skins"][0]["joints"])
    for node in nodes:
        if "children" in node:
            node["children"] = [i for i in node["children"] if i not in driven]
    for i in sorted(driven):
        node = nodes[i]
        index = by_name[node["name"]]
        p, q, scale = world[i].decompose()
        node.update(translation=list(p), rotation=values(q), scale=list(scale))
        roots.append(i)
        inverse = source_rotations[index].inverted()
        links.append(dict(name=node["name"], index=index, scale=list(scale),
                          offset=list(inverse @ (p - source_positions[index])), align=values(inverse @ q)))
    assert len(links) == len(joints)
    assert max(Vector(b["offset"]).length for b in links) < 0.1, "Kinema FBX and Unity binds differ"
    payload = encoded(doc).encode()
    payload += b" " * (-len(payload) % 4)
    header = struct.pack("<4sIIII", b"glTF", 2, 20 + len(payload) + len(data) - end, len(payload), 0x4e4f534a)
    (folder / "Kinema.glb").write_bytes(header + payload + data[end:])
    return links


def main():
    common = runpy.run_path(str(Path(__file__).with_name("player-clips.py")))
    folder = common["local"] / "ground-parity" / "kinema-build"
    visual = json.loads((folder / "visual-pose-source.json").read_text())
    matcher = json.loads((folder / "matcher-source.json").read_text())
    joints = visual["joints"]
    names = [joint["name"].split(":")[-1] for joint in joints]
    indices = [names.index(name.removeprefix("Avatar_")) for name in common["names"]]
    positions, rotations = sample_world(joints)
    thigh, knee, foot = (positions[names.index("Left"+bone)] for bone in ("UpLeg", "Leg", "Foot"))
    dcl_leg = sum(Vector(common["bind"][common["names"].index("Avatar_Left"+bone)]["offset"]).length
                  for bone in ("Leg", "Foot"))
    rest = dict(scale=dcl_leg/((knee-thigh).length + (foot-knee).length), correction=[0, 0, 0, 1],
                rotations=[values(q.inverted()) for q in rotations])
    rig, sample = common["rig_and_sampler"](10, indices, rest)
    pieces = []
    rate = 60
    for take, (clip, take_meta) in enumerate(zip(visual["clips"], matcher["clips"])):
        channels = [[] for _ in joints]
        for curve in clip["curves"]:
            i, track = curve["property"].split(":")
            kind, axis = track.split(".")
            keys = curve["keys"]
            assert all(key["weightedMode"] == 0 for key in keys)
            for key in keys:
                key.pop("inWeight", None)
                key.pop("outWeight", None)
            channels[int(i)].append((kind, axis, keys, [key["time"] for key in keys]))
        last = math.ceil(take_meta["length"] * rate - .00005)
        poses = [sample.world(*sample_world(joints, channels, i/rate)) for i in range(last + 1)]
        key = f"mm_kinema_{take}"
        common["bake"].export_clip(rig, key, poses, rate=rate, destination=folder,
                                    credit="Procedural locomotion by Nekuzaky, MIT")
        pieces.append(dict(key=key, take=take, first=0, last=last, rate=rate))
    original = native_skin(common["local"], folder, joints, positions, rotations)
    (folder / "kinema-player-clips.json").write_text(encoded(pieces))
    (folder / "kinema-visual-bank.json").write_text(encoded(visual))
    (folder / "kinema-bind.ts").write_text("export const source = "+encoded(indices)+"\n"
                                          "export const rest = "+encoded(rest)+"\n"
                                          "export const original = "+encoded(original)+"\n")


if __name__ == "__main__":
    main()
