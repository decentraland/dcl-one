"""Dump a Unity AnimatorController (.controller YAML) as readable text: parameters, layers,
state machines, states (motion, speed, multiplier params), blend trees, transitions.
Usage: python -I dump_controller.py <controller> [assets-root-for-guid-lookup]
"""
import os
import re
import sys

import yaml


def load(path):
    text = open(path, encoding="utf-8").read()
    docs = {}
    lines = {}
    parts = re.split(r"^--- !u!(\d+) &(-?\d+)[^\n]*\n", text, flags=re.M)
    # parts[0] is header; then triples
    offset_line = 1
    hdr = parts[0]
    offset_line += hdr.count("\n")
    for i in range(1, len(parts), 3):
        cls, fid, body = parts[i], parts[i + 1], parts[i + 2]
        lines[fid] = offset_line + 1  # line of first body line
        offset_line += 1 + body.count("\n")
        d = yaml.safe_load(body)
        key = next(iter(d))
        docs[fid] = (cls, key, d[key])
    return docs, lines


def guid_map(root):
    m = {}
    if not root:
        return m
    for dp, _, fs in os.walk(root):
        for f in fs:
            if f.endswith(".meta"):
                p = os.path.join(dp, f)
                try:
                    for ln in open(p, encoding="utf-8", errors="ignore"):
                        if ln.startswith("guid:"):
                            m[ln.split()[1]] = p[:-5]
                            break
                except OSError:
                    pass
    return m


def main():
    path = sys.argv[1]
    gm = guid_map(sys.argv[2] if len(sys.argv) > 2 else None)
    docs, lines = load(path)

    def name(ref):
        if not ref:
            return None
        fid = str(ref.get("fileID"))
        if fid == "0":
            return None
        if "guid" in ref:
            g = ref["guid"]
            p = gm.get(g, g)
            return f"{os.path.basename(p)}#{fid}"
        d = docs.get(fid)
        if not d:
            return f"?{fid}"
        return (d[2].get("m_Name") or d[1]) + (f"@L{lines[fid]}" if d[1] == "BlendTree" else "")

    ctrl = [d for d in docs.values() if d[1] == "AnimatorController"][0][2]
    print("== Parameters")
    types = {1: "float", 3: "int", 4: "bool", 9: "trigger"}
    for p in ctrl["m_AnimatorParameters"]:
        print(f"  {p['m_Name']}: {types.get(p['m_Type'], p['m_Type'])} default f={p['m_DefaultFloat']} i={p['m_DefaultInt']} b={p['m_DefaultBool']}")
    print("== Layers")
    for i, l in enumerate(ctrl["m_AnimatorLayers"]):
        print(f"  [{i}] {l['m_Name']} sm={name(l['m_StateMachine'])} mask={name(l.get('m_Mask'))} blending={'additive' if l['m_BlendingMode']==1 else 'override'} weight={l['m_DefaultWeight']} ikpass={l['m_IKPass']} synced={l['m_SyncedLayerIndex']}")

    conds = {1: "If", 2: "IfNot", 3: "Greater", 4: "Less", 6: "Equals", 7: "NotEqual"}

    def trans(t, tid):
        cs = ", ".join(
            f"{c['m_ConditionEvent']} {conds.get(c['m_ConditionMode'], c['m_ConditionMode'])}"
            + ("" if c["m_ConditionMode"] in (1, 2) else f" {c['m_EventTreshold']}")
            for c in (t.get("m_Conditions") or [])
        )
        dst = name(t.get("m_DstState")) or name(t.get("m_DstStateMachine")) or ("EXIT" if t.get("m_IsExit") else None)
        extra = []
        if "m_TransitionDuration" in t:
            extra.append(f"dur={t['m_TransitionDuration']}{'s' if t.get('m_HasFixedDuration') else 'n'}")
            extra.append(f"exit={t['m_ExitTime'] if t.get('m_HasExitTime') else '-'}")
            extra.append(f"off={t['m_TransitionOffset']}")
            if t.get("m_InterruptionSource"):
                extra.append(f"intr={t['m_InterruptionSource']}")
            if not t.get("m_CanTransitionToSelf", 1):
                extra.append("noself")
        return f"-> {dst} [{cs}] {' '.join(extra)} (L{lines[tid]})"

    for fid, (cls, key, d) in docs.items():
        if key != "AnimatorStateMachine":
            continue
        print(f"\n== StateMachine {d['m_Name']} (L{lines[fid]}) default={name(d.get('m_DefaultState'))}")
        for s in d.get("m_ChildStateMachines") or []:
            print(f"  sub-sm: {name(s['m_StateMachine'])}")
        for t in d.get("m_AnyStateTransitions") or []:
            tid = str(t["fileID"])
            print(f"  ANY {trans(docs[tid][2], tid)}")
        for t in d.get("m_EntryTransitions") or []:
            tid = str(t["fileID"])
            print(f"  ENTRY {trans(docs[tid][2], tid)}")
        for s in d.get("m_ChildStates") or []:
            sid = str(s["m_State"]["fileID"])
            st = docs[sid][2]
            mult = f" speedParam={st['m_SpeedParameter']}" if st.get("m_SpeedParameterActive") else ""
            tp = f" timeParam={st['m_TimeParameter']}" if st.get("m_TimeParameterActive") else ""
            mirror = f" mirrorParam={st['m_MirrorParameter']}" if st.get("m_MirrorParameterActive") else (" mirror" if st.get("m_Mirror") else "")
            print(f"  STATE {st['m_Name']} (L{lines[sid]}) motion={name(st.get('m_Motion'))} speed={st['m_Speed']}{mult}{tp}{mirror} cycleOff={st.get('m_CycleOffset')} tag={st.get('m_Tag')!r} wd={st.get('m_WriteDefaultValues')}")
            for t in st.get("m_Transitions") or []:
                tid = str(t["fileID"])
                print(f"     {trans(docs[tid][2], tid)}")
        for t in (d.get("m_StateMachineTransitions") or []):
            print(f"  SM-transitions: {t}")

    for fid, (cls, key, d) in docs.items():
        if key != "BlendTree":
            continue
        bt = {0: "1D", 1: "2D simple", 2: "2D freeform dir", 3: "2D freeform cart", 4: "direct"}
        print(f"\n== BlendTree {d['m_Name']} (L{lines[fid]}) type={bt.get(d['m_BlendType'])} param={d['m_BlendParameter']} paramY={d.get('m_BlendParameterY')} range=[{d['m_MinThreshold']},{d['m_MaxThreshold']}] auto={d['m_UseAutomaticThresholds']} norm={d.get('m_NormalizedBlendValues')}")
        for c in d["m_Childs"]:
            print(f"   child {name(c['m_Motion'])} thr={c['m_Threshold']} pos={c.get('m_Position')} timeScale={c['m_TimeScale']} cycleOff={c['m_CycleOffset']} mirror={c['m_Mirror']} directParam={c.get('m_DirectBlendParameter')}")


main()
