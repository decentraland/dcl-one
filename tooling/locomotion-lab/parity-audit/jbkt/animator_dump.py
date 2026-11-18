# Dump a Unity AnimatorController (.controller YAML): states (motion, speed), blend trees, transitions
# (conditions, duration, exit time). Usage: python -I animator_dump.py <controller> <assets_root>
import re, sys, os, collections
path, root = sys.argv[1], sys.argv[2]
txt = open(path, encoding='utf-8').read()
docs = {}
for m in re.finditer(r'--- !u!(\d+) &(-?\d+)[^\n]*\n(.*?)(?=\n--- !u!|\Z)', txt, re.S):
    docs[m.group(2)] = (m.group(1), m.group(3))
# guid -> asset name
guid2name = {}
needed = set(re.findall(r'guid: ([0-9a-f]{32})', txt))
for dp, dn, fn in os.walk(root):
    for f in fn:
        if f.endswith('.meta'):
            p = os.path.join(dp, f)
            try:
                with open(p, encoding='utf-8', errors='ignore') as h:
                    head = h.read(300)
            except Exception:
                continue
            g = re.search(r'guid: ([0-9a-f]{32})', head)
            if g and g.group(1) in needed:
                guid2name[g.group(1)] = f[:-5]
def field(body, name):
    m = re.search(r'\n\s*' + name + r': ([^\n]*)', '\n' + body)
    return m.group(1).strip() if m else None
def motion(body):
    m = re.search(r'm_Motion: \{fileID: (-?\d+)(?:, guid: ([0-9a-f]+))?', body)
    if not m: return None
    if m.group(2): return guid2name.get(m.group(2), m.group(2)) + ('#' + m.group(1) if m.group(1) not in ('7400000',) else '')
    return 'local:' + m.group(1)
def name(fid):
    d = docs.get(fid)
    return field(d[1], 'm_Name') if d else fid
params = re.findall(r'm_Name: (\w+)\n\s*m_Type: (\d+)\n\s*m_DefaultFloat: ([^\n]+)\n\s*m_DefaultInt: ([^\n]+)\n\s*m_DefaultBool: ([^\n]+)', txt)
print('PARAMETERS:', ', '.join(p[0] for p in params))
for fid, (cls, body) in docs.items():
    if cls == '1102':  # AnimatorState
        print(f"\nSTATE {field(body,'m_Name')}: motion={motion(body)} speed={field(body,'m_Speed')} speedParam={field(body,'m_SpeedParameter')}({field(body,'m_SpeedParameterActive')}) mirror={field(body,'m_Mirror')} cycleOffset={field(body,'m_CycleOffset')}")
        for t in re.findall(r'- \{fileID: (-?\d+)\}', body.split('m_Transitions:')[1].split('m_StateMachineBehaviours')[0] if 'm_Transitions:' in body else ''):
            tb = docs.get(t, ('', ''))[1]
            conds = re.findall(r'm_ConditionMode: (\d+)\n\s*m_ConditionEvent: (\w+)\n\s*m_EventTreshold: ([^\n]+)', tb)
            modes = {'1':'If','2':'IfNot','3':'>','4':'<','6':'==','7':'!='}
            cs = ' & '.join(f"{e}{'' if modes.get(c) in ('If',) else ' ' + modes.get(c,c) + (' ' + th if modes.get(c) not in ('If','IfNot') else '')}" for c, e, th in conds)
            dst = re.search(r'm_DstState: \{fileID: (-?\d+)\}', tb); dst = name(dst.group(1)) if dst and dst.group(1) != '0' else ('EXIT' if field(tb,'m_IsExit')=='1' else '?')
            print(f"   -> {dst}: [{cs}] dur={field(tb,'m_TransitionDuration')} fixed={field(tb,'m_HasFixedDuration')} exit={field(tb,'m_ExitTime') if field(tb,'m_HasExitTime')=='1' else '-'} offset={field(tb,'m_TransitionOffset')} interrupt={field(tb,'m_InterruptionSource')}")
    elif cls == '206':  # BlendTree
        kids = re.findall(r'm_Motion: \{fileID: (-?\d+)(?:, guid: ([0-9a-f]+))?[^\n]*\n\s*m_Threshold: ([^\n]+)\n\s*m_Position: \{x: ([^,]+), y: ([^}]+)\}\n\s*m_TimeScale: ([^\n]+)', body)
        print(f"\nBLENDTREE {field(body,'m_Name')}: param={field(body,'m_BlendParameter')} paramY={field(body,'m_BlendParameterY')} type={field(body,'m_BlendType')}")
        for f_, g, th, px, py, ts in kids:
            print(f"   {guid2name.get(g, 'local:'+f_) if g else 'local:'+f_}  thr={th} pos=({px},{py}) timeScale={ts}")
    elif cls == '1101' and False:
        pass
# AnyState transitions live in the state machine (1107)
for fid, (cls, body) in docs.items():
    if cls == '1107':
        any_ = body.split('m_AnyStateTransitions:')[1].split('m_EntryTransitions')[0] if 'm_AnyStateTransitions:' in body else ''
        ids = re.findall(r'- \{fileID: (-?\d+)\}', any_)
        if ids: print(f"\nANYSTATE in {field(body,'m_Name')}:")
        for t in ids:
            tb = docs.get(t, ('', ''))[1]
            conds = re.findall(r'm_ConditionMode: (\d+)\n\s*m_ConditionEvent: (\w+)\n\s*m_EventTreshold: ([^\n]+)', tb)
            modes = {'1':'If','2':'IfNot','3':'>','4':'<','6':'==','7':'!='}
            cs = ' & '.join(f"{e} {modes.get(c,c)} {th}" for c, e, th in conds)
            dst = re.search(r'm_DstState: \{fileID: (-?\d+)\}', tb)
            print(f"   -> {name(dst.group(1)) if dst else '?'}: [{cs}] dur={field(tb,'m_TransitionDuration')} exit={field(tb,'m_ExitTime') if field(tb,'m_HasExitTime')=='1' else '-'}")
