"""Print clip durations: Unity .anim (m_StopTime, m_SampleRate, loop flags) and glTF .glb
(per animation: max sampler input, node count). Usage:
  python -I clip_durations.py anim <dir>
  python -I clip_durations.py glb <dir>
"""
import json
import os
import re
import struct
import sys


def anim(d):
    for f in sorted(os.listdir(d)):
        if not f.endswith(".anim"):
            continue
        t = open(os.path.join(d, f), encoding="utf-8", errors="ignore").read()
        g = lambda k: (re.search(rf"{k}: ([^\n]+)", t) or [None, "?"])[1]
        print(f"{f}\tstop={g('m_StopTime')}\trate={g('m_SampleRate')}\tloop={g('m_LoopTime')}\tlegacy={g('m_Legacy')}\tcurves={t.count('path:')}")


def glb(d):
    for f in sorted(os.listdir(d)):
        if not f.endswith(".glb"):
            continue
        b = open(os.path.join(d, f), "rb").read()
        n = struct.unpack_from("<I", b, 12)[0]
        j = json.loads(b[20:20 + n])
        out = []
        for a in j.get("animations", []):
            mx = 0.0
            for s in a["samplers"]:
                acc = j["accessors"][s["input"]]
                mx = max(mx, (acc.get("max") or [0])[0])
            out.append(f"{a.get('name')}={mx:.3f}s/{len(a['channels'])}ch")
        nodes = [nd.get("name", "") for nd in j.get("nodes", [])]
        rig = "Avatar_Hips" in nodes or any(x.lower() == "avatar_hips" for x in nodes)
        print(f"{f}\t{' '.join(out)}\tnodes={len(nodes)}\tavatar_rig={rig}\tgenerator={j.get('asset', {}).get('generator')}")


{"anim": anim, "glb": glb}[sys.argv[1]](sys.argv[2])
