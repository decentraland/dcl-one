extends SceneTree

func _initialize() -> void:
    call_deferred("start_demo")

func start_demo() -> void:
    var scene := load("res://scenes/main_vrm.tscn") as PackedScene
    var instance := scene.instantiate()
    root.add_child(instance)
    current_scene = instance

    # The recorded reference used this same workaround for a VRM spring NaN.
    var skeleton: Skeleton3D = instance.get_node("ThreeVRMGirl").get("skeleton")
    var spring := skeleton.get_node_or_null("VRM_internal_skeleton_modifier") as SkeletonModifier3D
    if spring != null:
        spring.active = false
