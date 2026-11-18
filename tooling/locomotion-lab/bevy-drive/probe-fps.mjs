// /run probe-fps.mjs {"targets":[30,60,144,1000]}
// For each target: /session_graphics fps N, settle, then 4 s of engine frame timestamps
// (__engineHeartbeat wrapped in the page) and /performance_state.
export default async function (driver, { targets = [30, 60, 144, 1000], seconds = 4 }, lib) {
  await driver.appEval(`(() => {
    if (!window.__hbWrapped) { const o = window.__engineHeartbeat; window.__hb = []
      window.__engineHeartbeat = function () { window.__hb.push(performance.now()); if (window.__hb.length > 20000) window.__hb.splice(0, 10000); return o.apply(this, arguments) }
      window.__hbWrapped = true }
    return true })()`)
  const out = []
  for (const fps of targets) {
    await driver.console(`/session_graphics fps ${fps}`)
    await lib.sleep(1500)
    await driver.appEval('(window.__hb.length = 0, true)')
    await lib.sleep(seconds * 1000)
    const hb = await driver.appEval('window.__hb.slice()')
    const d = hb.slice(1).map((t, i) => t - hb[i]).sort((a, b) => a - b)
    const q = (p) => +d[Math.min(d.length - 1, Math.floor(d.length * p))].toFixed(2)
    const perf = JSON.parse(await driver.console('/performance_state'))
    out.push({ target: fps, framesPerSec: +(hb.length / seconds).toFixed(1), dtMed: q(0.5), dtP10: q(0.1), dtP90: q(0.9), dtMax: q(0.999), perf: { fps: perf.fps, frameMs: perf.frameMs, targetFps: perf.targetFps, overrideFps: perf.overrideFps } })
  }
  await driver.console('/session_graphics fps')
  return out
}
