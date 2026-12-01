extends "sousa-turn-baseline.gd"

var full_pose: FileAccess
var camera: Camera3D
var destination: String
var capture_images := false
var picture_ticks := PackedInt32Array([0,45,88,90,92,94,98,103,112,125,175,190])
var shoes: MeshInstance3D
var sole_log: FileAccess

func start() -> void:
	super.start()
	if not is_instance_valid(skeleton): return
	destination = OS.get_cmdline_user_args()[1]
	full_pose=FileAccess.open(destination+".rig.jsonl",FileAccess.WRITE)
	capture_images=DisplayServer.get_name() != "headless"
	if capture_images:
		shoes=character.find_child("Shoes",true,false) as MeshInstance3D
		sole_log=FileAccess.open(destination+".soles.jsonl",FileAccess.WRITE)
		if OS.has_environment("MM_PICTURE_TICKS"):
			picture_ticks.clear()
			for value in OS.get_environment("MM_PICTURE_TICKS").split(","):
				picture_ticks.append(value.to_int())
			if 1 not in picture_ticks: picture_ticks.append(1)
		camera=Camera3D.new()
		root.add_child(camera)
		camera.make_current()
		camera.fov=37

func record() -> void:
	if tick>=0 and tick<=end_tick:
		var transforms := PackedFloat32Array()
		for i in skeleton.get_bone_count():
			var t := skeleton.global_transform*skeleton.get_bone_global_pose(i)
			var q := t.basis.get_rotation_quaternion()
			transforms.append_array(PackedFloat32Array([t.origin.x,t.origin.y,t.origin.z,q.x,q.y,q.z,q.w]))
		full_pose.store_line(JSON.stringify({"tick":tick,"bones":transforms}))
		if capture_images and tick<end_tick:
			var origin:=character.global_position+Vector3.UP*.86
			camera.position=origin+(Vector3(0,.42,-3.4) if OS.has_environment("MM_PICTURE_TICKS") else Vector3(2.1,.35,2.1))
			camera.look_at(origin)
			# record() runs before physics. The ensuing render includes that step.
			if tick+1 in picture_ticks:
				save_picture.call_deferred(tick+1)
	if tick>=end_tick and full_pose: full_pose.flush()
	super.record()

func save_picture(frame: int) -> void:
	await RenderingServer.frame_post_draw
	if shoes and sole_log:
		var posed:=shoes.bake_mesh_from_current_skeleton_pose()
		if posed:
			var soles: Array[float] = [INF,INF]
			for i in posed.get_surface_count():
				var rest_vertices: PackedVector3Array=shoes.mesh.surface_get_arrays(i)[Mesh.ARRAY_VERTEX]
				var vertices: PackedVector3Array=posed.surface_get_arrays(i)[Mesh.ARRAY_VERTEX]
				for j in vertices.size():
					# The positive-X shoe is left in the character's import rest pose.
					var side:=0 if rest_vertices[j].x>0 else 1
					soles[side]=minf(soles[side],(shoes.global_transform*vertices[j]).y)
			sole_log.store_line(JSON.stringify({"tick":frame,"sole":soles}))
			sole_log.flush()
	var image:=root.get_texture().get_image()
	image.resize(720,480)
	image.save_png(destination+".%03d.png"%frame)
