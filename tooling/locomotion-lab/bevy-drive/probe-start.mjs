// /run probe-hold.mjs {"ms":2000,"key":"KeyW","repeats":5,"busy":true}
// Hold a key for `ms` from the driver (trusted CDP keys), sample /player_position back to back in
// the app frame and timestamp engine frames (__engineHeartbeat) and the key events the page saw.
import { writeFileSync } from 'node:fs'
import path from 'node:path'

const precise = async (until, busy) => {
  // setTimeout to ~16 ms before, then spin: Node timers alone drift by 1-15 ms on Windows
  const left = until - performance.now()
  if (left > 17) await new Promise((r) => setTimeout(r, left - (busy ? 16 : 0)))
  if (busy) while (performance.now() < until) {}
}

export default async function (driver, { ms = 2000, key = 'KeyW', repeats = 3, busy = true, out = 'hold', tp = '20 40', dir = lib.HERE }, lib) {
  // the key events the page saw (page clock); the trusted ones are the driver's, the untrusted
  // ones boot.js's re-dispatch to the canvas
  await driver.appEval(`(() => {
    if (window.__keys) return true
    window.__keys = []
    for (const t of ['keydown', 'keyup']) window.addEventListener(t, (e) => {
      window.__keys.push({ type: e.type, code: e.code, target: e.target?.id || e.target?.tagName, trusted: e.isTrusted, ts: e.timeStamp, now: performance.now(), repeat: e.repeat })
    }, true)
    return true
  })()`)
  await driver.appEval(`(() => {
    if (!window.__hbWrapped) { const o = window.__engineHeartbeat; window.__hb = []
      window.__engineHeartbeat = function () { window.__hb.push(performance.now()); if (window.__hb.length > 20000) window.__hb.splice(0, 10000); return o.apply(this, arguments) }
      window.__hbWrapped = true }
    return true })()`)
  const runs = []
  for (let r = 0; r < repeats; r++) {
    await driver.console('/teleport ' + tp)
    await lib.waitFor(async () => JSON.parse(await driver.console('/world_state')).inWorld, { what: 'inWorld' })
    await lib.sleep(1500)
    await driver.appEval('(window.__keys.length = 0, window.__hb.length = 0, true)')
    const sampler = driver.appEval(`(async () => {
      const out = []
      const end = performance.now() + ${ms + 3000}
      while (performance.now() < end) {
        const t0 = performance.now()
        const p = await window.engine_console_command('/player_position')
        out.push([t0, performance.now(), p])
      }
      return out
    })()`)
    await lib.sleep(500)
    const plan0 = performance.now()
    const d0 = performance.now(); await lib.keyEvent(driver, key, true); const d1 = performance.now()
    await precise(plan0 + ms, busy)
    const u0 = performance.now(); await lib.keyEvent(driver, key, false); const u1 = performance.now()
    const samples = await sampler
    const spy = await driver.appEval('window.__keys.slice()')
    const hb = await driver.appEval('window.__hb.slice()')
    const down = spy.find((e) => e.type === 'keydown' && e.code === key && e.trusted)
    const up = spy.find((e) => e.type === 'keyup' && e.code === key && e.trusted)
    const pos = samples.map(([a, b, p]) => { const m = /\(([-\d.e]+), ([-\d.e]+), ([-\d.e]+)\)/.exec(p); return [a, b - a, ...(m ? m.slice(1).map(Number) : [NaN, NaN, NaN])] })
    const z = pos.map((p) => p[4])
    const moved = pos.find((p) => Math.hypot(p[2] - pos[0][2], p[4] - pos[0][4]) > 1e-4)
    const lastChange = [...pos].reverse().find((p, i, a) => i + 1 < a.length && Math.abs(p[4] - a[i + 1][4]) > 1e-4)
    const hbd = hb.slice(1).map((t, i) => t - hb[i]).sort((a, b) => a - b)
    const rtt = pos.map((p) => p[1]).sort((a, b) => a - b)
    runs.push({
      driverHoldMs: +(u0 - d0).toFixed(3),
      cdpDownMs: +(d1 - d0).toFixed(3), cdpUpMs: +(u1 - u0).toFixed(3),
      pageHoldMs: down && up ? +(up.ts - down.ts).toFixed(3) : null,
      trusted: down?.trusted,
      firstMoveAfterDownMs: moved && down ? +(moved[0] - down.ts).toFixed(1) : null,
      lastMoveAfterUpMs: lastChange && up ? +(lastChange[0] - up.ts).toFixed(1) : null,
      distance: +(z.at(-1) - z[0]).toFixed(4),
      samples: pos.length, rttMedMs: +rtt[rtt.length >> 1].toFixed(2), rttMaxMs: +rtt.at(-1).toFixed(2),
      frames: hb.length, frameMedMs: +hbd[hbd.length >> 1]?.toFixed(2), frameP90Ms: +hbd[Math.floor(hbd.length * 0.9)]?.toFixed(2),
    })
    writeFileSync(path.join(dir, `${out}-r${r}.json`), JSON.stringify({ spy, hb, pos }))
  }
  const holds = runs.map((r) => r.pageHoldMs - ms)
  return { runs, pageHoldErrMs: { min: Math.min(...holds), max: Math.max(...holds) } }
}
