"""Offline converter: text-serialized AnimationClip (.anim) -> GLB animation clip on the avatar rig.

Usage:
  uv run --no-project --with numpy --with pyyaml python -I convert.py \
      --src <Animations dir> --template <skeleton glb> --out <dir> [--keep-helpers] [CLIP ...]

CLIP is a clip file stem (e.g. Double_Jump_Base). Without CLIPs the T13 set is converted.

What it does
- Parses the runtime curves of each clip (animclip.py) and samples them at the clip's sample
  rate (60 Hz), from m_StartTime to m_StopTime inclusive, so the GLB duration equals the source.
- Converts handedness by mirroring X: translation (x, y, z) -> (-x, y, z), rotation
  (x, y, z, w) -> (x, -y, -z, w), scale unchanged. Rotations are normalized and kept on one
  hemisphere between samples (LINEAR = slerp in glTF).
- Takes the node hierarchy and rest pose from the template GLB (the avatar rig: Armature
  root with its axis/unit transform, Avatar_* bones). Curves bind by path below the animated
  root ("Armature/Avatar_Hips/..."), which is the same path the engine builds its animation
  target ids from, so tracks land on the avatar skeleton by name.
- Root motion: none is extracted. Hips translation (including horizontal) stays a bone track,
  as the reference animator plays these clips with root motion off.
- Rig helper bones (CTRL_*, MCH_*) present in some clips are dropped unless --keep-helpers;
  they do not exist on the avatar skeleton.
- Constant channels are stored with two keys (start, stop).
- Between frames the source curve is cubic; where linear (slerp) playback of the 60 Hz samples
  departs from it by more than --tol-deg / --tol-pos, midpoints are added (up to 8 per frame).
"""
import argparse
import hashlib
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import animclip  # noqa: E402
import glbio  # noqa: E402

T13_CLIPS = [
    "Hard_Landing_Enter", "Hard_Landing_Loop", "Hard_Landing_Exit",
    "turn_left", "turn_right",
    "Double_Jump_Base", "Double_Jump_Jog", "Double_Jump_Run",
]
GENERATOR = "dcl-one anim-converter 1"


def mirror_pos(v):
    return v * np.array([-1.0, 1.0, 1.0])


def mirror_rot(q):
    return q * np.array([1.0, -1.0, -1.0, 1.0])


def continuous(q):
    q = q / np.linalg.norm(q, axis=1, keepdims=True)
    for i in range(1, len(q)):
        if np.dot(q[i - 1], q[i]) < 0:
            q[i] = -q[i]
    return q


def _lin(times, vals, ts, rot):
    tr = (times, vals, "LINEAR")
    out = glbio.sample(tr, ts)
    return out


def _err(a, b, rot):
    if rot:
        a = a / np.linalg.norm(a, axis=1, keepdims=True)
        b = b / np.linalg.norm(b, axis=1, keepdims=True)
        d = np.clip(np.abs(np.sum(a * b, axis=1)), 0, 1)
        return np.degrees(2 * np.arccos(d))
    return np.linalg.norm(a - b, axis=1)


def refine(curve, times, fix, rot, tol, max_depth):
    """Insert midpoints where linear (slerp) playback between samples departs from the source
    Hermite curve by more than tol (degrees for rotation, source units for translation/scale).
    The 60 Hz frame times are always kept."""
    def ev(ts):
        v = curve.eval(ts)
        if fix is not None:
            v = fix(v)
        if rot:
            v = v / np.linalg.norm(v, axis=1, keepdims=True)
        return v

    ts = np.array(times, dtype=np.float64)
    for _ in range(max_depth):
        v = continuous(ev(ts)) if rot else ev(ts)
        # probe each interval at 1/4, 1/2, 3/4
        probes = (ts[:-1, None] + (ts[1:] - ts[:-1])[:, None] * np.array([0.25, 0.5, 0.75])).reshape(-1)
        e = _err(_lin(ts, v, probes, rot), ev(probes), rot).reshape(-1, 3).max(axis=1)
        bad = np.nonzero(e > tol)[0]
        if len(bad) == 0:
            break
        ts = np.sort(np.concatenate([ts, (ts[bad] + ts[bad + 1]) / 2]))
    v = continuous(ev(ts)) if rot else ev(ts)
    return ts, v


def is_helper(path):
    leaf = path.rsplit("/", 1)[-1]
    return not leaf.startswith("Avatar_")


def convert(clip_path, template_path, out_path, keep_helpers=False, tol_deg=0.25, tol_pos=0.02,
            max_depth=3):
    clip = animclip.Clip(clip_path)
    if clip.legacy:
        raise ValueError(f"{clip_path}: legacy clip")
    if clip.has_root or clip.has_motion_floats:
        raise ValueError(f"{clip_path}: root motion curves present; not handled")
    tj, _ = glbio.read(template_path)
    tpaths = glbio.node_paths(tj)
    by_path = {p: i for i, p in tpaths.items()}

    paths = [p for p in clip.paths() if keep_helpers or not is_helper(p)]
    dropped = [p for p in clip.paths() if p not in paths]
    missing = [p for p in paths if p not in by_path]
    if missing:
        raise ValueError(f"{clip_path}: {len(missing)} curve paths not in template, e.g. {missing[:3]}")

    # keep animated nodes and their ancestors
    parent = {}
    for i, n in enumerate(tj["nodes"]):
        for c in n.get("children", []):
            parent[c] = i
    keep = set()
    for p in paths:
        i = by_path[p]
        while i is not None and i not in keep:
            keep.add(i)
            i = parent.get(i)
    roots = [r for r in tj["scenes"][tj.get("scene", 0)]["nodes"] if r in keep]
    order = sorted(keep)
    remap = {old: new for new, old in enumerate(order)}
    nodes = []
    for old in order:
        n = tj["nodes"][old]
        nn = {"name": n["name"]}
        for k in ("translation", "rotation", "scale", "matrix"):
            if k in n:
                nn[k] = n[k]
        ch = [remap[c] for c in n.get("children", []) if c in keep]
        if ch:
            nn["children"] = ch
        nodes.append(nn)

    times = clip.frame_times() - clip.start
    duration = float(times[-1])
    chunks, views, accessors = [], [], []
    offset = [0]

    def add(arr, typ, minmax=False):
        a = np.ascontiguousarray(arr, dtype=np.float32)
        raw = a.tobytes()
        views.append({"buffer": 0, "byteOffset": offset[0], "byteLength": len(raw)})
        chunks.append(raw)
        offset[0] += len(raw)
        acc = {"bufferView": len(views) - 1, "componentType": 5126, "count": int(a.shape[0]), "type": typ}
        if minmax:
            flat = a.reshape(a.shape[0], -1)
            acc["min"] = [float(x) for x in flat.min(axis=0)]
            acc["max"] = [float(x) for x in flat.max(axis=0)]
        accessors.append(acc)
        return len(accessors) - 1

    inputs = {}

    def time_acc(ts):
        key = np.asarray(ts - clip.start, dtype=np.float32).tobytes()
        if key not in inputs:
            inputs[key] = add((ts - clip.start).reshape(-1, 1), "SCALAR", True)
        return inputs[key]

    frame_times = clip.frame_times()
    samplers, channels = [], []
    stats = {"constant_channels": 0, "channels": 0, "refined_channels": 0, "max_keys": 0}
    for p in paths:
        node = remap[by_path[p]]
        for kind, curves, typ, fix in (("translation", clip.pos, "VEC3", mirror_pos),
                                       ("rotation", clip.rot, "VEC4", mirror_rot),
                                       ("scale", clip.scl, "VEC3", None)):
            if p not in curves:
                continue
            rot = kind == "rotation"
            ts, v = refine(curves[p], frame_times, fix, rot, tol_deg if rot else tol_pos, max_depth)
            stats["channels"] += 1
            if np.max(np.abs(v - v[0])) < 1e-6:
                stats["constant_channels"] += 1
                inp, out = time_acc(np.array([clip.start, clip.stop])), add(np.stack([v[0], v[0]]), typ)
            else:
                if len(ts) > len(frame_times):
                    stats["refined_channels"] += 1
                stats["max_keys"] = max(stats["max_keys"], len(ts))
                inp, out = time_acc(ts), add(v, typ)
            samplers.append({"input": inp, "output": out, "interpolation": "LINEAR"})
            channels.append({"sampler": len(samplers) - 1, "target": {"node": node, "path": kind}})

    src_bytes = open(clip_path, "rb").read()
    gltf = {
        "asset": {"version": "2.0", "generator": GENERATOR},
        "scene": 0,
        "scenes": [{"name": "Scene", "nodes": [remap[r] for r in roots]}],
        "nodes": nodes,
        "animations": [{
            "name": clip.name,
            "channels": channels,
            "samplers": samplers,
            "extras": {
                "source": os.path.basename(clip_path),
                "sourceSha256": hashlib.sha256(src_bytes).hexdigest(),
                "loop": clip.loop,
                "sampleRate": clip.sample_rate,
            },
        }],
        "accessors": accessors,
        "bufferViews": views,
    }
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    glbio.write(out_path, gltf, chunks)
    return {
        "clip": clip.name, "out": out_path, "duration": duration, "frames": len(times),
        "loop": clip.loop, "bones": len(paths), "dropped_helpers": len(dropped),
        "nodes": len(nodes), "bytes": os.path.getsize(out_path), **stats,
        "max_step_jump": max((c.step_jumps() for d in (clip.rot, clip.pos, clip.scl) for k, c in d.items() if k in paths), default=0.0),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="directory with .anim files")
    ap.add_argument("--template", required=True, help="GLB with the avatar rig (Armature/Avatar_*)")
    ap.add_argument("--out", required=True)
    ap.add_argument("--keep-helpers", action="store_true")
    ap.add_argument("--tol-deg", type=float, default=0.25, help="rotation tolerance between samples")
    ap.add_argument("--tol-pos", type=float, default=0.02, help="translation/scale tolerance (source units, cm)")
    ap.add_argument("clips", nargs="*")
    a = ap.parse_args()
    for name in a.clips or T13_CLIPS:
        r = convert(os.path.join(a.src, name + ".anim"), a.template, os.path.join(a.out, name + ".glb"), a.keep_helpers, a.tol_deg, a.tol_pos)
        print("\t".join(f"{k}={v:.4f}" if isinstance(v, float) else f"{k}={v}" for k, v in r.items() if k != "out"))


if __name__ == "__main__":
    main()
