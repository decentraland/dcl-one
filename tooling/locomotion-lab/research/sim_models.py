# /// script
# requires-python = ">=3.11"
# ///
"""Numerical model of horizontal locomotion: Unity Explorer vs movement-scene (Bevy).

Run: uv run tooling/locomotion-lab/research/sim_models.py

Unity (unity-explorer, Explorer/Assets/DCL/Character/CharacterMotion):
  - velocity in FixedUpdate (PhysicsSystemGroup), fixed dt 0.02 (TimeManager, AdaptivePhysics Mode=Manual
    leaves fixedDeltaTime alone); input read in Update (InputGroup) -> consumed by the NEXT frame's fixed steps;
  - position integrated per rendered frame (InterpolateCharacterSystem, PresentationSystemGroup) with frame dt;
  - per camera-relative axis: held -> sign flip + MoveTowards(target, accel*dt); released -> SmoothDamp(...,
    StopTimeSec=0) (effectively instant); accel = Lerp(20, 25, AccelCurve(weight)), weight MoveTowards 1/0.5s;
  - grounded: Velocity = ClampMagnitude(fwd*Z + right*X, speedLimit);
  - model yaw: LookDirection = velocity dir (while input), per frame Quaternion.Lerp(rot, target, 10*dt).
movement-scene (robtfm/movement-scene 72751a8, same logic as deployed org/zone builds):
  - per scene tick with tickTime = engine time since previous tick: v *= exp(-dt/0.75); |v| -= 30*dt;
    then along input axis: delta = min((target/0.25 + 30)*dt, max(0, target - v.axis));
  - yaw toward input dir: lerp perc=min(dt/0.1,1), rate cap 1040 deg/s;
  - engine (avatar_movement.rs apply_movement) holds the last reply's velocity for every frame until the
    next reply. Bevy ticks: P = frames between scene ticks, L = frames from tick dispatch to applied reply.
"""
import math

FIXED_DT = 0.02
EPS_STOP = 0.05  # m/s considered stopped

# ---------------------------------------------------------------- scenario helpers
def scenario(kind, mode):
    """Return input(t) -> (fwd, right, mode); switch at T_SWITCH."""
    T = T_SWITCH
    if kind == "start":
        return lambda t: (1, 0, mode)
    if kind == "stop":
        return lambda t: (1, 0, mode) if t < T - 1e-9 else (0, 0, mode)
    if kind == "rev180":
        return lambda t: (1, 0, mode) if t < T - 1e-9 else (-1, 0, mode)
    if kind == "turn90":
        return lambda t: (1, 0, mode) if t < T - 1e-9 else (0, 1, mode)
    raise ValueError(kind)


T_SWITCH = 2.0

# ---------------------------------------------------------------- Unity model
U = dict(walk=1.5, jog=8.0, run=10.0, acc=20.0, maxacc=25.0, acc_time=0.5, stop_time=0.0, rot_speed=10.0)


def unity_curve(w):
    # AccelerationCurve keys (time,value), all tangents 0: (0,0) (0.1,0) (0.9,1) (1,1)
    if w <= 0.1:
        return 0.0
    if w >= 0.9:
        return 1.0
    s = (w - 0.1) / 0.8
    return s * s * (3 - 2 * s)


def move_towards(cur, target, max_delta):
    if abs(target - cur) <= max_delta:
        return target
    return cur + math.copysign(max_delta, target - cur)


def smooth_damp(current, target, vel, smooth_time, dt):
    # UnityEngine.Mathf.SmoothDamp (maxSpeed = inf)
    smooth_time = max(0.0001, smooth_time)
    omega = 2.0 / smooth_time
    x = omega * dt
    exp = 1.0 / (1.0 + x + 0.48 * x * x + 0.235 * x * x * x)
    change = current - target
    original_to = target
    target = current - change
    temp = (vel + omega * change) * dt
    vel = (vel - omega * temp) * exp
    out = target + (change + temp) * exp
    if (original_to - current > 0.0) == (out > original_to):
        out = original_to
        vel = (out - original_to) / dt
    return out, vel


def quat_yaw(deg):
    r = math.radians(deg) / 2
    return (math.cos(r), math.sin(r))


def yaw_of_quat(q):
    return math.degrees(2 * math.atan2(q[1], q[0]))


def unity_run(inp, fps, duration=4.0, phase=0.0):
    dt = 1.0 / fps
    Z = X = Zd = Xd = 0.0
    w = 0.0
    vel = (0.0, 0.0)  # world x (east), z (north); camera yaw 0
    look = None
    rot = quat_yaw(0.0)
    pos = [0.0, 0.0]
    comp = (0, 0, "jog")  # MovementInputComponent written in Update
    time = 0.0
    fixed_time = -phase  # phase offset of the fixed-step grid
    frames = []
    for i in range(int(round(duration * fps)) + 1):
        t = i * dt
        if i > 0:
            time += dt
        # FixedUpdate steps due this frame (use last frame's input component)
        while fixed_time + FIXED_DT <= time + 1e-12:
            fixed_time += FIXED_DT
            fwd, right, mode = comp
            limit = U[mode] if (fwd or right) else U["walk"]
            y_axis, x_axis = limit * fwd, limit * right
            tw = 1.0 if (x_axis or y_axis) else 0.0
            w = move_towards(w, tw, FIXED_DT / U["acc_time"])
            acc = U["acc"] + (U["maxacc"] - U["acc"]) * unity_curve(w)
            if right:
                X = math.copysign(abs(X), x_axis)
                X = move_towards(X, x_axis, acc * FIXED_DT)
            else:
                X, Xd = smooth_damp(X, x_axis, Xd, U["stop_time"], FIXED_DT)
            if fwd:
                Z = math.copysign(abs(Z), y_axis)
                Z = move_towards(Z, y_axis, acc * FIXED_DT)
            else:
                Z, Zd = smooth_damp(Z, y_axis, Zd, U["stop_time"], FIXED_DT)
            vx, vz = X, Z
            m = math.hypot(vx, vz)
            if m > limit:
                vx, vz = vx * limit / m, vz * limit / m
            vel = (vx, vz)
            if fwd or right:
                if math.hypot(*vel) > 1e-9:
                    look = math.degrees(math.atan2(vel[0], vel[1]))
        # Update: read input
        comp = inp(t)
        # Presentation: integrate position, rotate
        if i > 0:
            pos[0] += vel[0] * dt
            pos[1] += vel[1] * dt
            if look is not None:
                q2 = quat_yaw(look)
                if rot[0] * q2[0] + rot[1] * q2[1] < 0:
                    q2 = (-q2[0], -q2[1])
                k = min(1.0, U["rot_speed"] * dt)
                q = (rot[0] + (q2[0] - rot[0]) * k, rot[1] + (q2[1] - rot[1]) * k)
                n = math.hypot(*q)
                rot = (q[0] / n, q[1] / n)
        frames.append((t, tuple(pos), yaw_of_quat(rot)))
    return frames


# ---------------------------------------------------------------- movement-scene model
M = dict(walk=2.5, jog=8.18, run=11.0, damp_tau=0.75, stop_decel=30.0, accel_time=0.25,
         turn_max=1040.0, turn_full=0.1)


def rel_deg(center, angle):
    return center + ((angle - center + 180) % 360 + 360) % 360 - 180


def ms_tick(v, yaw, inp_now, dt):
    vx, vz = v
    d = math.exp(-dt / M["damp_tau"])
    vx, vz = vx * d, vz * d
    s = math.hypot(vx, vz)
    if s > 0:
        ns = max(0.0, s - M["stop_decel"] * dt)
        vx, vz = vx * ns / s, vz * ns / s
    fwd, right, mode = inp_now
    ax, az = right, fwd
    n = math.hypot(ax, az)
    if n > 0:
        ax, az = ax / n, az / n
        target = M[mode]
        acc = target / M["accel_time"] + M["stop_decel"]
        along = vx * ax + vz * az
        delta = min(acc * dt, max(0.0, target - along))
        vx += ax * delta
        vz += az * delta
    if math.hypot(vx, vz) < 0.01:
        vx = vz = 0.0
    # orientation (SDK yaw: atan2(x, z))
    o = yaw
    if n > 0:
        tgt = math.degrees(math.atan2(ax, az))
    else:
        tgt = o
    if tgt != o:
        if abs(tgt - o) < 1:
            o = tgt
        else:
            o = rel_deg(tgt, o)
            perc = min(dt / M["turn_full"], 1)
            o = max(o - M["turn_max"] * dt, min(o + M["turn_max"] * dt, tgt * perc + o * (1 - perc)))
            o = rel_deg(180, o)
    return (vx, vz), o


def ms_run(inp, fps, duration=4.0, period=1, latency=0):
    """period P: scene dispatched every P frames; latency L: reply applied L frames after dispatch."""
    dt = 1.0 / fps
    v = (0.0, 0.0)          # scene-internal velocity
    applied_v = (0.0, 0.0)  # engine-held velocity
    yaw = 0.0
    applied_yaw = 0.0
    pending = []  # (apply_frame, v, yaw)
    pos = [0.0, 0.0]
    frames = []
    since = 0.0
    for i in range(int(round(duration * fps)) + 1):
        t = i * dt
        if i > 0:
            since += dt
        if i % period == 0:
            tick_dt = since if since > 0 else dt
            since = 0.0
            v, yaw = ms_tick(v, applied_yaw, inp(t), tick_dt)
            pending.append((i + latency, v, yaw))
        for p in [p for p in pending if p[0] == i]:
            applied_v, applied_yaw = p[1], p[2]
            pending.remove(p)
        if i > 0:
            pos[0] += applied_v[0] * dt
            pos[1] += applied_v[1] * dt
        frames.append((t, tuple(pos), applied_yaw))
    return frames


# ---------------------------------------------------------------- metrics
def speeds(frames):
    out = []
    for a, b in zip(frames, frames[1:]):
        dt = b[0] - a[0]
        out.append((b[0], (b[1][0] - a[1][0]) / dt, (b[1][1] - a[1][1]) / dt, b[2]))
    return out  # (t, vx, vz, yaw)


def m_start(frames, target):
    sp = speeds(frames)
    t90 = next((t for t, vx, vz, _ in sp if math.hypot(vx, vz) >= 0.9 * target - 1e-6), float("nan"))
    t100 = next((t for t, vx, vz, _ in sp if math.hypot(vx, vz) >= target - 1e-3), float("nan"))
    d05 = next(p for t, p, _ in frames if t >= 0.5 - 1e-9)[1]
    return t90, t100, d05


def before_switch(frames):
    # position at the end of the last frame that still saw the old input
    return [p for t, p, _ in frames if t < T_SWITCH - 1e-9][-1]


def m_stop(frames):
    sp = speeds(frames)
    p0 = before_switch(frames)
    t_stop = next((t for t, vx, vz, _ in sp if t >= T_SWITCH - 1e-9 and math.hypot(vx, vz) < EPS_STOP), float("nan"))
    dist = frames[-1][1][1] - p0[1]
    return t_stop - T_SWITCH, dist


def m_rev(frames, target):
    sp = [s for s in speeds(frames) if s[0] >= T_SWITCH - 1e-9]
    p0 = before_switch(frames)
    overshoot = max(p[1] for t, p, _ in frames if t >= T_SWITCH - 1e-9) - p0[1]
    t90 = next((t for t, vx, vz, _ in sp if -vz >= 0.9 * target - 1e-6), float("nan")) - T_SWITCH
    vmin = min(math.hypot(vx, vz) for t, vx, vz, _ in sp if t < T_SWITCH + 1.0)
    tyaw = next((t for t, vx, vz, y in sp if abs(rel_deg(180, y) - 180) < 10), float("nan")) - T_SWITCH
    return vmin, t90, overshoot, tyaw


def m_turn(frames, target):
    sp = [s for s in speeds(frames) if s[0] >= T_SWITCH - 1e-9]
    p0 = before_switch(frames)
    overshoot = frames[-1][1][1] - p0[1]
    t90 = next((t for t, vx, vz, _ in sp if vx >= 0.9 * target - 1e-6), float("nan")) - T_SWITCH
    vmin = min(math.hypot(vx, vz) for t, vx, vz, _ in sp if t < T_SWITCH + 1.0)
    tyaw = next((t for t, vx, vz, y in sp if abs(rel_deg(90, y) - 90) < 10), float("nan")) - T_SWITCH
    return vmin, t90, overshoot, tyaw


FPS = [30, 60, 144]
PHASES = [0.0, 0.0067, 0.0133]
BEVY_MODES = [(1, 0, "P1L0"), (2, 1, "P2L1")]


def fmt(x, d=2):
    return "nan" if x != x else f"{x:.{d}f}"


def rng(vals, d=2):
    lo, hi = min(vals), max(vals)
    return fmt(lo, d) if abs(hi - lo) < 10 ** -d else f"{fmt(lo, d)}..{fmt(hi, d)}"


def main():
    print("## start from rest -> t90 / t100 (s), distance at 0.5 s (m)\n")
    print("| mode | fps | Unity t90 | Unity t100 | Unity d@0.5 | MS P1L0 t90 | MS t100 | MS d@0.5 | MS P2L1 t90 |")
    print("|---|---|---|---|---|---|---|---|---|")
    for mode in ["walk", "jog", "run"]:
        for fps in FPS:
            us = [m_start(unity_run(scenario("start", mode), fps, 2.0, ph), U[mode]) for ph in PHASES]
            m0 = m_start(ms_run(scenario("start", mode), fps, 2.0), M[mode])
            m1 = m_start(ms_run(scenario("start", mode), fps, 2.0, 2, 1), M[mode])
            print(f"| {mode} | {fps} | {rng([u[0] for u in us])} | {rng([u[1] for u in us])} | {rng([u[2] for u in us])} "
                  f"| {fmt(m0[0])} | {fmt(m0[1])} | {fmt(m0[2])} | {fmt(m1[0])} |")

    print("\n## stop after 2 s hold: time to <0.05 m/s (s) and stopping distance (m) from the release frame\n")
    print("| mode | fps | Unity t | Unity dist | MS P1L0 t | MS P1L0 dist | MS P2L1 t | MS P2L1 dist |")
    print("|---|---|---|---|---|---|---|---|")
    for mode in ["walk", "jog", "run"]:
        for fps in FPS:
            us = [m_stop(unity_run(scenario("stop", mode), fps, 4.0, ph)) for ph in PHASES]
            m0 = m_stop(ms_run(scenario("stop", mode), fps, 4.0))
            m1 = m_stop(ms_run(scenario("stop", mode), fps, 4.0, 2, 1))
            print(f"| {mode} | {fps} | {rng([u[0] for u in us], 3)} | {rng([u[1] for u in us])} "
                  f"| {fmt(m0[0], 3)} | {fmt(m0[1])} | {fmt(m1[0], 3)} | {fmt(m1[1])} |")

    print("\n## 180 deg reversal W->S at jog: min speed (m/s), t to 90% back (s), overshoot (m), model yaw within 10 deg (s)\n")
    print("| fps | Unity vmin | Unity t90 | Unity over | Unity yaw | MS vmin | MS t90 | MS over | MS yaw | MS P2L1 t90 / over |")
    print("|---|---|---|---|---|---|---|---|---|---|")
    for fps in FPS:
        us = [m_rev(unity_run(scenario("rev180", "jog"), fps, 4.0, ph), U["jog"]) for ph in PHASES]
        m0 = m_rev(ms_run(scenario("rev180", "jog"), fps, 4.0), M["jog"])
        m1 = m_rev(ms_run(scenario("rev180", "jog"), fps, 4.0, 2, 1), M["jog"])
        print(f"| {fps} | {rng([u[0] for u in us])} | {rng([u[1] for u in us], 3)} | {rng([u[2] for u in us])} | {rng([u[3] for u in us], 3)} "
              f"| {fmt(m0[0])} | {fmt(m0[1], 3)} | {fmt(m0[2])} | {fmt(m0[3], 3)} | {fmt(m1[1], 3)} / {fmt(m1[2])} |")

    print("\n## 90 deg turn W->D at jog: min speed (m/s), t to 90% along +x (s), forward overshoot (m), model yaw within 10 deg (s)\n")
    print("| fps | Unity vmin | Unity t90 | Unity over | Unity yaw | MS vmin | MS t90 | MS over | MS yaw | MS P2L1 t90 / over |")
    print("|---|---|---|---|---|---|---|---|---|---|")
    for fps in FPS:
        us = [m_turn(unity_run(scenario("turn90", "jog"), fps, 4.0, ph), U["jog"]) for ph in PHASES]
        m0 = m_turn(ms_run(scenario("turn90", "jog"), fps, 4.0), M["jog"])
        m1 = m_turn(ms_run(scenario("turn90", "jog"), fps, 4.0, 2, 1), M["jog"])
        print(f"| {fps} | {rng([u[0] for u in us])} | {rng([u[1] for u in us], 3)} | {rng([u[2] for u in us])} | {rng([u[3] for u in us], 3)} "
              f"| {fmt(m0[0])} | {fmt(m0[1], 3)} | {fmt(m0[2])} | {fmt(m0[3], 3)} | {fmt(m1[1], 3)} / {fmt(m1[2])} |")

    # Unity with movement-scene speeds swapped in, to separate speed vs dynamics in the stop
    print("\n## stop distance vs pure latency check: jog speed x one frame (m)\n")
    for fps in FPS:
        print(f"- {fps} fps: 8 m/s x 1 frame = {8 / fps:.3f} m; 8.18 m/s x 1 frame = {8.18 / fps:.3f} m")


if __name__ == "__main__":
    main()
