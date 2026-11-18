// 0ywe: offline checks for the parameter audit (Unity CharacterControllerSettings vs movement-scene constants).
// Run: node tooling/locomotion-lab/parity-audit/0ywe/checks.mjs
const f = Math.fround;
const DT = f(0.02); // Unity fixedDeltaTime (TimeManager 2822399/141120000) as float32

// 1. Tick-quantised timings: Unity compares (ticks * fixedDeltaTime) in float32 against the asset value.
function firstTick(limit, cmp) {
  for (let n = 0; n < 200; n++) {
    const t = f(n * DT);
    if (cmp(t, f(limit))) return n;
  }
}
console.log('== tick quantisation (Unity float32) vs ours (double, step 0.02)');
const rows = [
  ['LongJumpTime 0.5 (held while diff*dt < 0.5): held steps', 0.5, (t, l) => !(t < l), 'JUMP_HOLD_TIME 0.52', 0.52, (t, l) => !(t < l)],
  ['CooldownBetweenJumps 0.3 (>=): first step', 0.3, (t, l) => t >= l, 'AIR_JUMP_COOLDOWN 0.32 (-1e-9)', 0.32 - 1e-9, (t, l) => t >= l],
  ['JumpToGlideTimeInterval 0.5 (>=)', 0.5, (t, l) => t >= l, 'JUMP_TO_GLIDE_TIME 0.52', 0.52, (t, l) => t >= l],
  ['GlideCooldown 0.2 (>=)', 0.2, (t, l) => t >= l, 'GLIDE_COOLDOWN 0.22', 0.22, (t, l) => t >= l],
];
for (const [un, ul, uc, on, ol, oc] of rows) {
  const u = firstTick(ul, uc);
  let o; for (let n = 0; n < 200; n++) { if (oc(n * 0.02, ol)) { o = n; break; } }
  console.log(`${un}: Unity ${u} steps | ${on}: ours ${o} steps ${u === o ? 'OK' : 'DIFF'}`);
}
console.log(`JumpGraceTime 0.15: Unity RoundToInt(${f(0.15) / DT}) = 8 (banker's) | JUMP_GRACE_STEPS 8`);

// 2. Rotation: Unity Quaternion.Lerp(rot, target, 10*dt) per frame, no cap; ours angle lerp dt/0.1 capped at 1040 deg/s,
// snap under 1 deg. Time to come within 5 deg of a new heading, 60 fps.
function unityTurn(start, fps) {
  const dt = 1 / fps; let a = start; let t = 0; const out = [];
  while (Math.abs(a) > 5 && t < 2) {
    // quaternions about Y: q(a) = (sin(a/2), cos(a/2)); target q(0) = (0, 1)
    const s = Math.sin(a * Math.PI / 360), c = Math.cos(a * Math.PI / 360);
    const k = Math.min(1, 10 * dt);
    let ns = s * (1 - k), nc = c * (1 - k) + k; // Unity Lerp flips sign if dot < 0; here dot = c > 0 for |a| < 180
    a = 2 * Math.atan2(ns, nc) * 180 / Math.PI; t += dt; out.push(a.toFixed(1));
  }
  return { t, first: out.slice(0, 4) };
}
function oursTurn(start, fps, cap = 1040) {
  const dt = 1 / fps; let a = start; let t = 0; const out = [];
  while (Math.abs(a) > 5 && t < 2) {
    const perc = Math.min(dt / 0.1, 1);
    const lerp = a * (1 - perc);
    a = Math.max(a - cap * dt, Math.min(a + cap * dt, lerp));
    if (Math.abs(a) < 1) a = 0;
    t += dt; out.push(a.toFixed(1));
  }
  return { t, first: out.slice(0, 4) };
}
console.log('\n== turn to within 5 deg, 60 fps: Unity (quat lerp 10/s) | ours (lerp 0.1 s, cap 1040) | ours without cap');
for (const a of [45, 90, 135, 179]) {
  const u = unityTurn(a, 60), o = oursTurn(a, 60), n = oursTurn(a, 60, Infinity);
  console.log(`${a} deg: ${u.t.toFixed(3)} s [${u.first}] | ${o.t.toFixed(3)} s [${o.first}] | ${n.t.toFixed(3)} s`);
}

// 3. Glide bank input: Unity blend = clamp(sin(lag)/cos(90-30)) with lag = angle between velocity and facing,
// smoothed exp(3/s). With the facing lerp at 10/s the lag in a steady turn is about rate / 10 rad/s -> deg.
// Ours: roll = clamp(turnRate / glideLeanRate(30 deg/s) * 20 deg), rate smoothed 0.2 s, roll 0.3 s.
console.log('\n== glide bank at a steady turn rate: Unity blend (1 = full lean clip) | ours roll fraction');
for (const rate of [15, 30, 60, 120, 200, 300, 400]) {
  // steady-state lag of a first-order follower with rate constant 10/s: lag = rate / 10 (deg)
  const lag = rate / 10;
  const ub = Math.min(1, Math.sin(lag * Math.PI / 180) / Math.cos((90 - 30) * Math.PI / 180));
  const ob = Math.min(1, rate / 30);
  console.log(`${String(rate).padStart(3)} deg/s: Unity ${ub.toFixed(2)} | ours ${ob.toFixed(2)}`);
}

// 4. Vertical scene pushes. Unity: ExternalVelocity (impulse) decays v *= 1 - 1.5 dt in the air (5.5 on ground),
// gravity acts on GravityVelocity only (set to 0 on an upward impulse if falling); a continuous force enters as
// effective gravity g - F/m (x GlideWindResponse 1.5 while gliding), no drag. Ours (vertical.ts): one ballistic speed,
// while it points up it fades exp(-dt/0.75) and loses 5 m/s2 more, plus gravity; glide: pushes fade exp(-dt/0.1).
function unityPad(v0, fallV = 0) {
  let ext = v0, g = Math.min(0, fallV) < 0 ? 0 : fallV, y = 0, top = 0;
  for (let i = 0; i < 400; i++) {
    ext *= Math.max(0, 1 - 1.5 * 0.02);
    g -= 10 * 0.02;
    y += (ext + g) * 0.02; top = Math.max(top, y);
    if (y < -0.01 && i > 2) break;
  }
  return top;
}
function oursPad(v0) {
  // ballistic vb = vg + ve; vy (own) = 0
  let vb = v0, y = 0, top = 0;
  for (let i = 0; i < 400; i++) {
    const vb0 = vb;
    let v = vb0 > 0 ? Math.max(0, vb0 * Math.exp(-0.02 / 0.75) - 5 * 0.02) : vb0;
    v -= 10 * 0.02;
    y += 0.5 * (vb0 + v) * 0.02; vb = v; top = Math.max(top, y);
    if (y < -0.01 && i > 2) break;
  }
  return top;
}
console.log('\n== upward impulse from standing (apex height, m): Unity | ours');
for (const v of [3, 6, 10, 15]) console.log(`${v} m/s: ${unityPad(v).toFixed(2)} | ${oursPad(v).toFixed(2)}`);

function unityForce(F, glide, T = 3) {
  // standing start (glide: from a glide's steady fall -1 m/s); effective gravity g - F*resp
  const resp = glide ? 1.5 : 1;
  let g = glide ? -1 : 0, y = 0;
  for (let i = 0; i < T / 0.02; i++) {
    const eff = 10 - F * resp;
    if (!glide && eff > 0 && y <= 0) { g = 0; continue; }
    g -= eff * 0.02;
    if (glide) g = Math.max(g, -1);
    y += g * 0.02;
  }
  return { y, v: g };
}
function oursForce(F, glide, T = 3) {
  let vb = glide ? 0 : 0, vy = glide ? -1 : 0, ve = 0, y = 0;
  for (let i = 0; i < T / 0.02; i++) {
    // force * tickTime added to the push speed each tick (one step per tick here)
    if (glide) {
      ve += F * 0.02; ve *= Math.exp(-0.02 / 0.1);
      vy = -1; // glide holds the own fall at -1
      y += (vy + ve) * 0.02;
    } else {
      if (y <= 0 && !(F * 0.02 > 10 * 0.02)) { vb = 0; continue; }
      vb += F * 0.02;
      const vb0 = vb;
      let v = vb0 > 0 ? Math.max(0, vb0 * Math.exp(-0.02 / 0.75) - 5 * 0.02) : vb0;
      v -= 10 * 0.02; vb = v; y += vb * 0.02;
      if (y < 0) { y = 0; vb = 0; }
    }
  }
  return { y, v: glide ? vy + ve : vb };
}
console.log('\n== continuous upward force for 3 s (height m / vertical speed m/s): Unity | ours');
for (const [F, glide] of [[11, false], [15, false], [5, true], [8, true], [11, true]]) {
  const u = unityForce(F, glide), o = oursForce(F, glide);
  console.log(`${F} N ${glide ? 'gliding' : 'standing'}: ${u.y.toFixed(2)} m, ${u.v.toFixed(2)} m/s | ${o.y.toFixed(2)} m, ${o.v.toFixed(2)} m/s`);
}

// 5. Animation thresholds expressed as fall distance from rest (g = 10).
console.log('\n== fall clips: Unity IsFalling vy < -3 -> after', (9 / 20).toFixed(2), 'm; IsLongFall vy < -8 -> after', (64 / 20).toFixed(2), 'm | ours long fall at drop > 4.0 m');
console.log('Unity IsLongJump: launch vy > RunJumpHeight^2 * JumpGravityFactor = 9 m/s -> jump height >', (81 / 80).toFixed(3), 'm (sprint jumps, every air jump)');
