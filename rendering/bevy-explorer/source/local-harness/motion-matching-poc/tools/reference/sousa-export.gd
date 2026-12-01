extends SceneTree

func _initialize() -> void:
	call_deferred("export_demo")

func vector(value: Vector3) -> Array:
	return [value.x, value.y, value.z]

func rotation(value: Quaternion) -> Array:
	return [value.x, value.y, value.z, value.w]

func export_demo() -> void:
	var output := OS.get_cmdline_user_args()[0]
	DirAccess.make_dir_recursive_absolute(output)
	var scene := (load("res://scenes/main_vrm.tscn") as PackedScene).instantiate()
	var character := scene.get_node("ThreeVRMGirl")
	var skeleton: Skeleton3D = character.get("skeleton")
	var tree: AnimationTree = character.get("animation_tree")
	var library: AnimationLibrary = load("res://animation/vrm_motion_library.tres")
	if not skeleton or not tree or not library:
		push_error("Missing Sousa demo rig, animation tree or motion library")
		quit(2)
		return
	var database: PackedFloat32Array = library.get("motion_data")
	var clip_indices: PackedInt32Array = library.get("db_anim_index")
	var times: PackedFloat32Array = library.get("db_time_index")
	if clip_indices.is_empty() or times.size() != clip_indices.size() or database.size() % times.size() != 0:
		push_error("Inconsistent baked Sousa motion data")
		quit(3)
		return
	var features := []
	for feature in library.get("features"):
		var properties := {"type": feature.get_class()}
		for property in feature.get_property_list():
			var key: String = property.name
			var value: Variant = feature.get(key)
			if key.begins_with("resource_") or key == "script":
				continue
			match typeof(value):
				TYPE_FLOAT, TYPE_INT, TYPE_BOOL: properties[key] = value
				TYPE_PACKED_FLOAT32_ARRAY, TYPE_PACKED_STRING_ARRAY: properties[key] = Array(value)
		features.append(properties)
	var rig := []
	var name_to_index := {}
	for bone in range(skeleton.get_bone_count()):
		var rest := skeleton.get_bone_rest(bone)
		var name := skeleton.get_bone_name(bone)
		rig.append({"name": name, "parent": skeleton.get_bone_parent(bone),
			"position": vector(rest.origin), "rotation": rotation(rest.basis.get_rotation_quaternion()),
			"scale": vector(rest.basis.get_scale())})
		name_to_index[name] = bone
	var clips := []
	var poses := FileAccess.open(output.path_join("poses.bin"), FileAccess.WRITE)
	var cursor := 0
	for name in library.get_animation_list():
		var clip := library.get_animation(name)
		var tracks := []
		for track in range(clip.get_track_count()):
			var track_path := clip.track_get_path(track)
			if track_path.get_subname_count() != 1:
				continue
			var bone := int(name_to_index.get(track_path.get_subname(0), -1))
			if bone < 0:
				continue
			var type := clip.track_get_type(track)
			if type not in [Animation.TYPE_POSITION_3D, Animation.TYPE_ROTATION_3D, Animation.TYPE_SCALE_3D]:
				continue
			var keys := clip.track_get_key_count(track)
			if keys == 0:
				continue
			var channels := 4 if type == Animation.TYPE_ROTATION_3D else 3
			var data := PackedFloat32Array()
			data.resize(keys * (channels + 2))
			var index := 0
			for key in range(keys):
				data[index] = clip.track_get_key_time(track, key)
				data[index + 1] = clip.track_get_key_transition(track, key)
				index += 2
				var key_value: Variant = clip.track_get_key_value(track, key)
				var values := rotation(key_value) if type == Animation.TYPE_ROTATION_3D else vector(key_value)
				for value in values:
					data[index] = value
					index += 1
			poses.store_buffer(data.to_byte_array())
			tracks.append({"bone": bone, "type": type, "offset": cursor, "keys": keys, "stride": channels + 2,
				"interpolation": clip.track_get_interpolation_type(track),
				"wrap": clip.track_get_interpolation_loop_wrap(track)})
			cursor += data.size()
		clips.append({"name": name, "length": clip.length, "loop": clip.loop_mode, "tracks": tracks})
	poses.close()
	FileAccess.open(output.path_join("features.bin"), FileAccess.WRITE).store_buffer(database.to_byte_array())
	FileAccess.open(output.path_join("clips.bin"), FileAccess.WRITE).store_buffer(clip_indices.to_byte_array())
	FileAccess.open(output.path_join("times.bin"), FileAccess.WRITE).store_buffer(times.to_byte_array())
	var metadata := {"rig": rig, "clips": clips, "features": features, "root_motion_track": str(tree.root_motion_track),
		"feature_dimensions": database.size() / times.size(), "feature_rows": times.size(),
		"pose_floats": cursor, "trajectory_step": character.get("trajectory_delta_time"),
		"trajectory_count": character.get("trajectory_point_count"), "halflife": character.get("halflife")}
	FileAccess.open(output.path_join("metadata.json"), FileAccess.WRITE).store_string(JSON.stringify(metadata, "\t"))
	print("Sousa portable export: ", clips.size(), " clips, ", rig.size(), " bones, ", times.size(), " search rows")
	scene.free()
	quit()
