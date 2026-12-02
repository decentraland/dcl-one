"""Author a Jog reversal with keyframed foot paths and torso accents in Blender.

Run Blender with Avatar_File.blend followed by --python <this file>. The DCL
Jog and Idle GLBs in the lab baseline supply the runtime skeleton and loop poses.
"""

import json
import math
from pathlib import Path
import struct
import sys

import bpy
from mathutils import Matrix, Quaternion, Vector


LAB = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(LAB / "tools"))
from prepare_arcade import Clip, leg_rotations, quat, quat_values, smoothstep

RATE = 60
AUTHORED_BRAKE_END = 5
AUTHORED_PUSH_START = 6
OUT = LAB / ".local" / "dcl-pivot-ab" / "authored-refined"
STOCK = LAB / ".local" / "baseline" / "stock-clips"
TRAJECTORY = OUT.parent / "brake" / "jog-w-to-s-60hz.json"
UP = Vector((0, 1, 0))
TO_BLENDER = Quaternion((1, 0, 0), math.pi / 2)


def root_motion(sample, direction):
    return Vector((direction * sample["x"], 0, sample["z"])), Quaternion(UP, direction * sample["yaw"])


def create_control(collection, name, keys):
    control = bpy.data.objects.new(name, None)
    collection.objects.link(control)
    control.empty_display_type = "SPHERE"
    control.empty_display_size = 0.035
    for frame, position in keys:
        control.location = TO_BLENDER @ Vector(position)
        control.keyframe_insert("location", frame=frame + 1)
    return control


def clip_pose(gait, idle, collection, direction, trajectory, markers):
    frames = round(markers['clipEnd'] * RATE)
    brake_end = round(markers['brakeEnd'] * RATE)
    push_start = round(markers['pushStart'] * RATE)
    extra_plant = (push_start - brake_end) - (AUTHORED_PUSH_START - AUTHORED_BRAKE_END)
    authored_frames = frames - extra_plant
    scene = bpy.context.scene
    incoming, pivot = ("Right", "Left") if direction > 0 else ("Left", "Right")
    entry = gait.duration * (0.125 if incoming == "Right" else 0.625)
    exit_phase = gait.duration * (0.625 if incoming == "Right" else 0.125)
    start, _ = gait.fk(entry)
    finish, _ = gait.fk(exit_phase)
    floor, floor_rotations = idle.fk(0)
    base_toe = floor[f"Avatar_{pivot}ToeBase"].y
    lead = direction

    def ankle_name(side):
        return "Avatar_" + side + "Foot"

    def toe_name(side):
        return "Avatar_" + side + "ToeBase"

    end_root, end_heading = root_motion(trajectory[frames], direction)
    incoming_toe = start[toe_name(incoming)].copy()
    pivot_toe = Vector((lead * .053, base_toe, .13))
    reverse_toe = Vector((lead * .23, base_toe, -.045))
    next_toe = Vector((-lead * .12, base_toe, -.64))
    controls = {
        incoming: create_control(collection, f"{incoming} toe · brake and exit", (
            (0, incoming_toe), (4, incoming_toe),
            (6, (lead * .033, .115, .265)), (7, (lead * .109, .150, .228)),
            (8, (lead * .176, .120, .159)), (9, (lead * .216, .071, .039)),
            (10, reverse_toe), (15, reverse_toe),
            (17, (lead * .178, .18, -.231)), (20, (lead * .125, .30, -.553)),
            (23, (lead * .105, .31, -.790)), (25, (lead * .107, .33, -1.02)),
            (27, end_root + end_heading @ finish[toe_name(incoming)]),
        )),
        pivot: create_control(collection, f"{pivot} toe · pivot", (
            (0, start[toe_name(pivot)]), (2, (lead * .112, .23, -.245)),
            (4, (lead * .123, .087, .069)), (5, pivot_toe),
            (9, pivot_toe), (10, (lead * .009, .064, .105)),
            (12, (-lead * .083, .135, -.129)), (14, (-lead * .132, .096, -.391)),
            (16, next_toe), (19, next_toe),
            (21, (-lead * .128, .15, -.86)), (23, (-lead * .142, .25, -1.28)),
            (25, (-lead * .126, .12, -1.71)), (27, end_root + end_heading @ finish[toe_name(pivot)]),
        )),
    }
    shift = create_control(collection, "Pelvis · weight, drop, anticipation", (
        (0, (0, 0, 0)), (3, (lead * .010, -.017, 0)),
        (6, (lead * .021, -.028, .015)), (9, (lead * -.012, -.032, .010)),
        (12, (lead * -.021, -.027, .011)), (16, (lead * .016, -.020, .013)),
        (21, (lead * .007, -.008, .015)), (27, (0, 0, 0)),
    ))
    accent = create_control(collection, "Torso · pitch, anticipation, roll", (
        (0, (0, 0, 0)), (3, (.05, lead * .08, .015 * lead)),
        (6, (.07, lead * .12, .020 * lead)), (10, (.04, lead * .08, .019 * lead)),
        (14, (-.02, -lead * .045, -.018 * lead)), (19, (0, 0, 0)), (27, (0, 0, 0)),
    ))

    poses, timeline, prior = [], [], {}
    for sample_frame in range(frames + 1):
        # Stretch the authored support phase while leaving the entry and exit keys intact.
        frame = sample_frame
        if sample_frame >= push_start:
            frame -= extra_plant
        elif sample_frame > brake_end:
            frame = AUTHORED_BRAKE_END + (sample_frame - brake_end) / (push_start - brake_end)
        scene.frame_set(math.floor(frame) + 1, subframe=frame % 1)
        t = sample_frame / RATE
        travel, heading = root_motion(trajectory[sample_frame], direction)
        heading_inv = heading.inverted()
        blend = smoothstep(frame / authored_frames)
        pelvis_weight = smoothstep(frame / 4) * smoothstep((authored_frames - frame) / 5)
        # Both endpoints retain the actual source gaits. Dampen vertical jogging
        # bounce during contact, then restore it toward the exit phase.
        motion_t = (entry + t) % gait.duration
        exit_t = (exit_phase - (frames - sample_frame) / RATE) % gait.duration
        pose = {}
        for node in gait.nodes:
            name = node["name"]
            for path in ("rotation", "translation", "scale"):
                old = gait.sample(node, path, motion_t)
                new = gait.sample(node, path, exit_t)
                pose[name, path] = (quat_values(quat(old).slerp(quat(new), blend))
                                    if path == "rotation"
                                    else tuple(Vector(old).lerp(Vector(new), blend)))

        def sample(node, path, _):
            return pose[node["name"], path]

        root_name = gait.nodes[gait.root]["name"]
        _, rotations = gait.fk(t, sample)
        pelvis_delta = TO_BLENDER.inverted() @ shift.location
        pelvis = Vector(pose["Avatar_Hips", "translation"])
        root_scale = gait.nodes[gait.root]["scale"][0]
        # Limit the pelvis height to the reach available for the authored step.
        neutral_height = floor["Avatar_Hips"].y
        current_height = gait.fk(t, sample)[0]["Avatar_Hips"].y
        pelvis_delta.y -= (current_height - neutral_height) * pelvis_weight
        pelvis += (rotations[root_name].inverted() @ pelvis_delta) / root_scale
        pose["Avatar_Hips", "translation"] = tuple(pelvis)

        angles = TO_BLENDER.inverted() @ accent.location
        _, rotations = gait.fk(t, sample)
        for axis, value in zip(((1, 0, 0), (0, 1, 0), (0, 0, 1)), angles):
            local = rotations["Avatar_Hips"].inverted() @ Vector(axis)
            spine = pose["Avatar_Spine", "rotation"]
            pose["Avatar_Spine", "rotation"] = quat_values(Quaternion(local, value) @ quat(spine))

        # At planted frames the toe is fixed in world coordinates. Rotate the
        # ankle around that point during the pivot and solve the two-bone chain.
        contact = {"Left": False, "Right": False}
        targets = {}
        drop = 0
        points, rotations = gait.fk(t, sample)
        for side in (incoming, pivot):
            ankle, toe = ankle_name(side), toe_name(side)
            bones = tuple("Avatar_" + side + name for name in ("UpLeg", "Leg", "Foot"))
            y_up = TO_BLENDER.inverted() @ controls[side].location
            desired_toe = heading_inv @ (y_up - travel)
            if side == incoming:
                contact[side] = frame <= 4 or 10 <= frame <= 15
                relative_yaw = direction * math.pi * smoothstep((frame - 4) / 7)
                foot_pitch = -.09 if frame <= 4 else .04
            else:
                contact[side] = 5 <= frame <= 9 or 16 <= frame <= 19
                relative_yaw = direction * math.pi * smoothstep((frame - 4) / 8)
                foot_pitch = .055 if frame < 10 or frame >= 16 else -.15
            authored_weight = smoothstep(frame / 4) * smoothstep((authored_frames - frame) / 5)
            if contact[side] and frame != 0:
                authored_weight = 1
            desired_toe = points[toe].lerp(desired_toe, authored_weight)
            floor_rot = floor_rotations[ankle]
            offset_local = rotations[ankle].inverted() @ (points[toe] - points[ankle])
            flat = heading_inv @ Quaternion(UP, relative_yaw) @ Quaternion((1, 0, 0), foot_pitch) @ floor_rot
            sole = rotations[ankle].slerp(flat, authored_weight)
            if authored_weight:
                target = desired_toe - sole @ offset_local
                targets[side] = (bones, target, sole)
                if contact[side]:
                    thigh, shin, foot = (points[name] for name in bones)
                    max_length = (shin - thigh).length + (foot - shin).length - .009
                    delta = thigh - target
                    allowed_y = math.sqrt(max(0, max_length**2 - delta.x**2 - delta.z**2))
                    drop = min(.045, max(drop, delta.y - allowed_y))
        if drop:
            correction = rotations[root_name].inverted() @ (UP * drop) / root_scale
            pose["Avatar_Hips", "translation"] = tuple(Vector(pose["Avatar_Hips", "translation"]) - correction)
            points, rotations = gait.fk(t, sample)
        for bones, target, sole in targets.values():
            for name, value in leg_rotations(points, rotations, bones, target, sole).items():
                pose[name, "rotation"] = value
        points, _ = gait.fk(t, sample)
        record = {"time": t, "x": travel.x, "z": travel.z, "yaw": direction * trajectory[sample_frame]["yaw"],
                  "contacts": {leg.lower(): contact[leg] for leg in contact},
                  "toes": {leg.lower(): list(travel + heading @ points[toe_name(leg)]) for leg in contact}}
        timeline.append(record)
        for key, value in pose.items():
            if key[1] == "rotation" and key in prior:
                if sum(a * b for a, b in zip(value, prior[key])) < 0:
                    pose[key] = tuple(-x for x in value)
        poses.append(pose)
        prior = pose

    return entry, exit_phase, poses, timeline


def export_gltf(gait, file, poses):
    blob = bytearray()
    animation = {"name": file.stem + "_Avatar", "samplers": [], "channels": []}
    doc = {"asset": {"version": "2.0", "generator": "DCL authored Jog pivot / Blender"},
           "scene": 0, "scenes": [{"nodes": [gait.root]}], "animations": [animation],
           "nodes": [{key: value for key, value in node.items()
                      if key in ("name", "translation", "rotation", "scale", "children")} for node in gait.nodes],
           "bufferViews": [], "accessors": []}

    def accessor(rows, kind):
        width = len(rows[0])
        record = {"bufferView": len(doc["bufferViews"]), "componentType": 5126, "type": kind, "count": len(rows)}
        if kind == "SCALAR":
            record.update(min=list(rows[0]), max=list(rows[-1]))
        doc["bufferViews"].append({"buffer": 0, "byteOffset": len(blob), "byteLength": len(rows) * width * 4})
        doc["accessors"].append(record)
        for row in rows:
            blob.extend(struct.pack(f"<{width}f", *row))
        return len(doc["accessors"]) - 1

    time_track = accessor([(frame / RATE,) for frame in range(len(poses))], "SCALAR")
    for i, node in enumerate(gait.nodes):
        name = node["name"]
        for path, kind in (("rotation", "VEC4"), ("translation", "VEC3"), ("scale", "VEC3")):
            if (name, path) not in gait.tracks:
                continue
            values = [pose[name, path] for pose in poses]
            if all(max(abs(a - b) for a, b in zip(row, values[0])) < 1e-6 for row in values):
                default = gait.sample(node, path, 0) if path not in node else node[path]
                if max(abs(a - b) for a, b in zip(default, values[0])) < 1e-6:
                    continue
            animation["channels"].append({"sampler": len(animation["samplers"]), "target": {"node": i, "path": path}})
            animation["samplers"].append({"input": time_track, "output": accessor(values, kind), "interpolation": "LINEAR"})
    doc["buffers"] = [{"byteLength": len(blob)}]
    packed = json.dumps(doc, separators=(",", ":")).encode()
    packed += b" " * (-len(packed) % 4)
    file.write_bytes(struct.pack("<4s4I", b"glTF", 2, 28 + len(packed) + len(blob), len(packed), 0x4E4F534A)
                     + packed + struct.pack("<2I", len(blob), 0x004E4942) + blob)


def preview_rig(collection, direction, gait, idle, poses, trajectory):
    scene = bpy.context.scene
    source = bpy.data.objects["Armature"]
    scene.frame_set(0)
    bpy.context.view_layer.update()
    _, base_rotations = idle.fk(0)
    bones = [bone.name for bone in source.pose.bones if bone.name in base_rotations]
    basis = {
        name: ((TO_BLENDER @ base_rotations[name]).inverted()
               @ (source.matrix_world @ source.pose.bones[name].matrix).to_quaternion())
        for name in bones
    }
    arm = source.copy()
    arm.data = source.data.copy()
    collection.objects.link(arm)
    arm.name = "DCL Avatar · authored " + ("right" if direction > 0 else "left")
    arm.animation_data_clear()
    for bone in arm.pose.bones:
        for constraint in list(bone.constraints):
            bone.constraints.remove(constraint)
        bone.rotation_mode = "QUATERNION"
    for mesh in list(bpy.data.objects):
        if mesh.type != "MESH" or not mesh.name.startswith("ShapeA_") or "BaseMesh" not in mesh.name:
            continue
        copy = mesh.copy()
        collection.objects.link(copy)
        copy.parent = None
        copy.matrix_world = mesh.matrix_world.copy()
        copy.hide_set(False)
        copy.hide_render = False
        for modifier in copy.modifiers:
            if modifier.type == "ARMATURE":
                modifier.object = arm
    rest_scale = Vector((.01, .01, .01))
    arm_inv = arm.matrix_world.inverted()
    for frame, pose in enumerate(poses):
        travel, heading = root_motion(trajectory[frame], direction)

        def sample(node, path, _):
            return pose[node["name"], path]

        points, rotations = gait.fk(frame / RATE, sample)
        solved = {}
        for name in bones:
            bone = arm.pose.bones[name]
            world_position = TO_BLENDER @ (travel + heading @ points[name])
            world_rotation = TO_BLENDER @ heading @ rotations[name] @ basis[name]
            solved[name] = arm_inv @ Matrix.LocRotScale(world_position, world_rotation, rest_scale)
            parent = ({"parent_matrix": solved[bone.parent.name],
                       "parent_matrix_local": bone.parent.bone.matrix_local} if bone.parent else {})
            bone.matrix_basis = bone.bone.convert_local_to_pose(
                solved[name], bone.bone.matrix_local, **parent, invert=True)
            bone.keyframe_insert("location", frame=frame + 1)
            bone.keyframe_insert("rotation_quaternion", frame=frame + 1)
            bone.keyframe_insert("scale", frame=frame + 1)
    return arm


def render_preview(collection, trajectory):
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 8
    scene.cycles.use_denoising = True
    scene.render.use_compositing = False
    scene.render.use_sequencer = False
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.exposure = 0.0
    scene.world = bpy.data.worlds.new("Pivot review ambient")
    scene.world.use_nodes = True
    background = scene.world.node_tree.nodes.get("Background")
    background.inputs["Color"].default_value = (.31, .37, .49, 1)
    background.inputs["Strength"].default_value = .35
    scene.render.resolution_x = 360
    scene.render.resolution_y = 500
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    camera_data = bpy.data.cameras.new("Pivot review camera")
    camera = bpy.data.objects.new("Pivot review camera", camera_data)
    collection.objects.link(camera)
    camera_data.type = "ORTHO"
    camera_data.ortho_scale = 2.45
    scene.camera = camera
    for label, position, power, size in (
        ("Key", (2.5, -4.5, 6), 1150, 3.5),
        ("Fill", (-3, -0.5, 2.5), 450, 3.5),
        ("Rim", (2, 4, 5), 750, 3),
    ):
        light = bpy.data.lights.new(label, "AREA")
        light.energy, light.size = power, size
        lamp = bpy.data.objects.new(label, light)
        collection.objects.link(lamp)
        lamp.location = position
        lamp.rotation_euler = (Vector((0, 0, .8)) - lamp.location).to_track_quat("-Z", "Y").to_euler()
    bpy.ops.mesh.primitive_plane_add(size=200, location=(0, 0, 0))
    floor = bpy.context.object
    floor.name = "Pivot review floor"
    floor_material = bpy.data.materials.new("Quarter meter grid")
    floor_material.use_nodes = True
    shader = floor_material.node_tree.nodes.get("Principled BSDF")
    checker = floor_material.node_tree.nodes.new("ShaderNodeTexChecker")
    checker.inputs["Scale"].default_value = 4
    checker.inputs["Color1"].default_value = (.08, .10, .13, 1)
    checker.inputs["Color2"].default_value = (.14, .16, .20, 1)
    geometry = floor_material.node_tree.nodes.new("ShaderNodeNewGeometry")
    floor_material.node_tree.links.new(geometry.outputs["Position"], checker.inputs["Vector"])
    floor_material.node_tree.links.new(checker.outputs["Color"], shader.inputs["Base Color"])
    floor.data.materials.append(floor_material)
    review_material = bpy.data.materials.new("Animation review blue")
    review_material.use_nodes = True
    shader = review_material.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (.10, .35, .59, 1)
    shader.inputs["Roughness"].default_value = .58
    for mesh in collection.objects:
        if mesh.type == "MESH":
            mesh.data = mesh.data.copy()
            mesh.data.materials.clear()
            mesh.data.materials.append(review_material)
    for index in (0, 4, 7, 11, 15, 21, 25, scene.frame_end - 1):
        origin, _ = root_motion(trajectory[index], 1)
        origin = TO_BLENDER @ origin
        scene.frame_set(index + 1)
        camera.location = origin + Vector((3.0, -2.35, 1.65))
        camera.rotation_euler = (origin + Vector((0, 0, .88)) - camera.location).to_track_quat("-Z", "Y").to_euler()
        scene.render.filepath = str(OUT / f"right-frame-{index:02}.png")
        bpy.ops.render.render(write_still=True)


def main():
    motion = json.loads(TRAJECTORY.read_text(encoding="utf-8"))
    clip_end = motion['markers']['clipEnd']
    frames = round(clip_end * RATE)
    assert motion["fps"] == RATE and len(motion["samples"]) > frames
    trajectory = motion["samples"]
    OUT.mkdir(parents=True, exist_ok=True)
    scene = bpy.context.scene
    scene.render.fps = RATE
    scene.frame_start, scene.frame_end = 1, frames + 1
    gait = Clip(STOCK / "Jog.glb")
    idle = Clip(STOCK / "Idle.glb")
    captures = []
    preview_collections = []
    preview_poses = []
    for direction, suffix in ((1, "right"), (-1, "left")):
        collection = bpy.data.collections.new("Authored pivot " + suffix)
        scene.collection.children.link(collection)
        entry, exit_phase, poses, data = clip_pose(gait, idle, collection, direction, trajectory, motion['markers'])
        file = OUT / f"Jog_AuthoredRefined_{suffix}.glb"
        export_gltf(gait, file, poses)
        preview_collections.append(collection)
        preview_poses.append((collection, direction, poses))
        captures.append({"file": file.name, "side": direction, "duration": clip_end,
                         "entryTime": entry, "exitTime": exit_phase, "trajectory": data})
        clip = Clip(file)
        assert abs(clip.duration - clip_end) < 1e-6
        for timing, stock in ((0, entry), (clip.duration, exit_phase)):
            actual, _ = clip.fk(timing)
            expected, _ = gait.fk(stock)
            for bone in ("Avatar_Hips", "Avatar_LeftFoot", "Avatar_RightFoot", "Avatar_LeftShoulder", "Avatar_RightShoulder"):
                assert (actual[bone] - expected[bone]).length < 1e-5, (timing, bone, actual[bone], expected[bone])
        for leg in ("left", "right"):
            spans = [
                (Vector(a["toes"][leg]) - Vector(b["toes"][leg])).length
                for a, b in zip(data, data[1:]) if a["contacts"][leg] and b["contacts"][leg]
            ]
            drift = max(spans, default=0)
            print(f"{file.name} {leg}: max adjacent planted toe drift={drift:.4f} m", flush=True)
            assert drift < .01, (file.name, leg, drift)

    (OUT / "manifest.json").write_text(json.dumps({"clips": captures}, indent=2), encoding="utf-8")
    if "--skip-preview" in sys.argv:
        return
    for collection, direction, poses in preview_poses:
        preview_rig(collection, direction, gait, idle, poses, trajectory)
    root = bpy.data.objects["Armature"]
    for object in scene.objects:
        if any(object.name in collection.objects for collection in preview_collections):
            continue
        if object is root or object.type in ("ARMATURE", "MESH", "LIGHT"):
            object.hide_render = True
            object.hide_set(True)
    preview_collections[1].hide_render = True
    preview_collections[1].hide_viewport = True
    scene.frame_set(1)
    bpy.ops.wm.save_as_mainfile(filepath=str(OUT / "DCL_Jog_Authored_Pivot.blend"))
    if "--render" in sys.argv:
        render_preview(preview_collections[0], trajectory)


if __name__ == "__main__":
    main()
