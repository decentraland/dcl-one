"""Export traversal montage settings and the native sequences they reference."""

import json
import os
from pathlib import Path
import runpy

import unreal


def warp_settings(state):
    modifier = state.get_editor_property("root_motion_modifier")
    if not modifier:
        raise RuntimeError(f"No root modifier on {state.get_path_name()}")
    settings = {"modifier": modifier.get_class().get_name()}
    for field in ("warp_target_name", "warp_point_anim_provider", "warp_point_anim_bone_name",
                  "rotation_type", "rotation_method", "add_translation_easing_func"):
        settings[field] = str(modifier.get_editor_property(field))
    for field in ("warp_translation", "ignore_z_axis", "warp_to_feet_location",
                  "warp_rotation", "warp_rotation_time_multiplier", "warp_max_rotation_rate",
                  "subtract_remaining_root_motion"):
        settings[field] = modifier.get_editor_property(field)
    if settings["modifier"] == "RootMotionModifier_SkewWarp":
        settings["max_speed_clamp_ratio"] = modifier.get_editor_property("max_speed_clamp_ratio")
    point = modifier.get_editor_property("warp_point_anim_transform")
    settings["warp_point"] = [
        point.translation.x, point.translation.y, point.translation.z,
        point.rotation.x, point.rotation.y, point.rotation.z, point.rotation.w,
    ]
    return settings


def describe_montage(asset):
    slots = []
    for track in asset.get_editor_property("slot_anim_tracks"):
        segments = []
        for segment in track.get_editor_property("anim_track").get_editor_property("anim_segments"):
            sequence = segment.get_editor_property("anim_reference")
            if not isinstance(sequence, unreal.AnimSequence):
                raise ValueError(f"{asset.get_path_name()} has an unsupported montage sequence")
            segments.append({
                "sequence": sequence.get_path_name(),
                "start": segment.start_pos,
                "sequence_start": segment.anim_start_time,
                "sequence_end": segment.anim_end_time,
                "rate": segment.anim_play_rate,
                "loops": segment.looping_count,
            })
        slots.append({"name": str(track.get_editor_property("slot_name")), "segments": segments})
    library = unreal.AnimationLibrary
    curves = {}
    for curve in map(str, library.get_animation_curve_names(asset, unreal.RawCurveTrackTypes.RCT_FLOAT)):
        times, values = library.get_float_keys(asset, curve)
        curves[curve.casefold()] = [[time, value] for time, value in zip(times, values)]
    notifies = []
    for event in library.get_animation_notify_events(asset):
        state = event.get_editor_property("notify_state_class")
        notice = {
            "name": str(event.get_editor_property("notify_name")),
            "start": library.get_anim_notify_event_trigger_time(event),
            "duration": library.get_anim_notify_event_duration(event),
        }
        if isinstance(state, unreal.AnimNotifyState_MotionWarping):
            notice["warp"] = warp_settings(state)
        if state and notice["name"] == "BP_NotifyState_TraversalBlendOut_C":
            condition = str(state.get_editor_property("BlendOutCondition")).split(":", 1)[0].split(".")[-1]
            conditions = {"FORCE_BLEND_OUT": "force", "WITH_MOVEMENT_INPUT": "movement-input",
                          "IF_FALLING": "falling"}
            notice["blendOut"] = {"seconds": state.get_editor_property("BlendOutTime"),
                                  "condition": conditions[condition]}
        notifies.append(notice)
    return {
        "montage": asset.get_path_name(),
        "duration": asset.get_play_length(),
        "rate": asset.get_editor_property("rate_scale"),
        "blend_in": asset.get_default_blend_in_time(),
        "blend_out": asset.get_default_blend_out_time(),
        "blend_out_trigger": asset.get_editor_property("blend_out_trigger_time"),
        "auto_blend_out": asset.get_editor_property("enable_auto_blend_out"),
        "slots": slots,
        "curves": curves,
        "notifies": notifies,
    }


def export_clips(destination, request_path):
    exporter = Path(__file__).with_name("gasp-export.py")
    os.environ["GASP_EXPORT_OUT"] = str(destination)
    os.environ["GASP_EXPORT_REQUEST"] = str(request_path)
    runpy.run_path(str(exporter), run_name="__main__")
    timing_path = destination / "timing-request.json"
    timing_request = {"timingForClips": str(destination / "clips.json"), "rootTracks": True,
                      "allFloatCurves": True}
    timing_path.write_text(json.dumps(timing_request) + "\n", encoding="utf-8")
    os.environ["GASP_EXPORT_REQUEST"] = str(timing_path)
    runpy.run_path(str(exporter), run_name="__main__")


def main():
    destination = Path(os.environ["GASP_TRAVERSAL_MONTAGES_OUT"])
    paths = json.loads(Path(os.environ["GASP_TRAVERSAL_MONTAGES_REQUEST"]).read_text(encoding="utf-8"))
    if not destination.is_absolute() or not isinstance(paths, list) or not paths:
        raise ValueError("Provide an absolute destination and a list of montage asset paths")
    montages = []
    for path in sorted(set(paths)):
        asset = unreal.load_asset(path)
        if not isinstance(asset, unreal.AnimMontage):
            raise TypeError(f"Expected a mounted AnimMontage: {path}")
        montages.append(describe_montage(asset))
    sequences = sorted({segment["sequence"] for row in montages for slot in row["slots"]
                        for segment in slot["segments"]})
    if not sequences or not any("warp" in notice for row in montages for notice in row["notifies"]):
        raise RuntimeError("Expected traversal sequences and authored motion warping")
    destination.mkdir(parents=True, exist_ok=True)
    report = {"engine": unreal.SystemLibrary.get_engine_version(), "montages": montages}
    (destination / "montages.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    request = {"assets": sequences, "exportMesh": False, "runtimePoses": True}
    request_path = destination / "clip-request.json"
    request_path.write_text(json.dumps(request) + "\n", encoding="utf-8")
    if os.environ.get("GASP_TRAVERSAL_EXPORT_CLIPS") == "1":
        export_clips(destination, request_path)


if __name__ == "__main__":
    main()
