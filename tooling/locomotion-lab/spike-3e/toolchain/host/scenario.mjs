// Deterministic driving scenario + toy world integrator. Same for every runtime; only the cell differs.
import { IO, ANIMS } from './abi.mjs'

// segments: [ticks, moveX, moveY, camYawDegPerTick, jump, sprint, walk, jetpack]
const SEG = [
  [100, 0, 1, 0, 0, 0, 0, 0], [60, 0, 1, 0, 0, 1, 0, 0], [30, 0, 0, 0, 0, 0, 0, 0], [80, 0.7, 0.7, 1.5, 0, 0, 0, 0],
  [10, 0, 1, 0, 1, 0, 0, 0], [60, 0, 1, 0, 0, 0, 0, 0], [50, -1, 0, -2, 0, 0, 1, 0], [5, 0, 0, 0, 0, 0, 0, 1],
  [80, 0, 1, 0, 1, 0, 0, 0], [40, 0, 1, 0, 0, 0, 0, 0], [5, 0, 0, 0, 0, 0, 0, 1], [120, 0, -1, 0.5, 0, 1, 0, 0],
  [15, 1, 0, 0, 1, 0, 0, 0], [100, 0.3, 1, 3, 0, 1, 0, 0], [60, 0, 0, 0, 0, 0, 0, 0],
]
const SEG_TOTAL = SEG.reduce((s, x) => s + x[0], 0)
function segAt(t) { let k = t % SEG_TOTAL; for (const s of SEG) { if (k < s[0]) return s; k -= s[0] } return SEG[0] }

export function runScenario(cell, ticks, { onTick } = {}) {
  const io = cell.io
  const pos = [0, 0, 0], vel = [0, 0, 0]
  let yaw = 0, accept = 0
  const trace = new Float64Array(ticks * 5)
  const dt = 0.02
  let t = 0, input = 0
  while (t < ticks) {
    const s = segAt(input++)
    yaw += s[3]
    // every 40th input sample is consumed by two catch-up ticks with the same input
    const reps = input % 40 === 0 ? 2 : 1
    for (let r = 0; r < reps && t < ticks; r++, t++) {
      const grounded = pos[1] <= 1e-9
      const onPlatform = grounded && pos[0] > 10 && pos[0] < 20
      io[IO.ACCEPT] = accept
      io[IO.MOVE_X] = s[1]; io[IO.MOVE_Y] = s[2]; io[IO.CAM_YAW] = yaw
      io[IO.JUMP] = s[4]; io[IO.SPRINT] = s[5]; io[IO.WALK] = s[6]; io[IO.JETPACK] = s[7]
      io[IO.POS] = pos[0]; io[IO.POS + 1] = pos[1]; io[IO.POS + 2] = pos[2]
      io[IO.VEL] = vel[0]; io[IO.VEL + 1] = vel[1]; io[IO.VEL + 2] = vel[2]
      io[IO.GROUNDED] = grounded ? 1 : 0
      io[IO.NORMAL] = 0; io[IO.NORMAL + 1] = 1; io[IO.NORMAL + 2] = 0
      io[IO.HAS_PLATFORM] = onPlatform ? 1 : 0
      io[IO.PLATFORM] = 1; io[IO.PLATFORM + 1] = 0; io[IO.PLATFORM + 2] = 0
      io[IO.ZONE_COUNT] = 2
      const z = IO.ZONES
      io[z] = 0; io[z + 1] = 5; io[z + 2] = 0; io[z + 3] = 5; io[z + 4] = 2; io[z + 5] = 30
      io[z + 6] = 1; io[z + 7] = -4; io[z + 8] = 0; io[z + 9] = 3; io[z + 10] = 3; io[z + 11] = 0
      io[IO.DT] = dt
      const status = onTick ? onTick(t) : cell.step()
      if (status) { accept = 0; continue }
      const ov = [io[IO.OUT_VEL], io[IO.OUT_VEL + 1], io[IO.OUT_VEL + 2]]
      const ok = ov.every(Number.isFinite) && ov.every((v) => Math.abs(v) < 100) && ANIMS[io[IO.OUT_ANIM]] !== undefined
      accept = ok ? 1 : 0
      if (!ok) continue
      vel[0] = ov[0]; vel[1] = ov[1]; vel[2] = ov[2]
      for (let k = 0; k < 3; k++) pos[k] += vel[k] * dt
      if (pos[1] < 0) { pos[1] = 0; if (vel[1] < 0) vel[1] = 0 }
      trace.set([ov[0], ov[1], ov[2], io[IO.OUT_YAW], io[IO.OUT_ANIM]], t * 5)
    }
  }
  return { trace, pos }
}

export function compareTraces(a, b) {
  let maxAbs = 0, firstBad = -1, animMismatch = 0
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i])
    if (i % 5 === 4) { if (d !== 0) animMismatch++; continue }
    if (d > maxAbs) maxAbs = d
    if (d > 1e-6 && firstBad < 0) firstBad = Math.floor(i / 5)
  }
  return { maxAbs, firstBadTick: firstBad, animMismatch }
}
