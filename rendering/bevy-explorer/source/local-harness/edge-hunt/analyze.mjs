// Turns the engine's frames and the page's key events into catches. No DOM here: see analyze.test.mjs.
export const ATTEMPT_MS = 500 // a longer pause between a release and the next press is not an attempt
const PAIR_MS = 1000
const PAUSED_MS = 2500 // a hidden tab, not a frame
const STANDING = 0.5 // m/s
const KEPT = 0.85
const MAX_PAIRS = 5000
const MAX_CATCHES = 1000
export const MOVES = new Set(['IaForward', 'IaBackward', 'IaLeft', 'IaRight'])
const FRAME_BINS = [8, 12, 17, 20, 25, 34, 50, 67, 100, 150, 200, 300, 500]
const GAP_BINS = [5, 10, 17, 25, 34, 50, 67, 80, 100, 125, 150, 200, 300, 500]
const bin = (edges, value) => { const i = edges.findIndex(edge => value <= edge); return i < 0 ? edges.length : i }
const labels = edges => [...edges.map(edge => `<=${edge}`), `>${edges.at(-1)}`]
const round = (value, digits = 1) => value === null || value === undefined ? null : Number(value.toFixed(digits))
const list = values => values.join(' → ')

// Chance that a pause of `gap` ms falls inside one frame, given the recent frame times.
export function chance(gap, times) {
  let total = 0
  let inside = 0
  for (const dt of times) { total += dt; inside += Math.max(0, dt - gap) }
  return total ? inside / total : 0
}

const counters = () => ({ seconds: 0, frames: 0, attempts: 0, caught: 0, stuck: 0, stood: 0, harmless: 0, stuckOther: 0,
  expectedCaught: 0, shortestGapMs: null, frameMs: new Array(FRAME_BINS.length + 1).fill(0), gapMs: new Array(GAP_BINS.length + 1).fill(0) })

export class Hunt {
  constructor({ notify = () => {}, load = () => ({}) } = {}) {
    Object.assign(this, { notify, load })
    this.actions = new Map() // input -> scene actions
    this.dom = new Map()
    this.down = new Map()
    this.ups = new Map()
    this.scene = new Map()
    this.stuck = new Map()
    this.frames = []
    this.waiting = []
    this.pairs = []
    this.catches = []
    this.others = []
    this.dropped = { pairs: 0, catches: 0 }
    this.total = counters()
    this.modes = {}
    this.fresh = []
    this.serial = 0
  }

  bind(bindings) {
    this.actions.clear()
    for (const [action, inputs] of Object.entries(bindings)) for (const input of inputs) {
      this.actions.set(input, [...(this.actions.get(input) ?? []), action])
    }
  }

  // A real key event on the page, with the time the browser gives it.
  key(input, down, at) {
    if (!this.actions.has(input)) return
    const queue = this.dom.get(input) ?? []
    // The engine never told of these: they must not shift the later ones.
    while (queue.length && at - queue[0].at > 3000) queue.shift()
    if (queue.at(-1)?.down === down) queue.pop()
    queue.push({ down, at })
    this.dom.set(input, queue)
  }

  takeKey(input, down) {
    const queue = this.dom.get(input)
    while (queue?.length) {
      const event = queue.shift()
      if (event.down === down) return event.at
    }
    return null
  }

  mode() {
    const load = this.load()
    const name = `fps=${load.fps ?? 'settings'} hitch=${load.hitch || 'none'} scene=${load.scene ?? 'empty'}`
    return { load, counts: this.modes[name] ??= counters() }
  }

  count(row, field, value = 1) {
    this.total[field] += value
    row.counts[field] += value
  }

  frame(rec) {
    const previous = this.frames.at(-1)
    const paused = rec.dt > PAUSED_MS
    this.frames.push(rec)
    if (this.frames.length > 240) this.frames.shift()
    const { load, counts } = this.mode()
    if (!paused) for (const target of [this.total, counts]) {
      target.seconds += rec.dt / 1000
      target.frames++
      target.frameMs[bin(FRAME_BINS, rec.dt)]++
    }

    for (const [action, stuck] of this.stuck) this.continueStuck(action, stuck, rec)

    const pairs = this.edges(rec, previous, load, counts, paused)
    const sent = new Map()
    if (rec.n > 0) for (const [action, down] of rec.s) {
      sent.set(action, [...(sent.get(action) ?? []), down ? 'Down' : 'Up'])
      this.scene.set(action, !!down)
    }
    for (const pair of pairs) if (pair.sameFrame) this.catch(pair, rec, sent, paused)
    for (const [action, order] of sent) {
      const stuck = this.stuck.get(action)
      if (stuck && this.scene.get(action)) this.endStuck(action, stuck, 'next clean press')
      if (order.at(-1) === 'Up' && action !== 'IaWalk' && this.held(action, rec) && !this.stuck.has(action)) {
        this.startStuck(action, rec, pairs.find(pair => pair.sameFrame && pair.actions.includes(action)) ?? null)
      } else if (stuck && !this.scene.get(action)) {
        for (const pair of pairs) if (pair.sameFrame && pair.actions.includes(action)) pair.outcome = 'caught while already stuck'
      }
    }
    this.settle(rec)
  }

  held(action, rec) {
    return rec.h.some(input => this.actions.get(input)?.includes(action) && !rec.b.includes(input))
  }

  // The frame's edges in the order they arrived, and the release-then-press pairs they complete.
  edges(rec, previous, load, counts, paused) {
    const found = []
    for (const [input, state] of rec.e) {
      if (state === 2 || !this.actions.has(input)) continue
      const down = state === 1
      const at = this.takeKey(input, down)
      if (!down) {
        if (this.down.get(input)) this.ups.set(input, { at, f: rec.f, t: rec.t, load })
        this.down.set(input, false)
        continue
      }
      const up = this.ups.get(input)
      this.ups.delete(input)
      this.down.set(input, true)
      if (!up) continue
      const exact = at !== null && up.at !== null && at >= up.at
      const gap = exact ? at - up.at : rec.t - up.t
      if (gap > PAIR_MS || paused) continue
      const near = this.frames.filter(frame => frame.f >= up.f - 1)
      const pair = { id: ++this.serial, at: new Date().toISOString(), t: round(rec.t), input, actions: this.actions.get(input),
        gapMs: round(gap), gapFrom: exact ? 'key events' : 'frames', sameFrame: up.f === rec.f, frameUp: up.f, frameDown: rec.f,
        frameMs: round(rec.dt), chance: round(chance(gap, this.frames.slice(-120).map(frame => frame.dt).filter(dt => dt <= PAUSED_MS)), 3),
        artificialHitch: near.some(frame => frame.x > 0), load: { ...load }, outcome: up.f === rec.f ? 'caught' : 'ok' }
      found.push(pair)
      this.waiting.push(pair)
      this.pairs.push(pair)
      if (this.pairs.length > MAX_PAIRS) { this.pairs.shift(); this.dropped.pairs++ }
      if (gap > ATTEMPT_MS) continue
      pair.counts = counts
      this.count(pair, 'attempts')
      this.count(pair, 'expectedCaught', pair.chance)
      for (const target of [this.total, counts]) {
        target.gapMs[bin(GAP_BINS, gap)]++
        if (target.shortestGapMs === null || gap < target.shortestGapMs) target.shortestGapMs = round(gap)
      }
    }
    return found
  }

  catch(pair, rec, sent, paused) {
    const reached = pair.actions.filter(action => sent.has(action))
    // A HUD that holds the key, or no scene around: nothing was sent, so nothing went wrong.
    if (!reached.length || paused) { pair.outcome = 'not sent to a scene'; return }
    pair.counts ??= this.mode().counts
    pair.physical = list(rec.e.filter(([input, state]) => input === pair.input && state !== 2).map(([, state]) => state ? 'Down' : 'Up'))
    pair.scene = reached.map(action => `${action}: ${list(sent.get(action))}`).join('; ')
    pair.speedBefore = this.frames.at(-2)?.v ?? null
    pair.harm = 'none'
    this.count(pair, 'caught')
    this.catches.push(pair)
    if (this.catches.length > MAX_CATCHES) { this.catches.shift(); this.dropped.catches++ }
    if (!reached.some(action => action !== 'IaWalk' && !this.scene.get(action) && this.held(action, rec))) {
      pair.outcome = 'caught, no harm'
      this.count(pair, 'harmless')
    }
    this.notify('caught', pair)
  }

  startStuck(action, rec, pair) {
    const { load, counts } = this.mode()
    const stuck = { action, pair, input: pair?.input ?? rec.h.find(input => this.actions.get(input)?.includes(action)),
      from: rec.t, ms: 0, stoodMs: 0, move: MOVES.has(action), before: Math.max(0, this.frames.at(-2)?.v[0] ?? 0),
      slowest: null, otherMoves: false, counted: false, counts: pair?.counts ?? counts, load: { ...load } }
    this.stuck.set(action, stuck)
  }

  continueStuck(action, stuck, rec) {
    const held = this.held(action, rec)
    if (!held && !rec.h.some(input => this.actions.get(input)?.includes(action))) {
      stuck.ms = rec.t - stuck.from
      return this.endStuck(action, stuck, 'key released')
    }
    if (!held) return this.endStuck(action, stuck, 'keys taken by the interface')
    // A new press in this very frame ends it below; the avatar stood until now all the same.
    stuck.ms = rec.t - stuck.from
    if (stuck.move) {
      const speed = Math.max(...rec.v)
      stuck.slowest = Math.min(stuck.slowest ?? Infinity, rec.v[0])
      if (speed < STANDING) stuck.stoodMs += rec.dt
      stuck.otherMoves ||= [...MOVES].some(other => other !== action && this.held(other, rec) && this.scene.get(other))
    }
    if (!stuck.counted) {
      stuck.counted = true
      this.count(stuck, stuck.pair ? 'stuck' : 'stuckOther')
    }
    if (stuck.pair && stuck.stoodMs && !stuck.stood) {
      stuck.stood = true
      this.count(stuck, 'stood')
    }
    this.notify('stuck', stuck)
  }

  endStuck(action, stuck, ended) {
    this.stuck.delete(action)
    const harm = !stuck.counted ? 'none' : stuck.stoodMs ? 'stood' : !stuck.move ? 'scene thought it was released'
      : stuck.otherMoves ? 'wrong direction' : stuck.slowest < KEPT * stuck.before ? 'slowed' : 'none'
    const result = { action, input: stuck.input, ms: round(stuck.ms, 0), endedBy: ended, harm,
      stoodMs: stuck.move ? round(stuck.stoodMs, 0) : null, slowestMps: round(stuck.slowest, 2), beforeMps: round(stuck.before, 2) }
    stuck.result = result
    if (stuck.pair) {
      (stuck.pair.stuck ??= []).push(result)
      if (harm !== 'none') stuck.pair.harm = harm
      if (harm === 'none' && stuck.pair.harm === 'none') this.count(stuck, 'harmless')
      stuck.pair.outcome = stuck.counted ? 'stuck' : 'caught, no harm'
    } else if (stuck.counted) {
      const row = { at: new Date().toISOString(), t: round(stuck.from), load: stuck.load, ...result }
      this.others.push(row)
      if (this.others.length > MAX_CATCHES) this.others.shift()
      this.fresh.push({ kind: 'stuck without a catch', ...row })
    }
    this.notify('released', stuck)
  }

  // A pair is written once the frames after it and its consequences are known.
  settle(rec) {
    this.waiting = this.waiting.filter(pair => {
      if (rec.f < pair.frameDown + 2) return true
      pair.framesAroundMs ??= this.frames.filter(frame => frame.f >= pair.frameUp - 2 && frame.f <= pair.frameDown + 2).slice(0, 80)
        .map(frame => round(frame.dt))
      if ([...this.stuck.values()].some(stuck => stuck.pair === pair)) return true
      this.fresh.push(this.plain(pair))
      return false
    })
  }

  plain({ counts, ...pair }) { return pair }

  takeFresh() { return this.fresh.splice(0) }

  summary() {
    const shown = counts => ({ ...counts, seconds: round(counts.seconds), expectedCaught: round(counts.expectedCaught, 2),
      frameMs: Object.fromEntries(labels(FRAME_BINS).map((label, i) => [label, counts.frameMs[i]])),
      gapMs: Object.fromEntries(labels(GAP_BINS).map((label, i) => [label, counts.gapMs[i]])) })
    return { total: shown(this.total), byMode: Object.fromEntries(Object.entries(this.modes).map(([name, counts]) => [name, shown(counts)])),
      dropped: this.dropped }
  }

  export() {
    return { ...this.summary(), catches: this.catches.map(this.plain), stuckWithoutCatch: this.others, pairs: this.pairs.map(this.plain) }
  }
}
