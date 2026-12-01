"""Inventory the local GASP project's authored dependencies in Unreal Python."""
import json
import os
from collections import Counter
from pathlib import Path

import unreal


REFERENCE_CLASSES = {
    "AnimBlueprint", "AnimSequence", "BlendSpace", "BlendSpace1D", "Blueprint",
    "ChooserTable", "PoseSearchDatabase", "PoseSearchSchema", "PoseSearchNormalizationSet",
    "SkeletalMesh", "Skeleton", "World",
}


def editor_property(asset, field, hidden):
    try:
        return asset.get_editor_property(field)
    except Exception:  # Unreal Python raises a plain Exception for non-exported properties.
        hidden.append(field)
        return None


def pose_search_details(record, asset, kind):
    hidden = []
    if kind == "PoseSearchSchema":
        record["sample_hz"] = editor_property(asset, "sample_rate", hidden)
        channels = editor_property(asset, "channels", hidden)
        if channels is not None:
            record["channel_classes"] = [channel.get_class().get_name() for channel in channels if channel]
    elif kind == "PoseSearchDatabase":
        schema = editor_property(asset, "schema", hidden)
        record["schema"] = schema.get_path_name() if schema else None
        entries = editor_property(asset, "database_animation_assets", hidden)
        if entries is not None:
            record["authored_rows"] = len(entries)
    else:
        columns = editor_property(asset, "columns_structs", hidden)
        results = editor_property(asset, "results_structs", hidden)
        if columns is not None:
            record["columns"] = len(columns)
        if results is not None:
            record["authored_rows"] = len(results)
    if hidden:
        record["properties_unavailable_to_python"] = hidden


def main():
    output = Path(os.environ["GASP_INVENTORY_OUT"])
    root = os.environ.get("GASP_INVENTORY_ROOT", "/Game")
    if not output.is_absolute() or not root.startswith("/"):
        raise ValueError("Use an absolute inventory output path and a mounted Unreal asset root")
    registry = unreal.AssetRegistryHelpers.get_asset_registry()
    registry.scan_paths_synchronous([root], force_rescan=False)
    assets = registry.get_assets_by_path(root, recursive=True, include_only_on_disk_assets=True)
    options = unreal.AssetRegistryDependencyOptions()
    options.set_editor_property("include_hard_package_references", True)
    options.set_editor_property("include_soft_package_references", True)
    classes, rows = Counter(), []
    for entry in assets:
        kind = str(entry.asset_class_path.asset_name)
        classes[kind] += 1
        if kind not in REFERENCE_CLASSES:
            continue
        package = str(entry.package_name)
        record = {"path": package + "." + str(entry.asset_name), "class": kind}
        if kind in {"ChooserTable", "PoseSearchDatabase", "PoseSearchSchema", "AnimBlueprint", "World"}:
            dependencies = registry.get_dependencies(entry.package_name, options) or []
            record["project_dependencies"] = sorted(str(d) for d in dependencies if str(d).startswith("/Game/"))
        if kind in {"ChooserTable", "PoseSearchDatabase", "PoseSearchSchema"}:
            asset = entry.get_asset()
            if asset:
                pose_search_details(record, asset, kind)
            else:
                record["asset_load_error"] = True
        rows.append(record)
    report = {"engine": unreal.SystemLibrary.get_engine_version(), "root": root,
              "counts": dict(sorted(classes.items())), "references": sorted(rows, key=lambda row: row["path"])}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    unreal.log(f"GASP inventory wrote {len(rows)} references from {len(assets)} assets to {output}")


if __name__ == "__main__":
    main()
