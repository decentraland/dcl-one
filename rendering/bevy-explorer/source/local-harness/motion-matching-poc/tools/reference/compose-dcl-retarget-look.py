"""Combine the standard DCL BaseMale and wearables into a single skinned scene GLB."""

import json
from pathlib import Path
import sys

import bpy

source, output = map(Path, sys.argv[sys.argv.index("--") + 1:])
look = json.loads((source / "wearables.json").read_text(encoding="utf-8"))
bpy.ops.wm.read_factory_settings(use_empty=True)


def import_model(category):
    previous = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(source / look[category]["main"]))
    return [obj for obj in bpy.data.objects if obj not in previous]


base = import_model("body_shape")
armature, = (obj for obj in base if obj.type == "ARMATURE")
for category, body_part in (("hair", None), ("upper_body", "uBody"),
                            ("lower_body", "lBody"), ("feet", "Feet")):
    imported = import_model(category)
    for mesh in (obj for obj in imported if obj.type == "MESH"):
        missing = {group.name for group in mesh.vertex_groups} - set(armature.data.bones.keys())
        if missing:
            raise ValueError(f"Wearable {mesh.name} has unmapped bones: {sorted(missing)}")
        transform = mesh.matrix_world.copy()
        bone = mesh.parent_bone if mesh.parent_type == "BONE" else ""
        mesh.parent = armature
        if bone:
            mesh.parent_type = "BONE"
            mesh.parent_bone = bone
        mesh.matrix_world = transform
        for modifier in mesh.modifiers:
            if modifier.type == "ARMATURE":
                modifier.object = armature
    for obj in imported:
        if obj.type != "MESH":
            bpy.data.objects.remove(obj, do_unlink=True)
    if body_part:
        mesh = bpy.data.objects[f"ShapeB_{body_part}_BaseMesh"]
        bpy.data.objects.remove(mesh, do_unlink=True)

output.parent.mkdir(parents=True, exist_ok=True)
bpy.ops.export_scene.gltf(filepath=str(output), export_format="GLB", export_animations=False)
