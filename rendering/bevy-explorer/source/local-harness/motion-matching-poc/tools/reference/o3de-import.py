"""Import the exact O3DE controllable demo search inputs, preserving graph order.

uv run tools/reference/o3de-import.py --fetch
Requires a checkout of o3de/o3de tag 2610.0 with Gems/MotionMatching.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import urllib.request
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parents[2]
REVISION = "b6122815be0e5cd2a76d91d58773e744229f1e81"
ASSETS = Path("Gems/MotionMatching/Assets")


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def materialize(repo, path, fetch):
    rel = path.relative_to(repo).as_posix()
    pointer = subprocess.check_output(
        ["git", "-C", str(repo), "show", f"{REVISION}:{rel}"], text=True
    ).splitlines()
    oid = next(line.removeprefix("oid sha256:") for line in pointer if line.startswith("oid sha256:"))
    size = int(next(line.split()[1] for line in pointer if line.startswith("size ")))
    if path.exists() and path.stat().st_size == size and sha256(path) == oid:
        return oid
    if not fetch:
        raise ValueError(f"Missing or invalid asset {rel}. Run with --fetch.")
    url = f"https://media.githubusercontent.com/media/o3de/o3de/{REVISION}/{rel}"
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        tmp = Path(stream.name)
    try:
        urllib.request.urlretrieve(url, str(tmp))
        if tmp.stat().st_size != size or sha256(tmp) != oid:
            raise ValueError(f"Downloaded bytes do not match the pinned Git LFS object: {rel}")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)
    return oid


def xml_values(node):
    values = {}
    for child in node.findall("Class"):
        field = child.get("field")
        if field == "BaseClass1":
            values.update(xml_values(child))
        elif "value" in child.attrib:
            value = child.attrib["value"]
            kind = child.get("name")
            if kind == "bool":
                value = {"true": True, "false": False}[value]
            elif kind in ("int", "unsigned int", "AZ::u64"):
                value = int(value)
            elif kind == "float":
                value = float(value)
            values[field] = value
    return values


def discard_intervals(path):
    if not path.is_file():
        return []
    ranges = []
    text = path.read_text(encoding="utf-8-sig")
    if text.lstrip().startswith("<"):
        # The older ObjectStream manifests serialize the same runtime RTTI id.
        for event in ET.fromstring(text).findall('.//Class[@name="CommandSystem::CommandCreateMotionEvent"]'):
            discard = event.find('.//Class[@type="{25499823-E611-4958-85B7-476BC1918744}"]')
            if discard is not None:
                values = xml_values(event)
                if values["endTime"] > values["startTime"]:
                    ranges.append([values["startTime"], values["endTime"]])
        return ranges
    for group in json.loads(text)["values"]:
        for rule in group.get("rules", {}).get("rules", []):
            table = rule.get("data", {}).get("motionEventTable", {})
            for track in table.get("tracks", []):
                for event in track.get("events", []):
                    if any(data.get("$type") == "DiscardFrameEventData" for data in event.get("eventDatas", [])):
                        start, end = event.get("startTime", 0), event.get("endTime", 0)
                        if end > start:
                            ranges.append([start, end])
    return ranges


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=ROOT / ".local/o3de-upstream")
    parser.add_argument("--out", type=Path, default=ROOT / ".local/o3de-port-data")
    parser.add_argument("--fetch", action="store_true")
    args = parser.parse_args()
    repo = args.repo.resolve()
    head = subprocess.check_output(["git", "-C", str(repo), "rev-parse", "HEAD"], text=True).strip()
    if head != REVISION:
        raise ValueError(f"Expected O3DE Release 26.10 at {REVISION}, found {head}")
    assets = repo / ASSETS
    graph = assets / "ControllableCharacter/MotionMatching_ControllableCharacter.animgraph"
    motion_set = assets / "MotionMatching.motionset"
    actor = assets / "Character/Rin.fbx"
    paths = [graph, motion_set, actor]
    with ThreadPoolExecutor(max_workers=4) as pool:
        digests = dict(zip(paths, pool.map(lambda p: materialize(repo, p, args.fetch), paths)))
        node, = ET.parse(graph).findall('.//Class[@name="BlendTreeMotionMatchNode"]')
        ids = [item.attrib["value"] for item in node.findall('./Class[@field="motionIds"]/Class')]
        entries = [xml_values(e) for e in ET.parse(motion_set).findall('.//Class[@name="MotionSet::MotionEntry"]')]
        by_id = {entry["id"]: entry["assetId"] for entry in entries}
        fbx_by_name = {p.stem.lower(): p for p in (assets / "Animations").glob("*.fbx")}
        paths = [fbx_by_name[Path(by_id[id_]).stem.lower()] for id_ in ids]
        digests.update(zip(paths, pool.map(lambda p: materialize(repo, p, args.fetch), paths)))
    manifest = {
        "source": "https://github.com/o3de/o3de", "revision": head,
        "graph": graph.relative_to(assets).as_posix(), "motionSet": motion_set.name, "actor": actor.relative_to(assets).as_posix(),
        "sha256": {p.relative_to(assets).as_posix(): d for p, d in digests.items()},
        "graphSettings": xml_values(node),
        "features": [
            {"type": f.attrib["name"], **xml_values(f)} for f in node.findall('.//Class[@field="features"]/Class')
        ],
        "motions": [
            {"id": id_, "product": by_id[id_], "fbx": p.relative_to(assets).as_posix(),
             "discardInclusiveSeconds": discard_intervals(p.with_name(p.name.lower() + ".assetinfo"))}
            for id_, p in zip(ids, paths)
        ],
    }
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"{len(paths)} verified motions, {len(manifest['features'])} features -> {args.out}")


if __name__ == "__main__":
    main()
