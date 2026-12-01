extends SceneTree

# Native Godot reference, at --fixed-fps 60. A row samples the previous physics
# step, then applies its input for the next step, including the first edge.
const BONES := [&"Hips", &"LeftFoot", &"RightFoot", &"LeftToes", &"RightToes"]
const ACTIONS := [&"up", &"down", &"left", &"right"]
const CASES := {
	"running-turns": [[0, "up"], [81, "right"], [180, "left"], [285, ""]],
	"reversal": [[0, "up"], [90, "down"], [180, ""]],
	"reversal-long-stop": [[0, "up"], [90, "down"], [180, ""]],
	"circle-keys": [[0, "up"], [63, "right"], [92, "down"], [121, "left"], [149, "up"], [222, ""]],
}
const END_TICKS := {"running-turns": 330, "reversal": 270, "reversal-long-stop": 480, "circle-keys": 270}

var character: CharacterBody3D
var skeleton: Skeleton3D
var joints: Dictionary
var output: FileAccess
var test_case: String
var tick := -60
var event := 0
var action := ""
var selections := 0
var match_result: Dictionary
var source_events: Array
var input_vector := Vector2.ZERO
var end_tick: int
var movement_only := false

func _initialize() -> void:
	call_deferred("start")

func start() -> void:
	var args := OS.get_cmdline_user_args()
	if not [2, 3].has(args.size()) or (args.size() == 3 and args[2] != "flat"):
		push_error("Pass a case name or LOCOMOTION scenario JSON, output JSONL, and optionally flat")
		quit(2)
		return
	test_case = args[0]
	if CASES.has(test_case):
		end_tick = END_TICKS[test_case]
	else:
		var scenario = JSON.parse_string(FileAccess.get_file_as_string(test_case))
		if not scenario is Dictionary or scenario.get("format") != 1 or scenario.get("fps") != 60 or scenario.get("camera_yaw") != 0 or scenario.get("events", []).is_empty():
			push_error("Expected a 60 Hz fixed-camera LOCOMOTION scenario")
			quit(2)
			return
		source_events = scenario.events
		for edge in source_events:
			if edge.has("jump") and edge.jump:
				push_error("Unsupported jump input")
				quit(2)
				return
		end_tick = roundi(scenario.duration * 60)
		tick = -roundi(scenario.settle * 60)
		movement_only = bool(scenario.get("movement_only", false))
	output = FileAccess.open(args[1], FileAccess.WRITE)
	if not output:
		push_error("Could not open output: " + args[1])
		quit(2)
		return
	var scene := (load("res://scenes/main_vrm.tscn") as PackedScene).instantiate()
	root.add_child(scene)
	current_scene = scene
	character = scene.get_node("ThreeVRMGirl")
	if args.size() == 3:
		scene.get_node("Wall").free()
		scene.get_node("Ramp").free()
		character.set("check_environment", false)
		if movement_only:
			var collider := scene.get_node("StaticBody3D/CollisionShape3D") as CollisionShape3D
			var flat_floor := collider.shape.duplicate() as BoxShape3D
			flat_floor.size = Vector3(4096.0, flat_floor.size.y, 4096.0)
			collider.shape = flat_floor
	skeleton = character.get("skeleton")
	var springs := skeleton.get_node_or_null("VRM_internal_skeleton_modifier") as SkeletonModifier3D
	if springs:
		springs.active = false
	for bone in [] if movement_only else BONES:
		joints[bone] = skeleton.find_bone(bone)
		if joints[bone] < 0:
			push_error("Missing reference bone " + str(bone))
			quit(2)
			return
	character.connect("on_query_result", remember_match)
	physics_frame.connect(record)

func remember_match(result: Dictionary) -> void:
	selections += 1
	match_result = result

func xyz(v: Vector3) -> Array:
	return [v.x, v.y, v.z]

func record() -> void:
	# The Windows demo occasionally produces a non-finite transform on startup.
	# Reject it during warm-up, before a broken pose can reach the renderer.
	if tick <= 0 and (not character.global_transform.is_finite() or not skeleton.global_transform.is_finite() or character.global_position.length() > 0.05):
		push_error("Native character moved away from spawn during idle settle")
		output.close()
		quit(4)
		return
	if tick >= 0:
		if not source_events.is_empty():
			while event < source_events.size() and roundi(source_events[event].t * 60) <= tick:
				var edge: Dictionary = source_events[event]
				input_vector = Vector2(edge.right, edge.fwd)
				for key in ACTIONS:
					Input.action_release(key)
				if input_vector.x:
					Input.action_press("right" if input_vector.x > 0 else "left", absf(input_vector.x))
				if input_vector.y:
					Input.action_press("up" if input_vector.y > 0 else "down", absf(input_vector.y))
				event += 1
		elif event < CASES[test_case].size() and CASES[test_case][event][0] == tick:
			var events: Array = CASES[test_case]
			action = events[event][1]
			for key in ACTIONS:
				if key == action:
					Input.action_press(key)
				else:
					Input.action_release(key)
			event += 1
		var stick := Input.get_vector("left", "right", "down", "up")
		var positions := {}
		for bone in joints:
			var pose := skeleton.get_bone_global_pose(joints[bone])
			positions[bone] = xyz(skeleton.global_transform * pose.origin)
		output.store_line(JSON.stringify({"tick": tick, "next_input": action, "stick": [-stick.x, stick.y],
			"position": xyz(character.global_position), "velocity": xyz(character.velocity),
			"visual_yaw": skeleton.global_rotation.y,
			"bones_world": positions, "selection_count": selections,
			"selected_clip": str(match_result.get("animation", "")), "selected_time": match_result.get("time", -1)}))
		if tick == end_tick:
			output.close()
			quit(0 if selections > 0 else 3)
	tick += 1
