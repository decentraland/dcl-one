// Vertical-only tick model of Unity Explorer jump + air jump + glide trigger (fixed 0.02 s ticks), from
// unity-explorer-PR ApplyJump.cs / ApplyGravity.cs / ApplyGliding.cs / UpdateInputJumpSystem.cs and
// CharacterControllerSettings.asset. Horizontal motion is not modelled. Usage:
//   node unity-dj-sim.mjs                         # phase table for the planned scenarios
//   node unity-dj-sim.mjs '<json presses>' h0     # e.g. '[[0.3,0.5],[0.9,0.1]]' 1.0  (press t, hold s; first-jump height)
// 2026-11-17, checked against the recorded Unity traces (traces/unity-dj, double-jump/real/validate.mjs, PLAN.md §8);
// backup of the planning version: double-jump/_backup-sim/unity-dj-sim.2026-11-16.mjs. Changes:
// - Tick-count windows use Unity's arithmetic: tick count x 0.02f compared with the float setting, evaluated in double
//   (as the traces show): cooldown 16 ticks (was 15), held-key window 26 (was 25), jump-to-glide 26 (was 25), glide
//   cooldown 11 (was 10). Hover stays 10 ticks (AirJumpDelay is a float field: 0.2f - n x 0.02f).
// - Glide floor: Unity's ground distance (sphere cast from the avatar) reads GROUND_OFFSET (0.08 m) more than the
//   height above the standing position; recorded floor between 0.074 and 0.122 m of height.
// - Glider prop clips: opening -> gliding 0.333 s, closing -> closed 0.283 s (20 / 17 frames at 60 fps, every recording).
//   A landing does not interrupt the opening clip: the prop reaches Gliding on the ground, then closes on the next tick.
// - Optional frame schedule (opts.frames = [{n, dt}]: n ticks, then the avatar moves by vy x dt): Unity moves the avatar
//   every render frame with the last tick's velocity, so the landing and the hold height depend on the frame phase. Without
//   it, one 0.02 s move per tick (as before).
const S = { g: 10, rise: 4, longT: 0.5, longScale: 0.5, airH: 2, airDelay: 0.2, cooldown: 0.3, grace: 0.15,
  maxAir: 1, glideMin: 0.2, jumpToGlide: 0.5, glideMaxFall: 1, glideCooldown: 0.2, dt: 0.02 }
const OPEN_S = +(process.env.OPEN_S ?? 0.333), CLOSE_S = +(process.env.CLOSE_S ?? 0.283)
const GROUND_OFFSET = +(process.env.GROUND_OFFSET ?? 0.08)
// Unity: (tick - consumedTick) * Time.fixedDeltaTime (0.02f) vs a float setting, in double precision
const F = Math.fround, DTF = F(S.dt)
const since = (k, from) => (k - from) * DTF
export function sim(presses, h0 = 1, { doubleJump = true, gliding = true, T = 4, ledge = null, frames = null } = {}) {
  const dt = S.dt, bonusMax = Math.round(S.grace / dt)
  const maxAir = doubleJump ? S.maxAir : 0
  let y = ledge ? ledge.h : 0, vy = -S.g * dt, grounded = true, jc = 0, consumed = -1e9, occ = -1e9, lastG = 0, delay = 0
  let glide = 'closed', wants = false, mult = 1, propAt = 0, cdStart = -1e9, propT = 0, simT = 0
  let k = 0, hover = false
  const ev = [], rows = []
  const held = (t) => presses.some(([p, h]) => t >= p && t < p + h)
  const gyAt = (t) => (ledge && t < ledge.leave ? ledge.h : 0) // ground under the avatar (ledge: drops to 0 at leave)
  function tick() {
    k++
    const t = k * dt
    // input: a press edge during (t-dt, t] arms tick k (UpdateInputJumpSystem: tick + 1), gated as there
    for (const [p] of presses) if (p > t - dt && p <= t) {
      const normal = jc === 0
      if (!doubleJump && !gliding && !normal) continue
      if (!gliding && jc > maxAir) continue
      occ = k; ev.push({ t: +t.toFixed(3), e: 'press', y: +y.toFixed(3), vy: +vy.toFixed(2), jc })
    }
    const pressed = held(t)
    const gy = gyAt(t)
    if (grounded && y > gy) grounded = false
    // ApplyJump
    if (grounded) { lastG = k; jc = 0; delay = 0 }
    let just = false
    hover = false
    let awaiting = false
    if (delay > 0) {
      delay = F(delay - DTF)
      if (delay > 0) { vy = 0; mult = 0; hover = true; awaiting = true }
      else { delay = 0; vy = Math.sqrt(2 * S.airH * S.g * S.rise); ev.push({ t: +t.toFixed(3), e: 'air-launch', y: +y.toFixed(3) }) }
    }
    if (!awaiting) {
      const bonus = vy > 0 || k < bonusMax ? 0 : bonusMax
      const coyote = k - lastG < bonus
      if (!grounded && !coyote) jc = Math.max(jc, 1)
      const first = jc === 0
      let can = (first && (grounded || coyote)) || Math.max(jc, 1) <= maxAir
      if (!first) can &&= since(k, consumed) >= F(S.cooldown)
      const want = k === occ || k <= occ + bonus
      if (can && want) {
        if (jc <= 0) { vy = Math.sqrt(2 * h0 * S.g * S.rise); ev.push({ t: +t.toFixed(3), e: grounded ? 'jump' : 'coyote-jump', y: +y.toFixed(3) }) }
        else { delay = F(S.airDelay); ev.push({ t: +t.toFixed(3), e: 'air-jump-press', y: +y.toFixed(3), vy: +vy.toFixed(2) }) }
        grounded = false; just = true; jc++; occ = -1e9; consumed = k
      }
    }
    // ApplyGravity
    if (!grounded || just) {
      let g = S.g * mult
      if (pressed && since(k, consumed) < F(S.longT)) g *= S.longScale
      if (vy > 0) g *= S.rise
      vy -= g * dt
    } else vy = -S.g * dt
    mult = 1
    // ApplyGliding (flat ground: GroundDistance = height + GROUND_OFFSET). Physics only in Gliding; the prop's open/close
    // clips (animation events, GliderPropView.cs) gate opening -> gliding and closing -> closed in render time.
    const canGlide = gliding && jc > maxAir && !grounded && y - gy + GROUND_OFFSET > S.glideMin
    wants = (wants || (canGlide && k <= occ)) && pressed
    const ready = since(k, consumed) >= F(S.jumpToGlide) && since(k, cdStart) >= F(S.glideCooldown) && glide === 'closed'
    if (wants && canGlide && ready) { glide = 'opening'; propT = simT; ev.push({ t: +t.toFixed(3), e: 'glide-open', y: +y.toFixed(3) }) }
    else if (glide === 'gliding') {
      if (!pressed || !canGlide) { glide = 'closing'; propT = simT; ev.push({ t: +t.toFixed(3), e: 'glide-close', y: +y.toFixed(3) }) }
      else vy = Math.max(vy, -S.glideMaxFall)
    }
    return t
  }
  function move(mdt) {
    // render frame: the prop clip's state change (HandleStateTransition, per frame) sees the clip time of the frames
    // before this one (recorded: Gliding 20 frames after the frame that shows OpeningProp), then the avatar moves
    if (glide === 'opening' && simT - propT >= OPEN_S - 1e-6) { glide = 'gliding'; ev.push({ t: +(k * dt).toFixed(3), e: 'gliding', y: +y.toFixed(3) }) }
    else if (glide === 'closing' && simT - propT >= CLOSE_S - 1e-6) { glide = 'closed'; cdStart = k }
    simT += mdt
    const gy = gyAt(k * dt)
    y += vy * mdt
    if (y <= gy && !grounded) {
      y = gy; grounded = true; wants = false
      if (delay > 0) ev.push({ t: +(k * dt).toFixed(3), e: 'air-jump-cancelled' })
      ev.push({ t: +(k * dt).toFixed(3), e: 'land' })
    } else if (y > gy) grounded = false
    if (grounded) y = gy
    const r = rows[rows.length - 1]
    const row = { t: +(k * dt).toFixed(6), y, vy, jc, hover, glide }
    if (r && r.t === row.t) rows[rows.length - 1] = row
    else rows.push(row)
  }
  if (frames) {
    for (const fr of frames) {
      for (let q = 0; q < fr.n; q++) tick()
      move(fr.dt)
      if (k * dt > T + 1e-9) break
    }
  } else {
    while ((k + 1) * dt <= T + 1e-9) { tick(); move(dt) }
  }
  return { ev, rows }
}
const apex = (rows, from = 0, to = 99) => rows.filter((r) => r.t >= from && r.t <= to).reduce((a, r) => (r.y > a.y ? r : a), { y: -1 })
if (process.argv[1]?.endsWith('unity-dj-sim.mjs')) {
  if (process.argv[2]) {
    const r = sim(JSON.parse(process.argv[2]), +(process.argv[3] ?? 1))
    for (const e of r.ev) console.log(JSON.stringify(e))
  } else {
    for (const [name, h0, hold] of [['stand/walk/jog tap', 1, 0.1], ['stand/walk/jog hold', 1, 0.5], ['run tap', 1.5, 0.1], ['run hold', 1.5, 0.5]]) {
      const r = sim([[0.3, hold]], h0)
      const a = apex(r.rows)
      const land = r.ev.find((e) => e.e === 'land')
      console.log(`${name.padEnd(22)} apex ${a.y.toFixed(2)} m at ${(a.t - 0.3).toFixed(2)} s after press, land ${(land.t - 0.3).toFixed(2)} s after press`)
    }
  }
}
