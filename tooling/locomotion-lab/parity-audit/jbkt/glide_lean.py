# Glide lean: our procedural tilt (index.ts applyMovement: turn rate of the facing, smoothed 0.2 s; target
# clamp(rate / glideLeanRate 30 deg/s) * 20 deg; eased with 0.3 s) vs Unity GlideBlend (AnimationStatesLogic.cs:
# clamp(dot(v_hat, avatar right) / cos(90-30)) eased with 1-exp(-3 dt)), both on the recorded glide course.
# Facing for both = the course lagged by Unity's Lerp(RotationSpeed 10 * dt) (the glide-facing v2 law: 0.1 s to the
# course, max 1040 deg/s), so the comparison isolates the lean law. Output: lean as a fraction of full (-1..1).
# Usage: python -I glide_lean.py <play.jsonl> [rate_for_full_ours=30]
import json, sys, math
f = sys.argv[1]; full_rate = float(sys.argv[2]) if len(sys.argv) > 2 else 30.0
fr = [d for d in (json.loads(l) for l in open(f, encoding='utf-8')) if d.get('type') == 'frame']
def wrap(a): return (a + 180) % 360 - 180
glides = []; cur = []
for d in fr:
    g = d.get('extra', {}).get('locomotion', {}).get('glide')
    if g == 'gliding': cur.append(d)
    elif cur: glides.append(cur); cur = []
if cur: glides.append(cur)
allo, allu, rates = [], [], []
for gl in glides:
    if len(gl) < 30: continue
    face = None; prev_face = None; rate_s = 0.0; tilt = 0.0; ub = 0.0
    oo, uu = [], []
    for d in gl:
        dt = max(d['dt'], 1e-3)
        v = d['vel']; sp = math.hypot(v[0], v[2])
        if sp < 0.5: continue
        course = math.degrees(math.atan2(v[0], v[2]))
        if face is None: face = course; prev_face = face
        delta = wrap(course - face)
        step = delta * min(1.0, dt / 0.1)
        step = max(-1040 * dt, min(1040 * dt, step))
        face = wrap(face + step)
        # ours
        tr = wrap(face - prev_face) / dt; prev_face = face
        rate_s += (tr - rate_s) * (1 - math.exp(-dt / 0.2))
        rates.append(abs(rate_s))
        target = max(-1, min(1, rate_s / full_rate))
        tilt += (target - tilt) * (1 - math.exp(-dt / 0.3))
        # unity: dot(v_hat, right) = sin(course - face)
        c = math.sin(math.radians(wrap(course - face))) / math.cos(math.radians(60))
        c = max(-1, min(1, c))
        ub += (c - ub) * (1 - math.exp(-3 * dt))
        oo.append(tilt); uu.append(ub)
    allo += oo; allu += uu
    n = len(oo)
    if n:
        print(f"glide t {gl[0]['t']:.2f}-{gl[-1]['t']:.2f}: frames {n}; |lean| mean ours {sum(map(abs,oo))/n:.2f} unity {sum(map(abs,uu))/n:.2f}; "
              f">=0.9 ours {sum(abs(x)>=0.9 for x in oo)/n:.0%} unity {sum(abs(x)>=0.9 for x in uu)/n:.0%}")
n = len(allo)
rates.sort()
pct = lambda p: rates[min(len(rates)-1, int(p*len(rates)))]
print(f"ALL {f}: frames {n}; facing turn rate p50 {pct(.5):.0f} p90 {pct(.9):.0f} deg/s; |lean| mean ours {sum(map(abs,allo))/n:.2f} unity {sum(map(abs,allu))/n:.2f}; "
      f">=0.9 ours {sum(abs(x)>=0.9 for x in allo)/n:.0%} unity {sum(abs(x)>=0.9 for x in allu)/n:.0%}; <0.3 ours {sum(abs(x)<0.3 for x in allo)/n:.0%} unity {sum(abs(x)<0.3 for x in allu)/n:.0%}")
