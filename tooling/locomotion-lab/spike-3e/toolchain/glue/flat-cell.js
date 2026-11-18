// Flat numeric step (shape of the earlier spike payload: camera-relative accel + turn, no allocation).
const io = new Float64Array(64); let vx = 0, vz = 0, yaw = 0
function mt(c, t, d) { return Math.abs(t - c) <= d ? t : c + Math.sign(t - c) * d }
globalThis.__cell = { io, step() {
  const dt = 0.02, cy = io[3] * Math.PI / 180, mx = io[1], my = io[2]
  const tx = (Math.cos(cy) * mx + Math.sin(cy) * my) * 4.5, tz = (-Math.sin(cy) * mx + Math.cos(cy) * my) * 4.5
  vx = mt(vx, tx, 22 * dt); vz = mt(vz, tz, 22 * dt)
  if (mx || my) { const ty = Math.atan2(tx, tz) * 180 / Math.PI; const d = ((ty - yaw + 540) % 360) - 180; yaw += Math.sign(d) * Math.min(Math.abs(d), 720 * dt) }
  io[48] = vx; io[49] = 0; io[50] = vz; io[51] = yaw; io[52] = 2
} }
