extends SceneTree

# Read the demo's actual VRM import, including Godot's humanoid rest corrections.
func _initialize() -> void:
	call_deferred("export_model")

func export_model() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() != 1:
		quit(2)
		return
	var source := load("res://scenes/main_vrm.tscn") as PackedScene
	var scene := source.instantiate()
	root.add_child(scene)
	var actor: Node = scene.get_node("ThreeVRMGirl")
	var model: Node3D = actor.get_node("three-vrm-girl")
	var skeleton: Skeleton3D = actor.get("skeleton")
	var rig := []
	var mesh_settings := {}
	var camera := scene.find_children("*","Camera3D",true,false)[0] as Camera3D
	for mesh in model.find_children("*","MeshInstance3D",true,false):
		var rendered: MeshInstance3D = mesh
		var weights := []
		for i in rendered.get_blend_shape_count(): weights.append(rendered.get_blend_shape_value(i))
		mesh_settings[rendered.name] = {"visible":rendered.is_visible_in_tree(),"layers":rendered.layers,"weights":weights}
	var settings := FileAccess.open(args[0]+"/display.json",FileAccess.WRITE)
	settings.store_string(JSON.stringify({"meshes":mesh_settings,"cameraMask":camera.cull_mask}))
	for i in skeleton.get_bone_count():
		var bone := skeleton.get_bone_global_rest(i)
		var rotation := bone.basis.get_rotation_quaternion()
		rig.append({"name":skeleton.get_bone_name(i),"parent":skeleton.get_bone_parent(i),
			"position":[bone.origin.x,bone.origin.y,bone.origin.z],
			"rotation":[rotation.x,rotation.y,rotation.z,rotation.w]})
	var source_scene := GLTFDocument.new()
	var state := GLTFState.new()
	state.set_bake_fps(60.0)
	# The SDK drives this rig from its existing Sousa pose every frame.
	var anim: Node = model.get_node_or_null("AnimationTree")
	if anim:
		model.remove_child(anim)
		anim.free()
	for player in model.find_children("*","AnimationPlayer",true,false):
		player.get_parent().remove_child(player)
		player.free()
	var err := source_scene.append_from_scene(model,state)
	if err == OK: err = source_scene.write_to_filesystem(state,args[0]+"/original.glb")
	if err != OK:
		push_error(error_string(err))
		quit(3)
		return
	var file := FileAccess.open(args[0]+"/skeleton.json",FileAccess.WRITE)
	file.store_string(JSON.stringify(rig))
	print("Sousa skin export: ",rig.size()," skeleton bones")
	quit()
