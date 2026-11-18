# Unity air-jump direction impulse with the keyboard composite (Digital): W+D gives Axes (1,1), so the launch speed is
# impulse * |(1,1)| = 1.41 x max(8, |v|) (ApplyJump.cs ApplyDirectionChangeImpulse), then air MoveTowards to the clamped
# target (MaxAirAcceleration 20) and quadratic drag AirDrag*JumpVelocityDrag = 0.2 (ApplyHorizontalAirDrag.cs).
# Ours (horizontal.ts airLaunch): normalized keys, launch speed max(8, |v|). Prints speed and distance over 0.6 s.
import math
H = 0.02
def run(v0, limit, steps=30):
    v = v0; d = 0.0; seq = []
    for i in range(steps):
        # MoveTowards target magnitude `limit` along the same direction (keys unchanged)
        dv = limit - v; v += max(-20 * H, min(20 * H, dv))
        v += -0.2 * v * v * H
        d += v * H; seq.append(v)
    return d, seq
for gait, limit, vcur in (('jog', 8.0, 8.0), ('run', 10.0, 10.0)):
    imp = max(8.0, vcur)
    du, su = run(imp * math.sqrt(2), limit)
    do, so = run(imp, limit)
    print(f'{gait}: launch unity diag {imp*math.sqrt(2):.1f} m/s vs ours {imp:.1f}; speed after 0.1 s {su[4]:.1f} vs {so[4]:.1f}; distance in 0.6 s {du:.2f} vs {do:.2f} m (+{du-do:.2f})')
