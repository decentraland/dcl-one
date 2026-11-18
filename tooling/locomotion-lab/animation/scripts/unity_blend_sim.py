"""Simulate Unity's MovementBlend (AnimationMovementBlendLogic.CalculateBlendValue) for simple
step-input scenarios at 60 fps. Velocity ramps at ACCEL (approx. Unity 20-25 m/s^2), stops in one frame.
Reports time to 90% of target, frames inside the Jog_Stop band (0.9, 1), and the blend-tree cycle length."""
import math
SPEED = {1: 1.5, 2: 8.0, 3: 10.0}
LIMIT = {1: 1.5, 2: 8.0, 3: 10.0}
DUR = [2.0, 1.0, 0.6667, 0.5333]  # Idle, Walk, Jog, Run
K = 5.0; ACCEL = 22.5; DT = 1 / 60

def step(b, kind, v):
    target = min(1, v / LIMIT[kind]) * kind if kind else 0
    rate = max(abs(b - target) * K, K)
    d = target - b
    b = target if abs(d) <= rate * DT else b + math.copysign(rate * DT, d)
    return 0 if abs(b) < 0.01 else b

def run(name, segs):
    b, v, t, kind_prev = 0.0, 0.0, 0.0, 0
    for kind, dur in segs:
        start_b = b; t0 = t; band = 0; t90 = None
        target_v = SPEED.get(kind, 0)
        while t < t0 + dur - 1e-9:
            if kind == 0: v = 0
            else: v = min(target_v, v + ACCEL * DT) if v < target_v else max(target_v, v - ACCEL * DT)
            b = step(b, kind if kind else kind_prev, v)
            t += DT
            if 0.9 < b < 1: band += 1
            goal = kind
            if t90 is None and abs(b - goal) <= 0.1 * max(abs(goal - start_b), 1e-6): t90 = t - t0
        kind_prev = kind or kind_prev
        print(f"{name}: kind {kind} from blend {start_b:.2f}: t90={t90 and round(t90,3)} s, end blend {b:.2f}, Jog_Stop-band frames {band}")

run("walk start/stop", [(1, 1.5), (0, 1.0)])
run("jog start/stop", [(2, 2.0), (0, 1.0)])
run("run start/stop", [(3, 2.0), (0, 1.0)])
run("walk->jog->run", [(1, 1.5), (2, 1.5), (3, 1.5)])
for b in [1, 1.5, 2, 2.5, 3]:
    i = int(math.floor(b)); f = b - i
    w = [0]*4; w[min(i,3)] += 1 - f
    if i < 3: w[i+1] += f
    T = sum(wi*d for wi, d in zip(w, DUR))
    print(f"blend {b}: cycle {T:.3f} s ({1/T:.2f} cycles/s)")
