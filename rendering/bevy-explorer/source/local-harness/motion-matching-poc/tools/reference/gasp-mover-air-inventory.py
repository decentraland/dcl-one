"""Read flat-jump movement settings from the locally installed GASP 5.8 project."""

import json
import os
from pathlib import Path

import unreal


FALLING_CLASS = "/Game/Blueprints/MovementModes/BP_MovementMode_Falling"
PAWN_ASSET = "/Game/Blueprints/SandboxCharacter_Mover"
AIM_BLEND_CURVE = "/Game/Characters/UEFN_Mannequin/Animations/AimOffset/AO_Blend_Curve"
FALLING_PROPERTIES = (
    "air_control_percentage", "falling_deceleration", "falling_lateral_friction",
    "terminal_movement_plane_speed", "over_terminal_speed_falling_deceleration",
    "should_clamp_terminal_vertical_speed", "terminal_vertical_speed",
    "vertical_falling_deceleration", "cancel_vertical_speed_on_landing",
)
COMMON_PROPERTIES = (
    "max_speed", "acceleration", "deceleration", "turning_boost", "turning_rate",
    "jump_up_speed", "jump_upward_speed", "floor_sweep_distance",
)


def inspect(obj, fields):
    values, unavailable = {}, []
    for field in fields:
        try:
            value = obj.get_editor_property(field)
        except Exception:
            unavailable.append(field)
            continue
        values[field] = value if isinstance(value, (bool, float, int, str)) else str(value)
    return {"class": obj.get_class().get_path_name(), "values": values, "unavailable": unavailable}


def main():
    aim_output = os.environ.get("GASP_MOVER_AIM_CURVE_OUT")
    if aim_output:
        curve = unreal.load_asset(AIM_BLEND_CURVE)
        if not isinstance(curve, unreal.CurveFloat):
            raise RuntimeError("Missing stock Mover aim blend curve")
        hz = 1200
        aim_data = {
            "asset": curve.get_path_name(),
            "sampleHz": hz,
            "values": [curve.get_float_value(tick / hz) for tick in range(hz + 1)],
        }
        Path(aim_output).write_text(json.dumps(aim_data, separators=(",", ":")) + "\n", encoding="utf-8")
    class_name = FALLING_CLASS.rsplit("/", 1)[-1] + "_C"
    falling_class = unreal.load_class(None, f"{FALLING_CLASS}.{class_name}")
    pawn = unreal.load_asset(PAWN_ASSET)
    if not falling_class or not pawn:
        raise RuntimeError("Expected the original GASP 5.8 SandboxCharacter_Mover Blueprint")
    result = {
        "engine": unreal.SystemLibrary.get_engine_version(),
        "falling": inspect(unreal.get_default_object(falling_class), FALLING_PROPERTIES),
        "common": [],
    }
    subsystem = unreal.get_engine_subsystem(unreal.SubobjectDataSubsystem)
    library = unreal.SubobjectDataBlueprintFunctionLibrary
    for handle in subsystem.k2_gather_subobject_data_for_blueprint(pawn):
        data = library.get_data(handle)
        component = library.get_object(data)
        if not isinstance(component, unreal.MoverComponent):
            continue
        result["moverComponent"] = component.get_path_name()
        for field in ("shared_settings", "shared_settings_objects", "movement_modes"):
            try:
                collection = component.get_editor_property(field)
                objects = collection.values() if hasattr(collection, "values") else collection
                for item in objects:
                    if item and "CommonLegacyMovementSettings" in item.get_class().get_name():
                        result["common"].append(inspect(item, COMMON_PROPERTIES))
            except Exception:
                continue
    output = Path(os.environ["GASP_MOVER_AIR_OUT"])
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    unreal.log(f"GASP Mover air metadata saved to {output}")


if __name__ == "__main__":
    main()
