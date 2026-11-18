"""Validate converted GLBs.

Usage:
  uv run --no-project --with numpy --with pyyaml python -I validate.py \
      --src <Animations dir> --scene <scene animations dir> --engine <engine animations dir> \
      --t13 <dir> --identity <dir>

Checks
1. Structure: one animation named as the source clip; duration equals m_StopTime; every channel
   targets a node whose path exists in the engine's built-in avatar clip (idle.glb) and in the
   scene's Walk.glb; all 62 Avatar_* bones are covered; Armature root transform equals the
   references'.
2. Fidelity: GLB sampled at every 60 Hz frame and every half frame vs the source curves
   evaluated directly (mirrored, normalized). Reports max rotation angle and translation error.
3. Identity (T2 test): converted Walk/Jog/Run/Idle/Jog_Stop vs the scene GLBs, at the scene
   GLB's own key times, all 62 bones; plus hips/spine at 4 moments.
4. Informative: new Double_Jump_* vs the scene's DoubleJump_*2.glb.
"""
import argparse
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import animclip  # noqa: E402
import glbio  # noqa: E402
from convert import mirror_pos, mirror_rot  # noqa: E402

TOL_DEG, TOL_CM = 0.5, 0.05
# Known source difference: the scene's Jog_Stop.glb differs from the reference Jog_Stop.anim on
# these bones only (first two and last seven 30 Hz keys); every other bone matches exactly.
IDENTITY_KNOWN = {"Jog_Stop": {"Avatar_Head", "Avatar_Neck", "Avatar_Spine1", "Avatar_Spine2"}}
# identity clips whose scene file name differs from the source stem
IDENTITY_SCENE = {"Double_Jump_Base_Right": "DoubleJump_Base_Right.glb", "Double_Jump_Jog_Right": "DoubleJump_Jog_Right.glb",
                  "Double_Jump_Run_Right": "DoubleJump_Run_Right.glb"}
SCENE_NAME = {"Double_Jump_Base": "DoubleJump_Base2.glb", "Double_Jump_Jog": "DoubleJump_Jog2.glb",
              "Double_Jump_Run": "DoubleJump_Run2.glb"}


def qangle(a, b):
    a = a / np.linalg.norm(a, axis=-1, keepdims=True)
    b = b / np.linalg.norm(b, axis=-1, keepdims=True)
    d = np.clip(np.abs(np.sum(a * b, axis=-1)), 0, 1)
    return np.degrees(2 * np.arccos(d))


def one_anim(path):
    anims, j = glbio.animations(path)
    assert len(anims) == 1, f"{path}: {len(anims)} animations"
    name, tracks = next(iter(anims.items()))
    return name, tracks, j


def armature(j):
    for n in j["nodes"]:
        if n.get("name") == "Armature":
            return np.array(n.get("rotation", [0, 0, 0, 1])), np.array(n.get("scale", [1, 1, 1])), np.array(n.get("translation", [0, 0, 0]))
    raise AssertionError("no Armature node")


def compare(tr_a, tr_b, times, bones):
    """Max rotation angle (deg) and translation distance over bones/times; worst bone."""
    worst_r, worst_t, wb_r, wb_t = 0.0, 0.0, "", ""
    for p in bones:
        if p not in tr_a or p not in tr_b:
            continue
        a, b = tr_a[p], tr_b[p]
        if "rotation" in a and "rotation" in b:
            e = float(np.max(qangle(glbio.sample(a["rotation"], times), glbio.sample(b["rotation"], times))))
            if e > worst_r:
                worst_r, wb_r = e, p.rsplit("/", 1)[-1]
        if "translation" in a and "translation" in b:
            e = float(np.max(np.linalg.norm(glbio.sample(a["translation"], times) - glbio.sample(b["translation"], times), axis=1)))
            if e > worst_t:
                worst_t, wb_t = e, p.rsplit("/", 1)[-1]
    return worst_r, wb_r, worst_t, wb_t


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--scene", required=True)
    ap.add_argument("--engine", required=True)
    ap.add_argument("--t13", required=True)
    ap.add_argument("--identity", required=True)
    a = ap.parse_args()

    _, _, ej = one_anim(os.path.join(a.engine, "idle.glb"))
    _, _, sj = one_anim(os.path.join(a.scene, "Walk.glb"))
    eng_paths = set(glbio.node_paths(ej).values())
    scene_paths = set(glbio.node_paths(sj).values())
    avatar_bones = sorted(p for p in eng_paths if p.rsplit("/", 1)[-1].startswith("Avatar_"))
    ref_arm = armature(ej)
    assert all(np.allclose(x, y, atol=1e-6) for x, y in zip(ref_arm, armature(sj))), "engine/scene Armature differ"
    fails = []

    print(f"## 1. Structure and 2. fidelity (GLB vs source curves at 8 points per 60 Hz frame; limits {TOL_DEG} deg, {TOL_CM} cm)")
    print("clip | anim name | duration GLB / source | bones on avatar rig | foreign targets | Armature | max rot err deg | max pos err cm")
    for d in (a.t13, a.identity):
        for f in sorted(os.listdir(d)):
            if not f.endswith(".glb"):
                continue
            stem = f[:-4]
            name, tracks, j = one_anim(os.path.join(d, f))
            clip = animclip.Clip(os.path.join(a.src, stem + ".anim"))
            dur = max(float(t[0][-1]) for tr in tracks.values() for t in tr.values())
            on_rig = [p for p in tracks if p in eng_paths and p in scene_paths]
            foreign = [p for p in tracks if p not in eng_paths]
            covered = set(avatar_bones) <= set(tracks)
            arm_ok = all(np.allclose(x, y, atol=1e-6) for x, y in zip(ref_arm, armature(j)))
            ft = clip.frame_times()
            ts = np.unique(np.concatenate([(ft[:-1, None] + (ft[1:] - ft[:-1])[:, None] * np.arange(8) / 8).reshape(-1), ft[-1:]]))
            er = et = 0.0
            for p, tr in tracks.items():
                if "rotation" in tr:
                    q = mirror_rot(clip.rot[p].eval(ts))
                    er = max(er, float(np.max(qangle(glbio.sample(tr["rotation"], ts), q))))
                if "translation" in tr:
                    v = mirror_pos(clip.pos[p].eval(ts))
                    et = max(et, float(np.max(np.linalg.norm(glbio.sample(tr["translation"], ts) - v, axis=1))))
            ok = (er <= TOL_DEG and et <= TOL_CM and name == clip.name and abs(dur - clip.stop) < 1e-6 and len(on_rig) == len(tracks)
                  and not foreign and covered and arm_ok)
            if not ok:
                fails.append(f)
            print(f"{stem} | {name} | {dur:.6f} / {clip.stop:.6f} | {len(on_rig)}/{len(avatar_bones)}{'' if covered else ' MISSING'} | {len(foreign)} | {'ok' if arm_ok else 'DIFF'} | {er:.3f} | {et:.4f}")

    print("\n## 3. Identity: converted vs scene GLB (at scene key times, 62 bones; limits 0.01 deg, 0.001 cm)")
    print("clip | scene keys | scene duration | max rot diff deg (bone) | max pos diff cm (bone)")
    for f in sorted(os.listdir(a.identity)):
        stem = f[:-4]
        _, tc, _ = one_anim(os.path.join(a.identity, f))
        _, ts_, _ = one_anim(os.path.join(a.scene, IDENTITY_SCENE.get(stem, f)))
        keys = next(iter(ts_["Armature/Avatar_Hips"].values()))[0]
        known = IDENTITY_KNOWN.get(stem, set())
        r, rb, t, tb = compare(tc, ts_, keys, [b for b in avatar_bones if b.rsplit("/", 1)[-1] not in known])
        if r > 0.01 or t > 0.001:
            fails.append("identity " + f)
        line = f"{stem} | {len(keys)} | {keys[-1]:.4f} | {r:.4f} ({rb}) | {t:.4f} ({tb})"
        if known:
            kr, kb, kt, _ = compare(tc, ts_, keys, [b for b in avatar_bones if b.rsplit("/", 1)[-1] in known])
            line += f" | known source difference on {sorted(known)}: up to {kr:.2f} deg ({kb}), {kt:.4f} cm"
        print(line)

    print("\n### Hips and spine at 4 moments (converted | scene), rotation xyzw, hips translation cm")
    for f in sorted(os.listdir(a.identity)):
        stem = f[:-4]
        _, tc, _ = one_anim(os.path.join(a.identity, f))
        _, ts_, _ = one_anim(os.path.join(a.scene, IDENTITY_SCENE.get(stem, f)))
        dur = next(iter(tc["Armature/Avatar_Hips"].values()))[0][-1]
        moments = [0.0, dur * 0.25, dur * 0.5, dur * 0.75]
        for bone in ("Armature/Avatar_Hips", "Armature/Avatar_Hips/Avatar_Spine"):
            ra = glbio.sample(tc[bone]["rotation"], moments)
            rs = glbio.sample(ts_[bone]["rotation"], moments)
            ang = qangle(ra, rs)
            line = f"{stem} {bone.rsplit('/', 1)[-1]}: rot diff deg at t=" + ", ".join(f"{m:.3f}:{x:.3f}" for m, x in zip(moments, ang))
            if bone.endswith("Hips"):
                pa = glbio.sample(tc[bone]["translation"], moments)
                ps = glbio.sample(ts_[bone]["translation"], moments)
                line += "; pos diff cm " + ", ".join(f"{x:.4f}" for x in np.linalg.norm(pa - ps, axis=1))
            print(line)

    print("\n## 4. Informative: new Double_Jump_* vs scene DoubleJump_*2.glb (over the shorter length, 60 Hz)")
    for stem, sf in SCENE_NAME.items():
        _, tc, _ = one_anim(os.path.join(a.t13, stem + ".glb"))
        _, ts_, _ = one_anim(os.path.join(a.scene, sf))
        dc = next(iter(tc["Armature/Avatar_Hips"].values()))[0][-1]
        ds = next(iter(ts_["Armature/Avatar_Hips"].values()))[0][-1]
        times = np.arange(0, min(dc, ds) + 1e-9, 1 / 60)
        r, rb, t, tb = compare(tc, ts_, times, avatar_bones)
        print(f"{stem}: new {dc:.4f} s vs scene {ds:.4f} s; max rot diff {r:.2f} deg ({rb}); max pos diff {t:.3f} cm ({tb})")

    print("\nRESULT:", "FAIL " + ", ".join(fails) if fails else "PASS")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
