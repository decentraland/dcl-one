# Run the stock Godot controller with deterministic input on its own level.
# Copy into the upstream project as itsashn-oracle.gd.
# godot --headless --fixed-fps 60 -s itsashn-oracle.gd -- inputs=<json> out=<json>
extends SceneTree

var body: CharacterBody3D
var ctrl: MMCharacterController
var mm: MotionMatcher
var feet: MMFootIK
var hands: MMHandIK
var inputs: Array
var output := ""
var frames: Array = []
var tick := -1
var transitions := 0
var sk: Skeleton3D
var previous_tick := -1
var sampled_tick := -1
var raw: Array
var ik: Array
var record := false
var movement_only := false


func _initialize() -> void:
	call_deferred("_start")


func _start() -> void:
	var path := ""
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("inputs="):
			path = arg.trim_prefix("inputs=")
		if arg.begins_with("out="):
			output = arg.trim_prefix("out=")
	if path.is_empty() or output.is_empty():
		_fail("Pass inputs=<file> and out=<file>.")
		return
	var data: Variant = JSON.parse_string(FileAccess.get_file_as_string(path))
	if not data is Dictionary or not data.get("frames") is Array or data["frames"].is_empty():
		_fail("No input frames in " + path)
		return
	inputs = data["frames"]
	movement_only = bool(data.get("movementOnly", false))
	var demo: Node = load("res://demo/demo.tscn").instantiate()
	root.add_child(demo)
	body = demo.get_node("Player")
	mm = MMSetup.find_by_script(demo, MotionMatcher)
	ctrl = MMSetup.find_by_script(demo, MMCharacterController)
	feet = MMSetup.find_by_script(demo, MMFootIK)
	hands = MMSetup.find_by_script(demo, MMHandIK)
	sk = mm.skeleton
	ctrl.input_mode = MMCharacterController.InputMode.MANUAL
	var yaw := -float(data.get("initialYaw", 0.0))
	if yaw != 0.0:
		body.global_rotation.y = yaw
		ctrl.sim_yaw = yaw
		ctrl.desired_yaw = yaw
		body.reset_physics_interpolation()
	mm.pose_transitioned.connect(_transition)
	mm.modification_processed.connect(_sample_raw)
	feet.modification_processed.connect(_sample_feet)
	hands.modification_processed.connect(_sample_final)
	physics_frame.connect(_input)
	if data.get("flat", true):
		# Measure flat-only input cases without stray prop collisions. Keep the native floor,
		# capsule, animation pipeline, modifiers, spring, geometry, and fixed delta.
		for child in demo.get_node("Level").get_children():
			if child is StaticBody3D and child.name != "Ground":
				child.collision_layer = 0
		if movement_only:
			var collider := demo.get_node("Level/Ground/@CollisionShape3D@2") as CollisionShape3D
			var flat_floor := collider.shape.duplicate() as BoxShape3D
			flat_floor.size = Vector3(4096.0, flat_floor.size.y, 4096.0)
			collider.shape = flat_floor
	record = true


func _input() -> void:
	if not record:
		return
	tick += 1
	if tick >= inputs.size():
		_fail("Godot modifiers did not produce all frames: %d of %d" % [frames.size(), inputs.size()])
		return
	var row: Array = inputs[tick]
	var v := Vector3(-float(row[0]), 0.0, float(row[1]))
	if v.length() > 1.0:
		v = v.normalized()
	var speed := ctrl.sprint_speed if row[3] else (ctrl.walk_speed if row[2] else ctrl.run_speed)
	ctrl.set_desired_velocity(v * speed)


func _transition(_db: StringName, _anim: StringName, _t: float, _mirror: bool) -> void:
	transitions += 1


func _sample_raw() -> void:
	if tick >= 0 and record and tick != previous_tick:
		if not movement_only:
			raw = _joints()
		sampled_tick = tick


func _sample_feet() -> void:
	if tick == sampled_tick and record and not movement_only:
		ik = _joints()


func _sample_final() -> void:
	if not record or sampled_tick != tick or sampled_tick == previous_tick or sampled_tick < 0:
		return
	previous_tick = tick
	var p := body.global_position
	var v := ctrl.sim_velocity
	var sample := {"tick": tick, "root": [-p.x, p.z, -ctrl.sim_yaw, -v.x, v.z, mm.cur_seg, transitions],
		"y": p.y, "grounded": body.is_on_floor()}
	if movement_only:
		_record(sample)
		return
	var interpolated := sk.get_global_transform_interpolated()
	var trajectory := ctrl.get_trajectory_world(mm.schema.trajectory_times)
	var path := []
	for t: Vector3 in trajectory[0]:
		path.append_array([-t.x, t.y, t.z])
	sample.merge({"ikRoot": [-interpolated.origin.x, interpolated.origin.y, interpolated.origin.z, -interpolated.basis.get_euler().y],
		"name": mm.cur_anim_name, "phase": mm.cur_time, "rate": mm.cur_rate,
		"warp": mm.warp_angle, "match": mm.last_match_frame, "cost": mm.last_cost,
		"contact": [mm.contact_left, mm.contact_right], "path": path, "raw": raw, "ik": ik,
		"final": _joints()})
	_record(sample)


func _record(sample: Dictionary) -> void:
	frames.append(sample)
	if frames.size() == inputs.size():
		record = false
		call_deferred("_done")


func _joints() -> Array:
	var result := []
	var transform := sk.global_transform
	for i in sk.get_bone_count():
		var b := transform * sk.get_bone_global_pose(i)
		var p := b.origin
		var q := b.basis.get_rotation_quaternion()
		result.append_array([-p.x, p.y, p.z, q.x, -q.y, -q.z, q.w])
	return result


func _done() -> void:
	var f := FileAccess.open(output, FileAccess.WRITE)
	if not f:
		_fail("Cannot write " + output)
		return
	f.store_string(JSON.stringify({"version": 1, "frames": frames}))
	f.close()
	print("ItsAshn oracle: %d frames in %s" % [frames.size(), output])
	quit()


func _fail(message: String) -> void:
	record = false
	push_error(message)
	quit(1)
