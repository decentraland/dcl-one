# Export the database and sampled UAL poses from the upstream Godot demo.
# Copy into that project and run with --headless -s itsashn-bake.gd -- out=<directory>.
extends SceneTree

const POSE_HZ := 120


func _initialize() -> void:
	call_deferred("_bake")


func _bake() -> void:
	var out := ""
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("out="):
			out = arg.trim_prefix("out=")
	if out.is_empty():
		push_error("Pass out=<directory>.")
		quit(1)
		return
	DirAccess.make_dir_recursive_absolute(out)
	var demo: Node = load("res://demo/demo.tscn").instantiate()
	root.add_child(demo)
	var mm: MotionMatcher = MMSetup.find_by_script(demo, MotionMatcher)
	var ctrl: MMCharacterController = MMSetup.find_by_script(demo, MMCharacterController)
	var feet: MMFootIK = MMSetup.find_by_script(demo, MMFootIK)
	feet._setup()
	if not mm._ready_ok or mm.databases.size() != 1 or mm.cur_seg < 0:
		push_error("Expected one initialized database in the stock demo.")
		quit(1)
		return
	var db := mm.databases[0]
	var sk := mm.skeleton
	var n := sk.get_bone_count()
	var joints: Array = []
	for j in n:
		var pos := (mm.skel_to_model * sk.get_bone_global_rest(j)).origin
		joints.append({"name": sk.get_bone_name(j), "parent": sk.get_bone_parent(j),
			"rest": [-pos.x, pos.y, pos.z]})
	var lp := PackedVector3Array()
	lp.resize(n)
	var lr: Array[Quaternion] = []
	lr.resize(n)
	var initial := mm.cur_seg
	var clips := []
	var pose := PackedFloat32Array()
	var root_frames := PackedFloat32Array()
	var stride := n * 7
	var first := 0
	for s in db.seg_anim.size():
		var t0 := db.seg_t0[s]
		var t1 := db.seg_t1[s]
		var anim := mm.player.get_animation(db.seg_anim[s])
		var count := ceili((t1 - t0) * POSE_HZ) + 1
		var mirrored := bool(db.seg_mirror[s])
		clips.append({"name": db.seg_anim[s], "first": db.seg_start[s], "count": db.seg_count[s],
			"t0": t0, "t1": t1, "duration": t1 - t0, "loop": bool(db.seg_loop[s]),
			"mirror": mirrored, "tags": db.seg_tags[s], "bias": db.seg_bias[s],
			"poseFirst": first, "poseCount": count})
		pose.resize((first + count) * stride)
		root_frames.resize((first + count) * 3)
		mm.cur_anim = anim
		mm.cur_mirror = mirrored
		for k in count:
			var t := minf(t0 + float(k) / POSE_HZ, t1)
			mm._sample_stripped(anim, t, mirrored, false, t0, t1, lp, lr)
			var f := mm._frame_at(t)
			var ri := (first + k) * 3
			root_frames[ri] = f.origin.x
			root_frames[ri + 1] = f.origin.z
			root_frames[ri + 2] = f.basis.get_euler().y
			for j in n:
				var o := (first + k) * stride + j * 7
				var p := lp[j]
				var q := lr[j]
				pose[o] = p.x
				pose[o + 1] = p.y
				pose[o + 2] = p.z
				pose[o + 3] = q.x
				pose[o + 4] = q.y
				pose[o + 5] = q.z
				pose[o + 6] = q.w
		first += count
	var file := FileAccess.open(out.path_join("itsashn.bin"), FileAccess.WRITE)
	if not file:
		push_error("Cannot open the data file in " + out)
		quit(1)
		return
	var arrays: Dictionary = {}
	_store(file, arrays, "features", db.features.to_byte_array(), "f32")
	_store(file, arrays, "mean", db.feature_mean.to_byte_array(), "f32")
	_store(file, arrays, "scale", db.feature_scale.to_byte_array(), "f32")
	_store(file, arrays, "segments", db.frame_segment.to_byte_array(), "i32")
	_store(file, arrays, "smallMin", db.bounds_sm_min.to_byte_array(), "f32")
	_store(file, arrays, "smallMax", db.bounds_sm_max.to_byte_array(), "f32")
	_store(file, arrays, "largeMin", db.bounds_lr_min.to_byte_array(), "f32")
	_store(file, arrays, "largeMax", db.bounds_lr_max.to_byte_array(), "f32")
	_store(file, arrays, "pose", pose.to_byte_array(), "f32")
	_store(file, arrays, "rootFrames", root_frames.to_byte_array(), "f32")
	_store(file, arrays, "flags", db.frame_flags, "u8")
	file.close()
	var s := mm.skel_to_model
	var settings := {
		"walk": ctrl.walk_speed, "run": ctrl.run_speed, "sprint": ctrl.sprint_speed,
		"velocityHalfLife": ctrl.velocity_halflife, "rotationHalfLife": ctrl.rotation_halflife,
		"searchInterval": mm.search_interval, "minTransition": mm.min_transition_interval,
		"continueCost": mm.transition_cost_threshold, "continueRatio": mm.transition_cost_ratio,
		"sameClipWindow": mm.same_clip_time_window, "blendHalfLife": mm.blend_halflife,
		"mismatchTime": mm.mismatch_time, "warpLimit": deg_to_rad(mm.max_warp_angle_degrees),
		"warpSpeedMin": mm.speed_warp_min, "warpSpeedMax": mm.speed_warp_max,
	}
	var vel_groups := []
	for v in mm._vel_groups:
		vel_groups.append([v.x, v.y])
	var legs := []
	for leg in feet._legs:
		legs.append([leg.thigh, leg.calf, leg.foot])
	var data := {"version": 1, "jointCount": n, "joints": joints, "clips": clips,
		"poseHz": POSE_HZ, "bakedHz": db.baked_sample_rate, "dims": db.feature_dim,
		"frames": db.frame_count, "trajectoryOffset": mm.schema.get_trajectory_offset(),
		"trajectoryTimes": Array(mm.schema.trajectory_times),
		"requiredMask": mm._req_masks[0], "excludedMask": mm._excl_masks[0],
		"initialClip": initial, "minBlock": MMDatabase.BOUND_SM, "maxBlock": MMDatabase.BOUND_LR,
		"rootBone": mm.sampler.root_bone,
		"spine": Array(mm._spine), "velocityGroups": vel_groups,
		"skelPosition": _v(s.origin), "skelRotation": _q(s.basis.get_rotation_quaternion()),
		"feet": {"legs": legs, "hips": feet._hips,
			"footLocking": feet.foot_locking, "groundAlignment": feet.ground_alignment,
			"maxLockSpeed": feet.max_lock_speed, "unlockHalfLife": feet.unlock_halflife,
			"minContactTime": feet.lock_min_contact_time, "releaseDistance": feet.lock_release_distance},
		"arrays": arrays, "settings": settings}
	file = FileAccess.open(out.path_join("itsashn.json"), FileAccess.WRITE)
	file.store_string(JSON.stringify(data))
	file.close()
	print("ItsAshn: %d segments, %d feature frames x %d, %d sampled poses, %d bones" %
		[clips.size(), db.frame_count, db.feature_dim, first, n])
	quit()


func _store(file: FileAccess, layout: Dictionary, name: String, bytes: PackedByteArray, kind: String) -> void:
	layout[name] = {"offset": file.get_position(), "bytes": bytes.size(), "kind": kind}
	file.store_buffer(bytes)


func _v(v: Vector3) -> Array:
	return [v.x, v.y, v.z]


func _q(q: Quaternion) -> Array:
	return [q.x, q.y, q.z, q.w]
