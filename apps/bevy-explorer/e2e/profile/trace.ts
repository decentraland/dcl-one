// Reads a Chrome trace: the marks put in it, when each frame was drawn, and what every thread of the
// page was doing, sample by sample. A trace of a minute is larger than a string can be, so it is
// read line by line: Chrome writes an event on each.
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { createGunzip } from 'node:zlib'

/** What `trace` has to record for `readTrace`. */
export const TRACE_CATEGORIES = ['devtools.timeline', 'disabled-by-default-v8.cpu_profiler', 'v8.wasm', 'gpu', 'gpu.dawn', '__metadata'] as const

export interface StackNode {
  /** The function as the browser names it: a Rust function's whole path, when the build has names. */
  name: string
  url: string
  parent: number | undefined
}

/** A thread's samples in the order of time, in microseconds of the trace's clock. Each lasts until
 *  the next. */
export interface Thread {
  id: string
  /** Chrome's name for it: every worker has the same one. */
  name: string
  nodes: Map<number, StackNode>
  at: number[]
  node: number[]
  /** When the browser compiled WebAssembly on it, or waited there for another thread that did. */
  compiling: Timeline
}

/** What went on from each moment to the next: the innermost of the events under way, or nothing. */
export interface Timeline {
  at: number[]
  what: (string | undefined)[]
}

export interface Trace {
  marks: Map<string, number>
  /** When each thread was given an animation frame to draw, by the thread's id. */
  frames: Map<string, number[]>
  threads: Thread[]
  /** The main thread of the browser's GPU process, which every page's graphics go through. */
  gpu: Timeline
}

interface TraceEvent {
  name: string
  cat: string
  ph: string
  pid: number
  tid: number
  ts: number
  dur?: number
  id?: string
  args: {
    name?: string
    sync_id?: string
    data?: {
      startTime?: number
      timeDeltas?: number[]
      cpuProfile?: { nodes?: { id: number; parent?: number; callFrame: { functionName: string; url?: string } }[]; samples?: number[] }
    }
  }
}

const READ = /"name":"(?:thread_name|clock_sync|FireAnimationFrame|Profile|ProfileChunk|wasm\.[^"]*)"|"cat":"gpu\b/

/** `names` are those of the engine's functions, for one that doesn't carry them. */
export async function readTrace(file: string, names?: readonly string[]): Promise<Trace> {
  const lines = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity })
  return parseTrace(lines, names)
}

/** The engine's own file: a scene's runtime has functions of the same numbers. */
const ENGINE = /\/engine\/pkg\/webgpu_build_bg\.wasm/

export async function parseTrace(lines: AsyncIterable<string> | Iterable<string>, engineNames: readonly string[] = []): Promise<Trace> {
  const nameOf = (name: string, url: string): string => {
    const [, index] = /^wasm-function\[(\d+)\]$/.exec(name) ?? []
    return (index !== undefined && ENGINE.test(url) && engineNames[Number(index)]) || name
  }
  const marks = new Map<string, number>()
  const frames = new Map<string, number[]>()
  const names = new Map<string, string>()
  const events = { wasm: new Map<string, Span[]>(), gpu: new Map<string, Span[]>() }
  const profiles = new Map<string, { thread: Thread; at: number }>()
  for await (const line of lines) {
    if (!READ.test(line)) continue
    // the last event shares its line with the end of the list
    const event = JSON.parse(line.replace(/^\{"traceEvents":\[/, '').replace(/(?:,|\](?:\}|,"metadata":.*))\s*$/, '')) as TraceEvent
    const thread = `${event.pid}:${event.tid}`
    const { data, sync_id: mark } = event.args
    if (event.name === 'thread_name') {
      names.set(thread, event.args.name ?? '')
    } else if (event.name === 'clock_sync') {
      if (mark !== undefined) marks.set(mark, event.ts)
    } else if (event.name === 'FireAnimationFrame') {
      if (!frames.has(thread)) frames.set(thread, [])
      frames.get(thread)!.push(event.ts)
    } else if (event.name === 'Profile') {
      profiles.set(`${event.pid}:${event.id}`, { thread: { id: thread, name: '', nodes: new Map(), at: [], node: [], compiling: NOTHING }, at: data?.startTime ?? event.ts })
    } else if (event.name === 'ProfileChunk') {
      const profile = profiles.get(`${event.pid}:${event.id}`)
      if (!profile) continue
      for (const { id, parent, callFrame } of data?.cpuProfile?.nodes ?? []) {
        const url = callFrame.url ?? ''
        profile.thread.nodes.set(id, { name: nameOf(callFrame.functionName, url), url, parent })
      }
      const samples = data?.cpuProfile?.samples ?? []
      samples.forEach((node, index) => {
        profile.at += data!.timeDeltas?.[index] ?? 0
        profile.thread.at.push(profile.at)
        profile.thread.node.push(node)
      })
    } else if (event.dur) {
      const kind = events[event.name.startsWith('wasm.') ? 'wasm' : 'gpu']
      if (!kind.has(thread)) kind.set(thread, [])
      kind.get(thread)!.push({ from: event.ts, to: event.ts + event.dur, name: event.name })
    }
  }
  for (const times of frames.values()) times.sort((a, b) => a - b)
  const gpu = [...events.gpu].find(([thread]) => names.get(thread) === 'CrGpuMain')?.[1] ?? []
  return {
    marks,
    frames,
    gpu: timeline(gpu),
    threads: [...profiles.values()].map(({ thread }) => inOrder({ ...thread, name: names.get(thread.id) ?? '', compiling: timeline(events.wasm.get(thread.id) ?? []) }))
  }
}

interface Span {
  from: number
  to: number
  name: string
}

const NOTHING: Timeline = { at: [], what: [] }

/** A thread's events lie side by side or one inside the other. */
function timeline(spans: Span[]): Timeline {
  const at: number[] = []
  const what: (string | undefined)[] = []
  const say = (moment: number, name: string | undefined): void => {
    if (at.at(-1) === moment) what[what.length - 1] = name
    else at.push(moment), what.push(name)
  }
  const open: Span[] = []
  const closeUntil = (moment: number): void => {
    while (open.length > 0 && open.at(-1)!.to <= moment) say(open.pop()!.to, open.at(-1)?.name)
  }
  for (const span of spans.sort((a, b) => a.from - b.from || b.to - a.to)) {
    closeUntil(span.from)
    open.push(span)
    say(span.from, span.name)
  }
  closeUntil(Infinity)
  return { at, what }
}

/** The last of `times` that is not after `at`, by its index; -1 before the first. */
export function indexAt(times: readonly number[], at: number): number {
  let low = 0
  let high = times.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (times[middle]! <= at) low = middle + 1
    else high = middle
  }
  return low - 1
}

export const whatAt = ({ at, what }: Timeline, moment: number): string | undefined => what[indexAt(at, moment)]


/** V8 may write a sample after a later one. */
function inOrder(thread: Thread): Thread {
  if (thread.at.every((at, index) => index === 0 || at >= thread.at[index - 1]!)) return thread
  const order = thread.at.map((_, index) => index).sort((a, b) => thread.at[a]! - thread.at[b]!)
  return { ...thread, at: order.map((index) => thread.at[index]!), node: order.map((index) => thread.node[index]!) }
}
