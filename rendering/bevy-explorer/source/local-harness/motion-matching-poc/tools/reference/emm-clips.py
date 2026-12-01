"""Bake every EMM mocap take onto the wearable player's DCL bones using Blender."""
import argparse
import json
import runpy
import struct
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('asset_root', type=Path, nargs='?')
    parser.add_argument('--output', type=Path, help='Bake an isolated bank and its two manifests here.')
    args = parser.parse_args(sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else [])
    roots = {"ASSET_ROOT": args.asset_root.resolve()} if args.asset_root else {}
    common = runpy.run_path(str(Path(__file__).with_name("player-clips.py")), init_globals=roots)
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from emm_foot_fit import fit_clip
    local = common["local"]
    folder = local / "emm-port-data"
    meta = json.loads((folder / "meta.json").read_text())
    reference = json.loads((folder / "bind.json").read_text())
    jl = json.loads((local / "ponton-port-data/bind.json").read_text())
    # Both are Xsens rigs. Verify their joint mapping and mesh-to-rig basis for this exact asset.
    for field in ("names", "rotations", "forward", "up"):
        assert jl[field] == reference[field], f"EMM bind differs from JLData at {field}"
    source = [joint["source"][2] for joint in common["bind"]]
    rest = dict(common["rests"][2])
    rest["scale"] *= (jl["upperLeg"]+jl["lowerLeg"]) / (reference["upperLeg"]+reference["lowerLeg"])
    dest = args.output.resolve() if args.output else common['output']
    dest.mkdir(parents=True, exist_ok=True)
    bind_path = (dest if args.output else local/'dcl-retarget') / 'emm-bind.ts'
    bind_path.write_text("export const source = "+json.dumps(source)
        +"\nexport const rest = "+json.dumps(rest,separators=(",",":"))+"\n")
    rig, sample = common["rig_and_sampler"](2, source, rest)
    parents = [j["parent"] for j in meta["joints"]]
    offsets = np.array([[j["offset"][k] for k in "xyz"] for j in meta["joints"]])
    bones = len(parents)
    poses = folder / "EnvironmentObstaclesMMData.mmpose"
    with poses.open("rb") as fd:
        clips, = struct.unpack("<I", fd.read(4))
        fd.seek(clips*12,1)
        rows, count, _tags = struct.unpack("<3I", fd.read(12))
        assert rows == meta["rows"] and bones == count
        frames = np.memmap(poses,"<f4","r",offset=fd.tell(),shape=(rows,bones*13+2))
    outputs = []
    for take,(start,end,dt) in enumerate(meta["clips"]):
        rate = round(1/dt)
        xyz = offsets.copy()
        xyz[0] = 0
        for entry in range(start,end-1,1200):
            # Extra source frames let the rendered clock advance through the
            # handoff to the following GLB without wrapping the outgoing clip.
            first=max(start,entry-8)
            last=min(entry+1208,end-1)
            key=f"mm_emm_{take}_{entry-start}"
            motion=[]
            source_heights=[]
            for index in range(first,last+1):
                xyz[1]=frames[index,3:6]
                rotations=frames[index,3*bones:7*bones].reshape(bones,4).copy()
                rotations[0]=[0,0,0,1]
                pose, toes = sample(parents,xyz,rotations,include_toes=True)
                motion.append(pose)
                source_heights.append(toes)
            # Preview servers may still be reading this bank during a rebuild.
            # Publish each complete, fitted asset only after both bake steps succeed.
            with TemporaryDirectory(dir=dest) as temporary:
                staging = Path(temporary)
                common["bake"].export_clip(rig,key,motion,rate=rate,destination=staging,
                    credit="EMM: Jose Luis Ponton, Sheldon Andrews, Carlos Andujar, Nuria Pelechano, SIGGRAPH Asia 2025")
                asset = staging/(key+'.glb')
                fit_clip(asset, source_heights)
                asset.replace(dest/asset.name)
            outputs.append(dict(key=key,take=take,first=first,entry=entry,last=last,rate=rate))
        print(f"EMM take {take+1}/{clips}",flush=True)
    ((dest if args.output else folder) / 'player-clips.json').write_text(json.dumps(outputs,separators=(",",":")))


if __name__ == "__main__":
    main()
