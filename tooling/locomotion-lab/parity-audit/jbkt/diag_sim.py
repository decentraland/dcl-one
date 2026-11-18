# Offline: ground move model, Unity keyboard (2DVector mode=Digital: W+D = (1,1), vector clamped to the gait speed)
# vs ours (movement-scene horizontal.ts: key direction normalized, W+D = (0.707, 0.707)).
# Both: per-axis MoveTowards at accel (weight saturated -> MaxAcceleration 25), released axis to 0 at once
# (StopTimeSec 0 / HORIZONTAL_DAMP_TIME_GROUND 0), sign flip keeps magnitude, ground velocity = clamped target.
# 50 Hz fixed step. Prints speed and heading over time after a key change from a steady state.
import math
H = 0.02; ACC = 25.0
def run(law, limit, seq, T=0.6):
    ax = az = 0.0
    out = []
    t = 0.0
    for (keys, dur) in seq:
        n = round(dur / H)
        for _ in range(n):
            x, z = keys
            if law == 'ours' and (x or z):
                l = math.hypot(x, z); x, z = x / l, z / l
            xt, zt = limit * x, limit * z
            if x: ax = math.copysign(abs(ax), xt) if xt else ax; ax = ax + max(-ACC*H, min(ACC*H, xt - ax))
            else: ax = 0.0
            if z: az = math.copysign(abs(az), zt) if zt else az; az = az + max(-ACC*H, min(ACC*H, zt - az))
            else: az = 0.0
            vx, vz = ax, az
            s = math.hypot(vx, vz)
            if s > limit: vx, vz = vx * limit / s, vz * limit / s
            t += H
            out.append((t, math.hypot(vx, vz), math.degrees(math.atan2(vx, vz))))
    return out
def summary(name, limit, seq, settle):
    print(f'== {name} (limit {limit} m/s)')
    for law in ('unity', 'ours'):
        o = [p for p in run(law, limit, seq) if p[0] > settle + 1e-9]
        vmin = min(p[1] for p in o[:20]); tmin = next(p[0] for p in o if p[1] == vmin) - settle
        h_end = o[-1][2]
        t90 = next((p[0]-settle for p in o if abs(p[2]-o[0][2]) >= 0.9*abs(h_end-o[0][2]) - 1e-6), None) if abs(h_end-o[0][2])>1 else 0
        trace = ' '.join(f'{p[1]:.2f}/{p[2]:.0f}' for p in o[:16:2])
        print(f'  {law:5s}: min speed {vmin:5.2f} ({100*(1-vmin/limit):4.1f}% dip) at +{tmin:.2f}s; heading 90% at +{t90:.2f}s; speed/heading every 40 ms: {trace}')
for limit in (8.0, 10.0):
    summary('W -> W+D', limit, [((0, 1), 1.0), ((1, 1), 0.6)], 1.0)
    summary('W+D -> W', limit, [((1, 1), 1.0), ((0, 1), 0.6)], 1.0)
    summary('W+D -> W+A (strafe swap)', limit, [((1, 1), 1.0), ((-1, 1), 0.6)], 1.0)
    summary('W+D -> D', limit, [((1, 1), 1.0), ((1, 0), 0.6)], 1.0)
