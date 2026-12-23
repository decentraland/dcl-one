// What filled the slow frames of a trace. A frame is slow for one reason at a time: the engine's
// thread or the renderer's was working, or it was waiting for somebody who was. So each moment of a
// slow frame goes to the function that kept the frame waiting then, and the shares of a frame add
// up to all of it. Recording slows the client down: shares are what it can tell, never times to
// compare with another run.
import type { Phase } from '../driver/run-scenario.ts'
import { crateOf, nameWithTypes, plainName } from './function-name.ts'
import { indexAt, type Thread, type Timeline, type Trace, whatAt } from './trace.ts'

/** The engine counts a frame as a hiccup from here on. */
export const SLOW_FRAME_MS = 50
const STEP_US = 1000

export type Place = 'engine' | 'renderer' | 'task pool' | 'scene' | 'page' | 'GPU process' | 'nobody'

export interface Cause {
  /** Whose thread it ran on. */
  place: Place
  /** The system, or the function when no system ran it. */
  what: string
  /** The functions below it that hold most of its time, outermost first. */
  inside: string[]
  /** It waited there while no thread that could work for it did. */
  waiting: boolean
  /** Of the slow frames' time. */
  share: number
  /** How many of the slow frames it is in for a tenth of their time or more. */
  frames: number
}

export interface SlowFrame {
  /** From the phase's start; 0 for one that was under way. */
  atMs: number
  /** All of it, also what lies outside the phase. */
  ms: number
  causes: Pick<Cause, 'place' | 'what' | 'waiting' | 'share'>[]
}

export interface ExplainedPhase {
  name: string
  frames: number
  longestMs: number
  slow: number
  /** The slow frames' time in the phase, all together. */
  slowMs: number
  causes: Cause[]
  /** The slowest first. */
  worst: SlowFrame[]
}

export interface Explained {
  phases: ExplainedPhase[]
  /** What the trace does not hold, so what these phases may be missing. */
  missing: string[]
}

export class NoNamesError extends Error {
  constructor(named: boolean) {
    super(named ? "the trace names functions, but not the ones that tell the engine's threads apart: this tool has to learn the engine's new names" : 'the trace shows no engine function by its name: this needs a build with function names')
    this.name = 'NoNamesError'
  }
}

/** What only passes the work on: a cause is looked for below it. */
const PLUMBING = new Set(
  ('std core alloc __rustc hashbrown parking event_listener wasm_bindgen wasm_bindgen_futures js_sys web_sys winit bevy_winit bevy_app bevy_ecs bevy_tasks bevy_internal ' +
    'async_task async_executor async_channel concurrent_queue futures_lite futures_core futures_util').split(' ')
)
const PASSES_ON = /^bevy_render::(?:pipelined_rendering::(?:PipelinedRenderingPlugin::cleanup|renderer_extract)|initialize_render_app|extract)$/
/** The browser's names for what is no function, a tuple's methods and the glue of the page. */
const GLUE = /^(?:\(.*|real|js-to-wasm\b.*|wasm-to-js\b.*|wasm_bindgen_.*|__bevy_.*|__wbindgen_.*)?$/
const COMPILING = '(compiling)'
const BROWSER: Record<string, string> = { '(program)': 'inside the browser', [COMPILING]: 'WebAssembly compilation', '(garbage collector)': 'JavaScript garbage collection' }
const SCHEDULER = "Bevy's own machinery"
/** The GPU process waiting for the GPU to take its commands. */
const GPU_WAIT = /::WaitForCommandsToBeScheduled\b/
const WAIT = /^(?:parking::Inner::park|parking::Parker::park\w*|std::thread::.*park\w*|std::sys::sync::.*(?:::wait|::wait_timeout|::lock_contended|futex_wait)|.*Atomics\.wait)$/

interface Frame {
  /** The function; for one that runs a Bevy system, the system. */
  name: string
  /** It only passes the work on. */
  passes: boolean
}

function frameOf(name: string): Frame {
  const system = systemOf(name)
  const known = (one: string): boolean => PLUMBING.has(crateOf(one) ?? '')
  if (system !== undefined && !known(system)) return { name: system, passes: GLUE.test(system) || PASSES_ON.test(system) }
  const plain = plainName(name)
  return { name: plain, passes: GLUE.test(plain) || PASSES_ON.test(plain) || known(plain) }
}

/** The system in a wrapper's type: the last argument of its `FunctionSystem`. */
function systemOf(name: string): string | undefined {
  const at = name.indexOf('FunctionSystem<')
  if (at < 0) return
  let depth = 0
  let from = at + 'FunctionSystem<'.length
  for (let index = from; index < name.length; index++) {
    const char = name[index]
    if ('<([{'.includes(char!)) depth++
    else if (char === ',' && depth === 0) from = index + 1
    else if ('>)]}'.includes(char!) && name[index - 1] !== '-' && depth-- === 0) return nameWithTypes(name.slice(from, index).trim())
  }
}

/** One thread, with what each of its stacks means. */
class Stacks {
  readonly thread: Thread
  readonly #paths = new Map<number, Frame[]>()

  constructor(thread: Thread) {
    this.thread = thread
  }

  /** From the outermost function to the one running. */
  path(node: number): Frame[] {
    let path = this.#paths.get(node)
    if (!path) {
      const { name, parent } = this.thread.nodes.get(node)!
      path = [...(parent === undefined ? [] : this.path(parent)), frameOf(name)]
      this.#paths.set(node, path)
    }
    return path
  }

  runs(name: RegExp): boolean {
    for (const node of this.thread.nodes.values()) if (name.test(plainName(node.name))) return true
    return false
  }

  pathAt(at: number): Frame[] {
    const index = indexAt(this.thread.at, at)
    return index < 0 ? [] : this.#pathOf(index, at)
  }

  /** The browser's own time, told apart when it compiles. */
  #pathOf(index: number, at: number): Frame[] {
    const path = this.path(this.thread.node[index]!)
    const compiles = path.at(-1)?.name === '(program)' && whatAt(this.thread.compiling, at) !== undefined
    return compiles ? [...path.slice(0, -1), { name: COMPILING, passes: true }] : path
  }

  /** What it did between two moments, in steps short enough to look at the other threads for each. */
  *between(from: number, to: number): Generator<{ from: number; to: number; path: Frame[] }> {
    const { at } = this.thread
    for (let index = Math.max(0, indexAt(at, from)); index < at.length && at[index]! < to; index++) {
      const until = Math.min(to, at[index + 1] ?? to)
      for (let start = Math.max(from, at[index]!); start < until; start += STEP_US) {
        const end = Math.min(until, start + STEP_US)
        yield { from: start, to: end, path: this.#pathOf(index, (start + end) / 2) }
      }
    }
  }
}

type State = 'works' | 'schedules' | 'idle' | 'waits for a task' | 'waits for a scene' | 'waits for the renderer'

function stateOf(path: Frame[]): State {
  const leaf = path.at(-1)?.name
  if (leaf === undefined || leaf === '(idle)' || path.length < 2) return 'idle'
  if (!WAIT.test(leaf)) return blame(path).what === SCHEDULER ? 'schedules' : 'works'
  const waits = (name: string): boolean => path.some((frame) => frame.name.endsWith(name))
  if (waits('::renderer_extract')) return 'waits for the renderer'
  return waits('SceneReplies::wait') ? 'waits for a scene' : 'waits for a task'
}

/** Which system, or else which function, a stack's time belongs to, and what it called. */
export function blame(path: Frame[]): { what: string; below: string[] } {
  const [first, ...rest] = path.filter(({ passes }) => !passes).map(({ name }) => name)
  if (first === undefined) return { what: BROWSER[path.at(-1)!.name] ?? SCHEDULER, below: [] }
  const plain = first.replace(/<.*>$/, '')
  return { what: first, below: rest.filter((name, index) => name !== (rest[index - 1] ?? plain)) }
}

interface Tally {
  place: Place
  what: string
  waiting: boolean
  us: number
  /** How long each list of functions below it ran. */
  below: Map<string, { names: string[]; us: number }>
}

/** What to charge a slow frame's time to. */
class Account {
  readonly tallies = new Map<string, Tally>()

  add(place: Place, path: Frame[], us: number, waiting = false): void {
    const { what, below } = place === 'scene' ? sceneBlame(path) : blame(path)
    this.#add(place, what, below, us, waiting)
  }

  /** Time in which no thread of the page was working. */
  addElse({ gpu }: Roles, at: number, us: number): void {
    const does = whatAt(gpu, at)
    if (does === undefined) this.#add('nobody', 'nothing was working', [], us, false)
    else this.#add('GPU process', GPU_WAIT.test(does) ? 'the GPU itself' : does, [], us, false)
  }

  #add(place: Place, what: string, below: string[], us: number, waiting: boolean): void {
    const key = `${place} ${waiting} ${what}`
    let tally = this.tallies.get(key)
    if (!tally) this.tallies.set(key, (tally = { place, what, waiting, us: 0, below: new Map() }))
    tally.us += us
    const list = below.join('\n')
    const seen = tally.below.get(list)
    if (seen) seen.us += us
    else tally.below.set(list, { names: below, us })
  }

  /** Time the trace has no sample of. */
  addMissing(us: number): void {
    this.#add('nobody', 'not recorded', [], us, false)
  }

  merge(other: Account): void {
    for (const { place, what, waiting, below } of other.tallies.values()) {
      for (const { names, us } of below.values()) this.#add(place, what, names, us, waiting)
    }
  }

  sorted(): Tally[] {
    return [...this.tallies.values()].sort((a, b) => b.us - a.us)
  }
}

/** A scene's functions are its own: only the running one is named. */
function sceneBlame(path: Frame[]): { what: string; below: string[] } {
  return { what: "a scene's own code", below: path.slice(-1).map(({ name }) => name) }
}

/** The functions that hold more than half of a cause's time, each inside the one before it. */
function mostlyInside({ below, us }: Tally): string[] {
  const found: string[] = []
  let left = [...below.values()]
  for (let depth = 0; ; depth++) {
    const at = new Map<string, number>()
    for (const one of left) if (one.names[depth] !== undefined) at.set(one.names[depth]!, (at.get(one.names[depth]!) ?? 0) + one.us)
    const [name, most] = [...at].sort((a, b) => b[1] - a[1])[0] ?? []
    if (name === undefined || most! <= us / 2) return found
    found.push(name)
    left = left.filter(({ names }) => names[depth] === name)
  }
}

interface Roles {
  engine: Stacks
  renderer: Stacks
  pool: Stacks[]
  scenes: Stacks[]
  /** The page's own thread, which the HUD runs on. */
  page: Stacks | undefined
  gpu: Timeline
}

export function rolesOf({ threads, gpu }: Pick<Trace, 'threads' | 'gpu'>): Roles {
  const all = threads.map((thread) => new Stacks(thread))
  const engine = all.find((one) => one.runs(/^bevy_app::app::App::update$/))
  const renderer = all.find((one) => one.runs(/PipelinedRenderingPlugin::cleanup$/))
  if (!engine || !renderer) throw new NoNamesError(threads.some(({ nodes }) => [...nodes.values()].some(({ name, url }) => name.includes('::') && url.includes('webgpu_build_bg.wasm'))))
  const rest = all.filter((one) => one !== engine && one !== renderer)
  return {
    engine,
    renderer,
    gpu,
    // the export a pool's thread starts in, which keeps its name when the optimizer inlines the rest
    pool: rest.filter((one) => one.runs(/^__bevy_compute_worker_main$/)),
    scenes: rest.filter(({ thread }) => [...thread.nodes.values()].some(({ url }) => /\/sandbox_worker[^/]*\.js/.test(url))),
    page: rest.find(({ thread }) => thread.name === 'CrRendererMain' && thread.id.split(':')[0] === engine.thread.id.split(':')[0])
  }
}

/** Whoever does the work a thread is at: itself, or those it waits for. None when it waits for nobody
 *  who works, or is inside the browser, which may be a wait too. */
function workers({ pool, scenes }: Roles, place: 'engine' | 'renderer', path: Frame[], at: number): { place: Place; path: Frame[] }[] {
  const state = stateOf(path)
  if (state === 'works') return path.at(-1)!.name === '(program)' ? [] : [{ place, path }]
  if (state === 'idle' || state === 'waits for the renderer') return []
  const [whose, helpers] = state === 'waits for a scene' ? (['scene', scenes] as const) : (['task pool', pool] as const)
  const working = helpers.map((one) => one.pathAt(at)).filter((one) => stateOf(one) === 'works')
  if (working.length > 0) return working.map((path) => ({ place: whose, path }))
  return state === 'schedules' ? [{ place, path }] : []
}

/** Charge the time between two moments of a frame to what kept the frame waiting. */
function account(roles: Roles, from: number, to: number): Account {
  const { page } = roles
  const busy = (place: 'engine' | 'renderer'): number => {
    let us = 0
    for (const stretch of roles[place].between(from, to)) if (workers(roles, place, stretch.path, (stretch.from + stretch.to) / 2).length > 0) us += stretch.to - stretch.from
    return us
  }
  // the two work side by side, and the frame lasts as long as the busier one
  const [first, second] = busy('engine') >= busy('renderer') ? (['engine', 'renderer'] as const) : (['renderer', 'engine'] as const)
  const found = new Account()
  let missing = to - from
  for (const { from: start, to: end, path } of roles[first].between(from, to)) {
    const us = end - start
    missing -= us
    const middle = (start + end) / 2
    const other = roles[second].pathAt(middle)
    let working = workers(roles, first, path, middle)
    if (working.length === 0) working = workers(roles, second, other, middle)
    for (const one of working) found.add(one.place, one.path, us / working.length)
    if (working.length > 0) continue
    // nobody is known to work: say where each of them stood
    const stood = [{ place: first, path, state: stateOf(path) }, { place: second, path: other, state: stateOf(other) }]
    const inside = stood.find(({ state }) => state === 'works')
    const waits = stood.find(({ state }) => state === 'waits for a task' || state === 'waits for a scene')
    const own = page?.pathAt(middle) ?? []
    if (inside) found.add(inside.place, inside.path, us)
    else if (stateOf(own) === 'works') found.add('page', own, us)
    else if (waits) found.add(waits.place, waits.path, us, true)
    else found.addElse(roles, middle, us)
  }
  if (missing > 0) found.addMissing(missing)
  return found
}

/** The slow frames of the stretch between two marks. One that lies across a mark is of both sides if
 *  either has half of it or as much as makes a frame slow: a freeze must not fall between two. */
export function explainPhase(name: string, roles: Roles, frames: readonly number[], from: number, to: number, slowMs = SLOW_FRAME_MS): ExplainedPhase {
  const all = new Account()
  const counts = new Map<string, number>()
  const slow: SlowFrame[] = []
  let count = 0
  let total = 0
  let longest = 0
  frames.forEach((at, index) => {
    const before = frames[index - 1]
    if (before === undefined) return
    const [start, end] = [Math.max(before, from), Math.min(at, to)]
    const inside = end - start
    if (inside < (at - before) / 2 && inside <= slowMs * 1000) return
    count++
    longest = Math.max(longest, at - before)
    if (at - before <= slowMs * 1000) return
    const found = account(roles, start, end)
    all.merge(found)
    total += inside
    for (const [key, { us }] of found.tallies) if (us >= inside / 10) counts.set(key, (counts.get(key) ?? 0) + 1)
    slow.push({ atMs: (start - from) / 1000, ms: (at - before) / 1000, causes: found.sorted().slice(0, 3).map(({ place, what, waiting, us }) => ({ place, what, waiting, share: us / inside })) })
  })
  return {
    name,
    frames: count,
    longestMs: longest / 1000,
    slow: slow.length,
    slowMs: total / 1000,
    causes: all.sorted().map((tally) => ({
      place: tally.place,
      what: tally.what,
      inside: mostlyInside(tally),
      waiting: tally.waiting,
      share: tally.us / total,
      frames: counts.get(`${tally.place} ${tally.waiting} ${tally.what}`) ?? 0
    })),
    worst: slow.sort((a, b) => b.ms - a.ms).slice(0, 10)
  }
}

/** The marks a recording puts around the phase with this index. */
export const phaseMarks = (index: number): { from: string; to: string } => ({ from: `phase ${index} from`, to: `phase ${index} to` })

export function explain(trace: Trace, phases: readonly Pick<Phase, 'name' | 'error'>[]): Explained {
  const roles = rolesOf(trace)
  const recorded = Math.min(roles.engine.thread.at.at(-1) ?? 0, roles.renderer.thread.at.at(-1) ?? 0)
  const drawn = trace.frames.get(roles.renderer.thread.id) ?? []
  // a freeze at the end of the trace has no frame after it
  const frames = drawn.length > 0 && drawn.at(-1)! < recorded ? [...drawn, recorded] : drawn
  const missing: string[] = []
  const explained = phases.flatMap(({ name, error }, index) => {
    const marks = phaseMarks(index)
    const from = trace.marks.get(marks.from)
    const to = trace.marks.get(marks.to)
    if (from === undefined) {
      missing.push(`all of "${name}"`)
      return []
    }
    // a phase that failed has no end of its own
    if (to === undefined && error === undefined) missing.push(`the end of "${name}"`)
    return [explainPhase(name, roles, frames, from, to ?? trace.marks.get(phaseMarks(index + 1).from) ?? recorded)]
  })
  if (explained.length === 0) throw new Error('the trace has room for none of its phases: hold for less time, or explain a shorter scenario')
  return { phases: explained, missing }
}
