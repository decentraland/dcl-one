// Unity double-jump traces (traces/unity-dj) in the tick domain, and the rules model replayed on the same ticks.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const HERE = path.dirname(fileURLToPath(import.meta.url))
export const LOCO = path.resolve(HERE, '../..')
export const DT = 0.02
const near0 = (v) => Math.abs(v) < 0.005

/** Ground height of a run: the avatar's height on its first grounded frame (else frame 0). Not the header's spawn y:
 *  the 87,-1 recordings (traces/unity-dj) write the actual spawn y 0.08, the 20,40 ones (traces/unity-2040) the
 *  requested 0, on the same 0.08 ground. */
export const groundY = (frameLines) => (frameLines.find((x) => x.grounded) ?? frameLines[0]).pos[1]

export function load(file) {
  const L = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const h = L[0], y0 = groundY(L.filter((x) => x.type === 'frame'))
  const frames = L.filter((x) => x.type === 'frame').map((x) => ({
    i: x.i, t: x.t, dt: x.dt, T: x.extra.physics_tick, jump: !!x.in.jump, fwd: x.in.fwd, right: x.in.right,
    sprint: !!x.in.sprint, walk: !!x.in.walk, y: x.pos[1] - y0, x: x.pos[0], z: x.pos[2], vel: x.vel,
    vgy: x.extra.vel_gravity_y ?? 0, g: !!x.grounded, trig: !!x.extra.jump_triggered, jc: x.extra.jump_count,
    glide: x.extra.glide,
  }))
  const base = path.basename(file).replace(/\.jsonl$/, '')
  const m = base.match(/^(.*)__fps(\d+)__r(\d+)$/)
  return { file, id: m[1], fps: +m[2], rep: +m[3], hdr: h, frames, foot: L[L.length - 1] }
}

/** Press edges with their tick numbers. P = tick shown by the press frame, K = P + 1 = trigger tick,
 *  R = tick shown by the release frame (held ticks K..R). airborne = the frame before the press was airborne. */
export function pressesOf(run) {
  const F = run.frames, out = []
  for (let i = 0; i < F.length; i++) {
    if (!F[i].jump || (i > 0 && F[i - 1].jump)) continue
    let j = i
    while (j < F.length && F[j].jump) j++
    out.push({ f: i, t: F[i].t, P: F[i].T, K: F[i].T + 1, R: j < F.length ? F[j].T : F[F.length - 1].T + 1000,
      airborne: i > 0 && !F[i - 1].g, pressAirFrame: !F[i].g })
  }
  return out
}

/** Unity events from the recorded state (frame resolution; tick = the tick the frame shows). */
export function realEvents(run) {
  const F = run.frames, ev = []
  let hovering = false, launched = false
  for (let i = 1; i < F.length; i++) {
    const a = F[i - 1], b = F[i]
    if (b.trig) {
      if (b.jc >= 2) { ev.push({ T: b.T, e: 'air-jump-press', y: a.y, vy: b.vgy }); hovering = true; launched = false }
      else ev.push({ T: b.T, e: 'jump', y: a.y })
    }
    if (hovering && b.jc >= 2 && near0(a.vgy) && b.vgy > 5) { ev.push({ T: b.T, e: 'air-launch', y: a.y }); hovering = false; launched = true }
    if (a.glide !== b.glide) {
      const e = { opening: 'glide-open', gliding: 'gliding', closing: 'glide-close', closed: 'glide-closed' }[b.glide]
      ev.push({ T: b.T, e, y: b.y })
    }
    if (!a.g && b.g) {
      if (hovering) { ev.push({ T: b.T, e: 'air-jump-cancelled' }); hovering = false }
      ev.push({ T: b.T, e: 'land', y: b.y })
    }
    if (a.g && !b.g && !b.trig && !ev.some((x) => x.T === b.T && x.e === 'jump')) ev.push({ T: b.T, e: 'leave' })
  }
  return ev
}

const ORDER = ['air', 'coyote', 'glide', 'buffered', 'ground', 'lost']
export const classOf = (set) => {
  const xs = ORDER.filter((c) => set.has(c))
  return { cls: xs.length ? xs.join('+') : 'lost', open: xs[0] ?? 'lost' }
}

/** Per-press classes from an event list (ticks); presses carry K (trigger tick) and airborne. Jump on landing: a
 *  'jump' with a 'land' in [P, jump] or from an airborne press = buffered. */
export function classify(presses, ev) {
  const sets = presses.map(() => new Set())
  const owner = (T) => { let k = -1; presses.forEach((p, q) => { if (p.K <= T) k = q }); return k }
  const lands = ev.filter((e) => e.e === 'land').map((e) => e.T)
  for (let k = 0; k < ev.length; k++) {
    const e = ev[k], q = owner(e.T)
    if (q < 0) continue
    const p = presses[q]
    if (e.e === 'jump') sets[q].add(p.airborne || lands.some((l) => l >= p.P && l <= e.T) ? 'buffered' : 'ground')
    if (e.e === 'glide-open') sets[q].add('glide')
    if (e.e === 'air-jump-press') {
      const nx = ev.slice(k + 1).find((x) => x.e === 'air-launch' || x.e === 'air-jump-cancelled')
      if (nx?.e === 'air-launch') sets[q].add('air')
    }
  }
  return presses.map((p, q) => ({ t: p.t, K: p.K, ...classOf(sets[q]) }))
}

/** Air-jump numbers from per-tick rows {T, y, vy, hover?} and events. */
export function airMetrics(ev, rows) {
  const k = ev.findIndex((e) => e.e === 'air-jump-press')
  if (k < 0) return null
  const press = ev[k], launch = ev.slice(k + 1).find((e) => e.e === 'air-launch')
  if (!launch) return { pressT: press.T, cancelled: true }
  const land = ev.slice(k + 1).find((e) => e.e === 'land' && e.T >= launch.T)
  const after = rows.filter((r) => r.T >= launch.T && (!land || r.T <= land.T))
  let apex = after[0]
  for (const r of after) if (r.y > apex.y) apex = r
  const hoverTicks = launch.T - press.T - 1
  const hoverZero = rows.filter((r) => r.T > press.T && r.T < launch.T && !near0(r.vy)).length === 0
  return {
    pressT: press.T, pressY: press.y, launchT: launch.T, hoverTicks, hoverZero, launchY: launch.y, apex2: apex.y,
    apex2AboveLaunch: apex.y - launch.y, apex2T: (apex.T - launch.T) * DT, landT: land?.T ?? null,
  }
}

/** Unity per-tick rows: the last frame that shows each tick (y after that tick's movement frames). */
export function realRows(run) {
  const m = new Map()
  for (const f of run.frames) m.set(f.T, { T: f.T, y: f.y, vy: f.vgy, jc: f.jc, glide: f.glide, g: f.g })
  return [...m.values()]
}

const simUrl = pathToFileURL(path.join(LOCO, 'double-jump/unity-dj-sim.mjs')).href
export async function simModule(file) { return import(file ? pathToFileURL(file).href : simUrl) }

/** First-jump height from Unity's first launch (vy at the trigger tick + that tick's gravity). */
export function firstJumpH(run, presses) {
  const F = run.frames
  const i = F.findIndex((f) => f.trig && f.jc === 1)
  if (i < 0) return 1
  const p = presses.filter((q) => q.K <= F[i].T).pop()
  const held = p && F[i].T <= p.R
  const v0 = F[i].vgy + (held ? 0.4 : 0.8)
  return (v0 * v0) / 80
}

/** Rules model replayed on Unity's ticks: sim tick k = Unity tick r0 + k. */
export function simOnTicks(sim, run, presses, h0, opts = {}) {
  const r0 = run.frames[0].T - 1
  const ps = presses.map((p) => [(p.K - r0) * DT - DT / 2, (p.R - p.P) * DT])
  const T = (run.frames[run.frames.length - 1].T - r0) * DT
  const frames = opts.frames ? run.frames.map((f, i) => ({ n: i === 0 ? f.T - r0 : f.T - run.frames[i - 1].T, dt: f.dt })) : null
  const { ev, rows } = sim(ps, h0, { T, ...opts, frames })
  const toT = (t) => Math.round(t / DT) + r0
  return {
    ev: ev.filter((e) => e.e !== 'press').map((e) => ({ ...e, T: toT(e.t) })),
    rows: rows.map((r) => ({ ...r, T: toT(r.t) })),
  }
}
