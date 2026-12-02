"""Convert the two upstream Voxell idle FBXs to the existing Voxell BVH layout."""

import math
from pathlib import Path
import re
import sys

import bpy


def export_take(asset, output, hierarchy, names):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=str(asset), use_anim=True)
    scene = bpy.context.scene
    rig, = (obj for obj in scene.objects if obj.type == "ARMATURE")
    bones = {bone.name.replace(":", "_"): bone for bone in rig.pose.bones}
    rest_inverse = {bone.name: bone.bone.matrix_local.to_quaternion().inverted()
                    for bone in bones.values()}
    action = rig.animation_data.action
    start, end = action.frame_range
    frame_count = round(end - start) + 1
    delta = scene.render.fps_base / scene.render.fps
    rows = []
    for i in range(frame_count):
        frame = start + i
        scene.frame_set(math.floor(frame), subframe=frame % 1)
        # The Voxell BVH and its stock skin use identity axes in the bind pose.
        # Remove each FBX bone's own bind orientation before solving local rotations.
        world = {bone.name: bone.matrix.to_quaternion() @ rest_inverse[bone.name]
                 for bone in bones.values()}
        values = []
        for name in names:
            bone = bones[name]
            rotation = world[bone.name]
            if bone.parent is None:
                values.extend(bone.matrix.translation)
            else:
                rotation = world[bone.parent.name].inverted() @ rotation
            # Blender's ZYX Euler decomposition produces the intrinsic XYZ channel order in Voxell.
            values.extend(math.degrees(angle) for angle in rotation.to_euler("ZYX"))
        rows.append(" ".join(f"{value:.8f}" for value in values))
    text = f"{hierarchy}\nMOTION\nFrames: {frame_count}\nFrame Time: {delta:.9f}\n"
    output.write_text(text + "\n".join(rows) + "\n", encoding="utf-8")


if __name__ == "__main__":
    assets, output = (Path(arg).resolve() for arg in sys.argv[sys.argv.index("--") + 1:])
    template = (assets / "bvh/Walk/Walking Turn Left 180.bvh").read_text(encoding="utf-8")
    hierarchy = template.split("MOTION", 1)[0].rstrip()
    names = re.findall(r"^\s*(?:ROOT|JOINT)\s+(\S+)", hierarchy, flags=re.MULTILINE)
    output.mkdir(parents=True, exist_ok=True)
    for side in ("Left", "Right"):
        export_take(assets / f"fbx/Locomotion/Idle/{side} Turn 180.fbx",
                    output / f"{side} Turn 180.normalized.bvh", hierarchy, names)
