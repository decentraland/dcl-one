extends SceneTree

# Sample only the humanoid joints needed by the portable. Godot evaluates the
# source key interpolation before the scene build, including quaternion tracks.
const BONES := ["Root", "Hips", "Spine", "Chest", "UpperChest", "Neck", "Head",
	"LeftShoulder", "LeftUpperArm", "LeftLowerArm", "LeftHand",
	"RightShoulder", "RightUpperArm", "RightLowerArm", "RightHand",
	"LeftUpperLeg", "LeftLowerLeg", "LeftFoot", "LeftToes",
	"RightUpperLeg", "RightLowerLeg", "RightFoot", "RightToes"]
const RATE := 60

func _initialize() -> void:
	call_deferred("export")

func export() -> void:
	var folder := OS.get_cmdline_user_args()[0]
	var scene := (load("res://scenes/main_vrm.tscn") as PackedScene).instantiate()
	var character := scene.get_node("ThreeVRMGirl")
	var skeleton: Skeleton3D = character.get("skeleton")
	var library: AnimationLibrary = load("res://animation/vrm_motion_library.tres")
	var motion: PackedFloat32Array = library.get("motion_data")
	var rows: PackedInt32Array = library.get("db_anim_index")
	var times: PackedFloat32Array = library.get("db_time_index")
	var tree: PackedInt32Array = library.get("node_indices")
	var mean := PackedFloat32Array()
	var deviation := PackedFloat32Array()
	var weight := PackedFloat32Array()
	for feature in library.get("features"):
		var width: int = feature.get_dimension_count()
		mean.append_array(feature.get("means"))
		deviation.append_array(feature.get("std_devs"))
		for i in width:
			var w: float = feature.get("weight") / width
			if feature.get_class() == "MMTrajectoryFeature" and i % 3 == 2:
				w *= feature.get("facing_weight")
			weight.append(w)
	if motion.size() != rows.size() * weight.size() or mean.size() != weight.size() or tree.is_empty():
		push_error("Sousa database does not match the native plug-in feature layout")
		quit(2)
		return
	var rig := []
	for name in BONES:
		var bone := skeleton.find_bone(name)
		var parent := skeleton.get_bone_parent(bone)
		var p := skeleton.get_bone_rest(bone)
		var q := p.basis.get_rotation_quaternion()
		var index := BONES.find(skeleton.get_bone_name(parent)) if parent >= 0 else -1
		if bone < 0 or (parent >= 0 and index < 0):
			push_error("Missing humanoid bone or parent: " + name)
			quit(2)
			return
		rig.append({"name": name, "parent": index, "rest": [p.origin.x, p.origin.y, p.origin.z, q.x, q.y, q.z, q.w]})
	var clips := []
	var output := FileAccess.open(folder.path_join("samples.bin"), FileAccess.WRITE)
	var frames := 0
	for name in library.get_animation_list():
		var clip := library.get_animation(name)
		var tracks := []
		for bone in BONES:
			var path := NodePath("%GeneralSkeleton:" + bone)
			tracks.append([clip.find_track(path, Animation.TYPE_POSITION_3D), clip.find_track(path, Animation.TYPE_ROTATION_3D)])
		var count := ceili(clip.length * RATE) + 1
		var samples := PackedByteArray()
		samples.resize(count * (24 + BONES.size() * 8))
		for frame in count:
			var base := frame * (24 + BONES.size() * 8)
			# The native mixer can sample past the declared length on its final physics tick.
			# Some compressed tracks return their final key only at that next grid time.
			var time := float(frame) / RATE
			for i in BONES.size():
				var rest: Array = rig[i].rest
				var pos := Vector3(rest[0], rest[1], rest[2])
				var rot := Quaternion(rest[3], rest[4], rest[5], rest[6])
				if tracks[i][0] >= 0:
					pos = clip.position_track_interpolate(tracks[i][0], time)
				if tracks[i][1] >= 0:
					rot = clip.rotation_track_interpolate(tracks[i][1], time)
				if i < 2:
					var index := base + i * 12
					for v in [pos.x, pos.y, pos.z]:
						samples.encode_float(index, v)
						index += 4
				elif not pos.is_equal_approx(Vector3(rest[0], rest[1], rest[2])):
					push_error("Unexpected translated joint: " + BONES[i])
					quit(2)
					return
				var index := base + 24 + i * 8
				if i == 0:
					# The root track only turns around Y. Preserve source precision
					# in the same eight bytes because it steers the controller.
					if rot.x != 0.0 or rot.z != 0.0:
						push_error("Unexpected off-axis Sousa root rotation: " + str(name))
						quit(2)
						return
					samples.encode_float(index, rot.y)
					samples.encode_float(index + 4, rot.w)
				else:
					for v in [rot.x, rot.y, rot.z, rot.w]:
						samples.encode_s16(index, roundi(clampf(v, -1, 1) * 32767))
						index += 2
		output.store_buffer(samples)
		clips.append({"name": str(name), "first": frames, "count": count, "duration": clip.length, "loop": clip.loop_mode == Animation.LOOP_LINEAR})
		frames += count
	output.close()
	FileAccess.open(folder.path_join("features.bin"), FileAccess.WRITE).store_buffer(motion.to_byte_array())
	FileAccess.open(folder.path_join("clips.bin"), FileAccess.WRITE).store_buffer(rows.to_byte_array())
	FileAccess.open(folder.path_join("times.bin"), FileAccess.WRITE).store_buffer(times.to_byte_array())
	FileAccess.open(folder.path_join("tree.bin"), FileAccess.WRITE).store_buffer(tree.to_byte_array())
	var info := {"rig": rig, "clips": clips, "rate": RATE, "frames": frames, "mean": Array(mean),
		"deviation": Array(deviation), "weight": Array(weight), "rows": rows.size(), "rootYawF32": true}
	FileAccess.open(folder.path_join("samples.json"), FileAccess.WRITE).store_string(JSON.stringify(info))
	print("Sousa: ", clips.size(), " clips, ", frames, " frames, ", rows.size(), " × ", weight.size(), " features")
	scene.free()
	quit()
