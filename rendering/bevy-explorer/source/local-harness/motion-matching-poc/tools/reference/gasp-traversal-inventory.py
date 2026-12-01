"""Inventory placed collision components in a local stock GASP level."""

import json
import os
from pathlib import Path

import unreal


def xyz(value):
    return [value.x, value.y, value.z]


def euler(value):
    return [value.roll, value.pitch, value.yaw]


def inspect_collision(component):
    mode = component.get_collision_enabled()
    response = component.get_collision_response_to_channel(unreal.CollisionChannel.ECC_PAWN)
    if mode == unreal.CollisionEnabled.NO_COLLISION or response != unreal.CollisionResponseType.ECR_BLOCK:
        return None

    center, extent, _ = unreal.SystemLibrary.get_component_bounds(component)
    row = {
        "component": component.get_name(),
        "class": component.get_class().get_name(),
        "collision_mode": str(mode),
        "collision_profile": str(component.get_collision_profile_name()),
        "component_bounds_center_cm": xyz(center),
        "component_bounds_extent_cm": xyz(extent),
        "location_cm": xyz(component.get_world_location()),
        "rotation_deg": euler(component.get_world_rotation()),
        "scale": xyz(component.get_world_scale()),
    }
    if isinstance(component, unreal.BoxComponent):
        row["shape"] = {"kind": "box", "half_extent_cm": xyz(component.get_scaled_box_extent())}
    if isinstance(component, unreal.StaticMeshComponent):
        mesh = component.get_editor_property("static_mesh")
        if mesh:
            row["mesh"] = mesh.get_path_name()
    return row


def main():
    output = Path(os.environ["GASP_TRAVERSAL_OUT"])
    level = os.environ.get("GASP_TRAVERSAL_LEVEL", "/Game/Levels/DefaultLevel")
    if not output.is_absolute() or not level.startswith("/Game/Levels/"):
        raise ValueError("Use an absolute inventory path and a mounted GASP level")
    levels = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
    if not levels.load_level(level):
        raise RuntimeError(f"Unable to load {level}")
    actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors()
    features = []
    for actor in actors:
        collisions = [
            row for component in actor.get_components_by_class(unreal.PrimitiveComponent)
            if (row := inspect_collision(component)) is not None
        ]
        if collisions or isinstance(actor, unreal.PlayerStart):
            features.append({
                "name": actor.get_name(),
                "label": actor.get_actor_label(),
                "class": actor.get_class().get_path_name(),
                "location_cm": xyz(actor.get_actor_location()),
                "rotation_deg": euler(actor.get_actor_rotation()),
                "collision_components": sorted(collisions, key=lambda row: row["component"]),
            })

    if not any(row["collision_components"] for row in features):
        raise RuntimeError(f"No pawn-blocking geometry in {level}")
    report = {
        "level": level,
        "engine": unreal.SystemLibrary.get_engine_version(),
        "source_units": "centimetres",
        "actors": sorted(features, key=lambda row: row["name"]),
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    unreal.log(f"GASP traversal inventory wrote {len(features)} placed features to {output}")


if __name__ == "__main__":
    main()
