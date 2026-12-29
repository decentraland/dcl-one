// The hunt's page side: reads the engine's frames, shows catches, switches the load, keeps the log.
// It only listens to the game's keys. Its own keys never reach the game.
import { Hunt } from './analyze.mjs'

const FPS = [null, 60, 30, 15, 10]
const HITCHES = [0, 100, 200, 400]
const SCENES = [['empty', 'empty'], ['crowd', 'crowd'], ['layers', 'layers'], ['both', 'crowd + layers']].map(([id, name]) => ({ id, name }))
const SESSION = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const POLL_MS = 30
const SAVE_MS = 10000
const NAMES = { ShiftLeft: 'Shift', ShiftRight: 'Shift', ControlLeft: 'Ctrl', MouseLeft: 'left mouse', MouseRight: 'right mouse', MouseMiddle: 'middle mouse' }
const name = input => NAMES[input] ?? input.replace(/^(Key|Digit)/, '')
const number = value => String(Math.round(value))
const seconds = ms => (ms / 1000).toFixed(ms < 950 ? 2 : 1)

const load = { fps: null, hitch: 0, scene: 'empty' }
const engine = await import('/engine/pkg/webgpu_build.js')
const probed = typeof engine.engine_hunt_take === 'function'
const build = await fetch('/hunt/build').then(reply => reply.json()).catch(() => null)

const style = document.createElement('style')
style.textContent = `
#hunt { position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; font: 14px/1.35 system-ui, sans-serif; color: #fff; contain: strict }
#hunt-panel { position: absolute; top: 8px; left: 50%; transform: translateX(-50%); background: #10131af2; border: 1px solid #ffffff40; border-radius: 8px; padding: 6px 10px; white-space: nowrap; font-variant-numeric: tabular-nums }
#hunt-panel b { font-size: 17px }
#hunt-panel .hot { color: #ff7a7a }
#hunt-panel button { pointer-events: auto; all: unset; pointer-events: auto; cursor: pointer; background: #ffffff1f; border-radius: 5px; padding: 1px 7px; margin-right: 5px }
#hunt-panel button.on { background: #a8620a }
#hunt-panel div + div { margin-top: 4px }
#hunt-flash { position: absolute; inset: 0; display: none; box-sizing: border-box }
#hunt-flash > div { position: absolute; top: 22%; left: 50%; transform: translateX(-50%); padding: 14px 30px; border-radius: 12px; text-align: center; max-width: 90vw }
#hunt-flash h1 { margin: 0; font-size: 54px; line-height: 1.1; font-weight: 800 }
#hunt-flash p { margin: 6px 0 0; font-size: 22px }
#hunt-flash.caught { display: block; border: 14px solid #ffb300 }
#hunt-flash.caught > div { background: #ffb300; color: #201500 }
#hunt-flash.stuck { display: block; border: 34px solid #ff1f1f }
#hunt-flash.stuck > div { background: #d80000; color: #fff }
#hunt-flash.stuck h1 { font-size: 84px }`
const root = document.createElement('div')
root.id = 'hunt'
root.innerHTML = `<div id="hunt-flash"><div><h1></h1><p></p><p></p></div></div>
<div id="hunt-panel"><div><b id="hunt-count"></b></div><div id="hunt-more"></div>
<div><button data-key="F2"></button><button data-key="F4"></button><button data-key="F6"></button><button data-key="F7"></button><button data-key="F8"></button><button data-key="F9"></button><button data-key="F10"></button></div></div>`
document.head.append(style)
document.body.append(root)
const $ = id => root.querySelector(id)
const buttons = Object.fromEntries([...root.querySelectorAll('button')].map(button => [button.dataset.key, button]))
const text = (node, value) => { if (node.textContent !== value) node.textContent = value }

// ---- the flash ----
const flash = $('#hunt-flash')
const [title, line, detail] = flash.querySelectorAll('h1, p')
let flashUntil = 0
let shownStuck = null
function show(kind, words, until) {
  flash.className = kind
  text(title, words[0]); text(line, words[1]); text(detail, words[2])
  flashUntil = until
}
const facts = pair => `${name(pair.input)}, pause ${number(pair.gapMs)} ms, frame ${number(pair.frameMs)} ms`
const origin = pair => pair.artificialHitch ? 'artificial hitch' : pair.load.fps && pair.load.fps < 60 ? `FPS capped at ${pair.load.fps}`
  : pair.load.scene !== 'empty' ? 'heavy scene, no artificial hitches' : 'no extra load'
function outcome(stuck) {
  if (!stuck.move) return `the scene saw the key as released for ${seconds(stuck.ms)} s`
  if (stuck.stoodMs) return `the avatar stood still for ${seconds(stuck.stoodMs)} s`
  return stuck.otherMoves ? `the avatar went the wrong way for ${seconds(stuck.ms)} s` : `too short to stop the avatar (${seconds(stuck.ms)} s)`
}
function stuckWords(stuck) {
  if (!stuck.pair) return [`STUCK: ${name(stuck.input)}`, `another cause, not one frame: ${outcome(stuck)}`, 'the key is held, but the scene sees it as released']
  return [`STUCK: ${name(stuck.input)}`, `caught: ${facts(stuck.pair)}, ${outcome(stuck)}`, origin(stuck.pair)]
}
const hunt = new Hunt({
  load: () => load,
  notify(kind, item) {
    const now = performance.now()
    if (kind === 'caught') {
      if (!shownStuck) show('caught', [`CAUGHT: ${name(item.input)}`, facts(item), `the scene got ${item.scene} · ${origin(item)}`], now + 3000)
    } else if (kind === 'stuck') {
      shownStuck = item
      if (now > (item.shownAt ?? 0) + 90) { item.shownAt = now; show('stuck', stuckWords(item), Infinity) }
    } else if (item.counted) {
      if (shownStuck === item) shownStuck = null
      show('stuck', stuckWords(item), now + 4000)
    }
  },
})

// ---- the game's keys, as the browser times them ----
for (const kind of ['keydown', 'keyup']) {
  addEventListener(kind, event => {
    if (KEYS[event.code]) {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (kind === 'keydown' && !event.repeat) KEYS[event.code]()
    } else if (event.isTrusted && !event.repeat) hunt.key(event.code, kind === 'keydown', event.timeStamp)
  }, true)
}
const MOUSE = ['MouseLeft', 'MouseMiddle', 'MouseRight', 'MouseBack', 'MouseForward']
const mouse = event => {
  if (event.isTrusted && event.pointerType === 'mouse' && MOUSE[event.button]) {
    hunt.key(MOUSE[event.button], !!(event.buttons & [1, 4, 2, 8, 16][event.button]), event.timeStamp)
  }
}
// A second button of a pressed mouse arrives as a move.
for (const kind of ['pointerdown', 'pointerup', 'pointermove']) addEventListener(kind, mouse, { capture: true, passive: true })

// ---- the load ----
const command = line => window.engine_console_command?.(line)
const next = (values, value) => values[(values.indexOf(value) + 1) % values.length]
let nextHitch = 0
function hitch(ms) { if (ready) engine.engine_hunt_hitch(ms) }
function scheduleHitch() { nextHitch = performance.now() + 1500 + Math.random() * 2000 }
const KEYS = {
  async F2() {
    load.fps = next(FPS, load.fps)
    labels()
    await command(`/session_graphics fps${load.fps ? ` ${load.fps}` : ''}`)
  },
  F4() { load.hitch = next(HITCHES, load.hitch); scheduleHitch(); labels() },
  F6: () => hitch(100), F7: () => hitch(200), F8: () => hitch(400),
  async F9() {
    load.scene = next(SCENES.map(row => row.id), load.scene)
    labels()
    await command(`/teleport 26 40 --spawn ${load.scene}`)
  },
  F10: () => save(true),
}
function labels() {
  text(buttons.F2, `F2 FPS: ${load.fps ?? 'settings'}`)
  text(buttons.F4, `F4 hitches: ${load.hitch ? `${load.hitch} ms` : 'off'}`)
  text(buttons.F9, `F9 scene: ${SCENES.find(row => row.id === load.scene).name}`)
  buttons.F2.className = load.fps ? 'on' : ''
  buttons.F4.className = load.hitch ? 'on' : ''
  buttons.F9.className = load.scene !== 'empty' ? 'on' : ''
}
text(buttons.F6, 'F6 hitch 100'); text(buttons.F7, 'F7 hitch 200'); text(buttons.F8, 'F8 hitch 400'); text(buttons.F10, 'F10 log')
labels()
for (const [key, button] of Object.entries(buttons)) {
  // The canvas keeps the keyboard, and the engine never sees the click.
  for (const kind of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
    button.addEventListener(kind, event => { event.preventDefault(); event.stopPropagation() })
  }
  button.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); KEYS[key]() })
}

// ---- the log ----
const head = () => ({ schema: 1, session: SESSION, savedAt: new Date().toISOString(), build, page: navigator.userAgent, overlayCost: own, summary: hunt.summary() })
const post = value => fetch('/hunt/log', { method: 'POST', body: JSON.stringify({ session: SESSION, ...value }) }).then(reply => {
  if (!reply.ok) throw Error(`HTTP ${reply.status}`)
  return reply.json()
})
let unsaved = []
let saving = false
async function save(full) {
  if (full) {
    const data = { ...head(), log: hunt.export() }
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }))
    link.download = `edge-hunt-${SESSION}.json`
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 10000)
    text(buttons.F10, await post({ full: data }).then(() => 'F10 log saved', () => 'F10 log only in Downloads'))
    setTimeout(() => text(buttons.F10, 'F10 log'), 2500)
    return
  }
  if (saving) return
  unsaved.push(...hunt.takeFresh())
  if (unsaved.length > 5000) unsaved.splice(0, unsaved.length - 5000)
  if (!unsaved.length) return
  saving = true
  const rows = unsaved
  unsaved = []
  await post({ summary: head(), rows }).catch(() => { unsaved = rows.concat(unsaved) })
  saving = false
}

// ---- the loop: a timer, so the page asks for no frames of its own ----
let ready = false
let bound = ''
let lastText = 0
let lastSave = performance.now()
let recent = []
const own = { ms: 0, calls: 0, worstMs: 0 } // what this loop itself costs the page
function counts() {
  const { total } = hunt
  const shortest = total.shortestGapMs === null ? '–' : `${number(total.shortestGapMs)} ms`
  text($('#hunt-count'), `Release-press: ${total.attempts} · Caught: ${total.caught} · Stuck: ${total.stuck} · Stood still: ${total.stood} · No harm: ${total.harmless}`)
  $('#hunt-count').className = total.stuck ? 'hot' : ''
  const worst = recent.length ? Math.max(...recent) : 0
  const mean = recent.length ? recent.reduce((sum, dt) => sum + dt, 0) / recent.length : 0
  text($('#hunt-more'), ready ? `shortest pause ${shortest} · frame ${number(mean)} ms, worst in the last second ${number(worst)} ms (${number(mean ? 1000 / mean : 0)} FPS) · expected to catch ${total.expectedCaught.toFixed(1)}${total.stuckOther ? ` · stuck for another cause: ${total.stuckOther}` : ''}` : probed ? 'waiting for the engine…' : 'this build has no probe: use the one that pnpm start downloads')
  recent = []
}
setInterval(() => {
  const now = performance.now()
  tick(now)
  const spent = performance.now() - now
  own.ms += spent; own.calls++; own.worstMs = Math.max(own.worstMs, spent)
}, POLL_MS)
function tick(now) {
  if (!ready) {
    ready = probed && typeof window.engine_console_command === 'function'
    if (now - lastText > 1000) { lastText = now; counts() }
    return
  }
  const bindings = engine.engine_hunt_bindings()
  if (bindings && bindings !== bound) { bound = bindings; hunt.bind(JSON.parse(bindings)) }
  for (const frame of JSON.parse(engine.engine_hunt_take())) {
    recent.push(frame.dt)
    hunt.frame(frame)
  }
  if (load.hitch && now > nextHitch) { hitch(load.hitch); scheduleHitch() }
  if (flash.className && now > flashUntil) flash.className = ''
  if (now - lastText > 1000) { lastText = now; counts() }
  if (now - lastSave > SAVE_MS) { lastSave = now; save(false) }
}
addEventListener('pagehide', () => {
  const rows = unsaved.concat(hunt.takeFresh())
  navigator.sendBeacon('/hunt/log', JSON.stringify({ session: SESSION, summary: head(), rows }))
})
// For the automatic check.
window.__edgeHunt = { hunt, load, save, session: SESSION }
