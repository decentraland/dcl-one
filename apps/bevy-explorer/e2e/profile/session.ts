// An open client that takes requests one by one: the scenario behind `perf open`. It lasts until it
// is told to close, so what runs any scenario also watches this one: a crash or a refused file ends
// it, and its client is closed whatever happens.
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { format } from 'node:util'
import { scrubCredentials } from '../driver/console.ts'
import type { DclDevClient } from '../driver/dcl-dev.ts'
import { withinBudget } from '../driver/evidence.ts'
import { place } from '../driver/places.ts'
import { safeName } from '../driver/report.ts'
import { type Measure, message, PANIC, type Phase, type Reading } from '../driver/run-scenario.ts'
import { defineScenario, type RunContext, type Scenario } from '../driver/scenario.ts'
import { sleep, until } from '../driver/wait.ts'
import { consoleLine } from '../driver/web.ts'
import type { TraceMeasure } from './explain-run.ts'
import { saveScenario, type Step } from './session-save.ts'
import { phaseLine, whole } from './summary.ts'
import { oneLine } from './text.ts'

export type Request =
  | { ask: 'go'; place: string }
  | { ask: 'do'; code: string; timeoutSeconds?: number }
  | { ask: 'look' }
  | { ask: 'logs'; pattern?: string; last: number }
  | { ask: 'start'; name: string; trace: boolean; gpuObjects: boolean }
  | { ask: 'stop' }
  | { ask: 'status' }
  | { ask: 'save'; file: string }
  | { ask: 'close' }

export interface Reply {
  ok: boolean
  /** For a reader. */
  text: string
  /** The same for a program, when there is more to it. */
  value?: unknown
  /** The errors of the page and its workers since the last reply, each told once in a session. */
  news: string[]
}

export interface SessionTools {
  client: Pick<DclDevClient, 'explorer' | 'messages' | 'facts' | 'screenshot' | 'redact'>
  /** The session's results folder. */
  out: string
  /** What measures every phase, and with `gpuObjects` counts what the GPU holds too. */
  readings(gpuObjects: boolean): Measure
  trace(): TraceMeasure
  /** The build's folder, when it is not the live page. */
  app?: string
  /** Why slow frames can't be explained on this build. */
  untraceable?: string
  /** A line of the page with the engine's functions named, where it only had their numbers. */
  readable?(text: string): string
  /** Keep the results of a profiled stretch, and give what they say. */
  results(folder: string, phase: Phase, startedAt: Date, trace?: TraceMeasure): Promise<{ text: string; value: unknown }>
}

/** A trip has limits of its own, below this one. */
const TRIP_LIMIT_S = 900
export const STEP_LIMIT_S = 300
const MOST_TEXT = 20_000
const MOST_NEWS = 8
const MOST_CONTROLS = 60
const LONGEST_LINE = 300
/** From this many lines on, a long reply is a list. */
const LIST_LINES = 50
const SHORT_LINE = 90
const SESSION_LIMIT_MS = 24 * 3600_000

/** Hands each phase to what was asked to measure it. */
class Switch implements Measure {
  next: Measure | undefined
  readonly #usual: Measure
  #now: Measure

  constructor(usual: Measure) {
    this.#usual = usual
    this.#now = usual
  }

  begin(): Promise<void> {
    this.#now = this.next ?? this.#usual
    this.next = undefined
    return this.#now.begin()
  }

  hold = (): void => this.#now.hold()
  end = (): Promise<Record<string, Reading>> => this.#now.end()
  taken = (): Record<string, Reading> => this.#now.taken()
  stop = (): Promise<void> => this.#now.stop()
}

/** A stretch that is being profiled. */
interface Window {
  name: string
  startedAt: Date
  /** What is done in it. */
  steps: Step[]
  /** When the last of them ended. */
  steppedAt: number
  trace?: TraceMeasure
  end(): void
  done: Promise<unknown>
}

/** What a request gives. */
interface Done {
  text: string
  value?: unknown
  /** What is saved of it. */
  step?: Step
}

type Snippet = (...scope: unknown[]) => Promise<unknown>

/** An expression gives its value. Anything else gives what it returns. */
export function snippet(code: string, names: readonly string[]): { run: Snippet; expression: boolean } {
  const compile = (body: string): Snippet => new AsyncFunction(...names, `'use strict';\n${body}`)
  try {
    return { run: compile(`return (${code}\n)`), expression: true }
  } catch {
    return { run: compile(code), expression: false }
  }
}

/** A console line starts with a command's name; `//` starts a comment. */
const CONSOLE_LINE = /^\/[a-z][\w-]*(?:\s|$)/i

/** A snippet's `console`, which puts what it says into `lines`. */
function consoleInto(lines: string[]): Console {
  const say = (...parts: unknown[]): void => void lines.push(format(...parts))
  return { ...console, log: say, info: say, warn: say, error: say, debug: say, dir: say }
}

const AsyncFunction = (async () => {}).constructor as new (...source: string[]) => Snippet

const sizeOf = (bytes: number): string => (bytes < 1024 ** 2 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`)

/** What a snippet gave, as a program can read it: bytes only by their size. */
function plain(value: unknown): unknown {
  const text = JSON.stringify(value, (_, one: unknown) => {
    const bytes = one as { type?: string; data?: unknown[] } | null
    if (one instanceof Uint8Array) return `(${sizeOf(one.byteLength)})`
    if (bytes?.type === 'Buffer' && Array.isArray(bytes.data)) return `(${sizeOf(bytes.data.length)})`
    if (typeof one === 'bigint') return String(one)
    return one
  })
  return text === undefined ? undefined : JSON.parse(text)
}

export class Session {
  readonly scenario: Scenario
  readonly measure: Switch
  readonly steps: Step[] = []
  readonly #tools: SessionTools
  readonly #phases: Phase[] = []
  readonly #ready = Promise.withResolvers<RunContext>()
  readonly #closing = Promise.withResolvers<void>()
  readonly #over = Promise.withResolvers<never>()
  readonly #vars: Record<string, unknown> = {}
  readonly #startedAt = Date.now()
  #steps: Promise<unknown> = Promise.resolve()
  #running: { what: string; since: number } | undefined
  #last: string | undefined
  #window: Window | undefined
  #windows = 0
  #pictures = 0
  #heard = 0
  /** Whether a saved step leaves the lobby. */
  #left = false
  readonly #told = new Set<string>()

  constructor(tools: SessionTools) {
    this.#tools = tools
    this.measure = new Switch(tools.readings(false))
    this.#over.promise.catch(() => {})
    // what the client said while it opened is no news
    this.#heard = tools.client.messages.all.length
    this.scenario = defineScenario({
      name: 'session',
      // it is told in the next reply: the client may well go on
      client: { panics: 'record' },
      timeoutMs: SESSION_LIMIT_MS,
      run: async (context) => {
        this.#ready.resolve(context)
        await this.#closing.promise
      }
    })
  }

  /** Whether a request is being worked on. */
  get busy(): boolean {
    return this.#running !== undefined
  }

  /** What is being profiled. */
  get profiling(): string | undefined {
    return this.#window?.name
  }

  readonly onPhase = (phase: Phase): void => void this.#phases.push(phase)

  /** End the scenario, whatever it is doing. */
  close(): void {
    this.ended('it was closed')
    this.#closing.resolve()
  }

  /** Answer everyone who waits: a step may never end by itself, and a reply that is still due would
   *  hold the process. */
  ended(why: string): void {
    this.#over.reject(new Error(`the session ended: ${why}`))
  }

  async answer(request: Exclude<Request, { ask: 'close' }>): Promise<Reply> {
    let said: Done
    let ok = true
    try {
      said = await this.#do(request)
    } catch (error) {
      ok = false
      said = { text: message(error) }
    }
    const { redact } = this.#tools.client
    const text = redact(said.text)
    const value = said.value === undefined ? undefined : (JSON.parse(redact(JSON.stringify(said.value))) as unknown)
    return { ok, text: shortened(text), ...(value === undefined ? {} : { value }), news: this.#news() }
  }

  async #do(request: Exclude<Request, { ask: 'close' }>): Promise<Done> {
    switch (request.ask) {
      case 'status':
        return this.#status()
      case 'look':
        return this.#look()
      case 'logs':
        return this.#logs(request)
      case 'go':
        return this.#step(`go ${request.place}`, TRIP_LIMIT_S, (context) => this.#go(context, request.place))
      case 'do':
        return this.#step(`do ${firstLine(request.code)}`, request.timeoutSeconds ?? STEP_LIMIT_S, (context) => this.#run(context, request.code.trim()))
      case 'start':
        return this.#step(`profile start ${request.name}`, STEP_LIMIT_S, (context) => this.#start(context, request))
      case 'stop':
        return this.#step('profile stop', TRIP_LIMIT_S, () => this.#stop())
      case 'save':
        return this.#step(`save ${request.file}`, STEP_LIMIT_S, () => this.#save(request.file))
    }
  }

  /** One after another: a player does one thing at a time. */
  #step(what: string, limitSeconds: number, work: (context: RunContext) => Promise<Done>): Promise<Done> {
    const step = this.#steps.then(async () => {
      const context = await Promise.race([this.#ready.promise, this.#over.promise])
      const since = Date.now()
      this.#running = { what, since }
      const { entered } = context
      const after = (): string => `after ${((Date.now() - since) / 1000).toFixed(1)} s`
      try {
        const done = await withinBudget(Promise.race([this.#over.promise, work(context)]), limitSeconds * 1000, `"${what}"; it may still go on`)
        this.#last = `${what}: done ${after()}`
        // only now: one that was given up on would fail again
        if (done.step) this.#record(done.step, !entered && context.entered)
        return done
      } catch (error) {
        this.#last = `${what}: failed ${after()}: ${firstLine(message(error), LONGEST_LINE)}`
        throw error
      } finally {
        this.#running = undefined
        if (this.#window) this.#window.steppedAt = Date.now()
      }
    })
    this.#steps = step.catch(() => {})
    return step
  }

  /** The trip that leaves the lobby is the first that is saved: one before it may have failed after
   *  the player was out. */
  #record(step: Step, entered: boolean): void {
    ;(this.#window?.steps ?? this.steps).push(step.kind === 'go' ? { ...step, first: !this.#left } : step)
    this.#left ||= entered || step.kind === 'go'
  }

  async #go(context: RunContext, name: string): Promise<Done> {
    const to = place(name)
    const phases = this.#phases.length
    const startedAt = Date.now()
    await (context.entered ? context.travel(to) : context.enter(to))
    const phase = this.#phases[phases]
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
    const at = await this.#place()
    const { readings } = phase ?? {}
    const files = readings ? [`engine ${whole(readings.engineMiB?.value)} MiB, ${whole(readings.filesDownloaded?.value)} files downloaded and ${whole(readings.filesCached?.value)} cached`] : []
    return { text: [`at ${at.text}, after ${seconds} s`, ...(phase ? [phaseLine(phase).trim()] : []), ...files].join('\n'), value: { ...at.value, ...(phase ? { phase } : {}) }, step: { kind: 'go', place: name, first: false } }
  }

  async #run(context: RunContext, code: string): Promise<Done> {
    if (CONSOLE_LINE.test(code)) {
      const reply = await context.explorer.run(code)
      return { text: reply === '' ? 'done' : reply, value: asJson(reply), step: { kind: 'line', line: code } }
    }
    const said: string[] = []
    // a copy of `entered` would stay as it is now
    const { entered: _, ...tools } = context
    const scope: Record<string, unknown> = { ...tools, console: consoleInto(said), artifact: (name: string, content: Uint8Array | string) => this.#keep(safeName(name), content), place, sleep, until, vars: this.#vars }
    const written = code.replace(/;+$/, '')
    const { run, expression } = snippet(written, Object.keys(scope))
    const gave = await run(...Object.values(scope)).catch((error: unknown) => {
      const why = withMethods(error, scope)
      throw said.length > 0 ? new Error([...said, message(why)].join('\n'), { cause: error }) : why
    })
    const value = gave instanceof Uint8Array ? await this.#keep(`picture-${++this.#pictures}.${kindOf(gave)}`, gave) : plain(gave)
    if (value !== undefined) said.push(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
    return { text: said.join('\n') || 'done', value, step: { kind: 'code', code: written, expression } }
  }

  async #keep(name: string, content: Uint8Array | string): Promise<string> {
    await mkdir(this.#tools.out, { recursive: true })
    const file = path.join(this.#tools.out, name)
    await writeFile(file, typeof content === 'string' ? this.#tools.client.redact(content) : content)
    return file
  }

  async #place(): Promise<{ text: string; value: Record<string, unknown> }> {
    const { explorer } = this.#tools.client
    const state = await explorer.worldState()
    if (!state.inWorld || !state.position) return { text: 'the lobby', value: { inWorld: false } }
    const { sceneHash, state: loading } = await explorer.sceneState()
    const title = (await explorer.liveScenes()).find(({ hash }) => hash === sceneHash)?.title
    const realm = oneLine(state.realmName ?? state.realm)
    const [x, y, z] = state.position.map((one) => Math.round(one * 10) / 10) as [number, number, number]
    const parcel = `${Math.floor(x / 16)},${Math.floor(z / 16)}`
    const scene = title === undefined ? `no scene (${loading})` : `${title ? `"${oneLine(title)}"` : 'a scene without a title'}${loading === 'running' ? '' : ` (${loading})`}`
    return { text: `${scene} in ${realm}, parcel ${parcel}, position ${x} ${y} ${z}`, value: { inWorld: true, realm, parcel, position: [x, y, z], scene: title ?? null, sceneHash, sceneState: loading } }
  }

  /** What a player would see now. A part that can't be read says so, and the others still come. */
  async #look(): Promise<{ text: string; value: unknown }> {
    const { explorer } = this.#tools.client
    const value: Record<string, unknown> = {}
    const lines: string[] = []
    const part = async (name: string, read: () => Promise<{ text: string; value: unknown }>): Promise<void> => {
      const one = await read().catch((error: unknown) => ({ text: `not read: ${message(error).split('\n')[0]}`, value: null }))
      value[name] = one.value
      lines.push(`${name}: ${one.text}`)
    }
    await part('picture', async () => {
      const file = await this.#keep(`look-${++this.#pictures}.jpg`, await this.#tools.client.screenshot())
      return { text: file, value: file }
    })
    await part('place', () => this.#place())
    await part('players', async () => {
      const others = (await explorer.avatarState('all')).filter(({ kind }) => kind === 'otherPlayer').length
      return { text: `${others} other${others === 1 ? '' : 's'}`, value: others }
    })
    await part('engine', async () => {
      const { fps, engineMemoryMiB, entityCount } = await explorer.json<{ fps: number | null; engineMemoryMiB: number | null; entityCount: number | null }>('/performance_state')
      return { text: `${whole(fps)} frames a second, ${whole(engineMemoryMiB)} MiB, ${whole(entityCount)} entities`, value: { fps, engineMemoryMiB, entityCount } }
    })
    await part('controls', async () => {
      const controls = (await explorer.hud.list()).filter(({ name, role }) => name && role !== 'tooltip')
      const all = counted(controls.map(({ role, name }) => `${role} "${oneLine(name)}"`))
      const more = all.length > MOST_CONTROLS ? [`and ${all.length - MOST_CONTROLS} more: perf do "explorer.hud.list()"`] : []
      return { text: [...all.slice(0, MOST_CONTROLS), ...more].join(', ') || 'none', value: controls }
    })
    return { text: lines.join('\n'), value }
  }

  #logs({ pattern, last }: { pattern?: string; last: number }): { text: string; value: unknown } {
    let wanted: RegExp | undefined
    try {
      wanted = pattern === undefined ? undefined : new RegExp(pattern, 'i')
    } catch (error) {
      throw new Error(`the pattern can't be read: ${message(error)}`)
    }
    const { client, readable = (text) => text } = this.#tools
    const all = client.messages.all.map((said) => readable(consoleLine(said))).filter((line) => !wanted || wanted.test(line))
    const lines = all.slice(-last)
    // a panic comes with its stack, once for those that are alike
    const stacks = new Set<string>()
    let cut = false
    const shown = lines.map((line) => {
      const [first, ...stack] = line.split('\n')
      const rest = stack.join('\n')
      if (PANIC.test(line) && !stacks.has(rest)) return stacks.add(rest) && line
      cut ||= first!.length > LONGEST_LINE
      return firstLine(line, LONGEST_LINE)
    })
    // what doesn't fit is left out from the start: the newest lines tell what just happened
    const kept = shown.slice(-1)
    let room = MOST_TEXT - 200 - (kept[0]?.length ?? 0)
    for (const line of shown.slice(0, -1).reverse()) {
      if ((room -= line.length + 1) < 0) break
      kept.unshift(line)
    }
    const more = all.length > kept.length ? [`(the last ${kept.length.toLocaleString('en-US')} of ${all.length.toLocaleString('en-US')} lines)`] : []
    return { text: [...more, ...kept, ...(cut ? ['(long lines are cut: --json has them whole)'] : [])].join('\n') || 'no such line', value: lines }
  }

  #news(): string[] {
    const { all } = this.#tools.client.messages
    const before = new Set(this.#told)
    const told: string[] = []
    for (const { kind, text } of all.slice(this.#heard)) {
      const panicked = PANIC.test(text)
      if (!panicked && !['error', 'exception', 'crash', 'assert'].includes(kind)) continue
      // the page reports a panic once more, after the engine did
      if (text.startsWith(REPORTED) && all.some((other) => other.text.startsWith(text.slice(REPORTED.length).split('\n')[0]!))) continue
      const line = scrubCredentials(this.#tools.client.redact(panicked ? panicLine(text) : firstLine(text, LONGEST_LINE)))
      if (before.has(line) && !panicked) continue
      this.#told.add(line)
      told.push(line)
    }
    this.#heard = all.length
    // a panic must not be lost among the others
    const lines = counted(told.sort((a, b) => Number(PANIC.test(b)) - Number(PANIC.test(a))))
    return lines.length > MOST_NEWS ? [...lines.slice(0, MOST_NEWS), `and ${lines.length - MOST_NEWS} more: pnpm run perf logs error`] : lines
  }

  #status(): { text: string; value: unknown } {
    const { facts } = this.#tools.client
    const minutes = Math.round((Date.now() - this.#startedAt) / 60_000)
    const running = this.#running && `${this.#running.what}, for ${Math.round((Date.now() - this.#running.since) / 1000)} s`
    const value = {
      version: facts.version,
      open: true,
      openMinutes: minutes,
      running: running ?? null,
      last: this.#last ?? null,
      profiling: this.#window ? { name: this.#window.name, kind: this.#window.trace ? 'trace' : 'readings', startedAt: this.#window.startedAt.toISOString() } : null,
      slowFrames: this.#tools.untraceable ?? 'can be explained',
      steps: this.steps.length + (this.#window?.steps.length ?? 0),
      results: this.#tools.out
    }
    const lines = [
      `open for ${minutes} min: ${facts.version}, ${facts.browser}`,
      `running: ${running ?? 'nothing'}`,
      `last: ${this.#last ?? 'nothing yet'}`,
      ...(this.#window ? [`profiling: "${this.#window.name}" since ${this.#window.startedAt.toLocaleTimeString('en-GB')}${this.#window.trace ? ', with a trace' : ''}`] : []),
      `slow frames: ${value.slowFrames}`,
      `steps to save: ${value.steps}`,
      `results: ${value.results}`
    ]
    return { text: lines.join('\n'), value }
  }

  async #start(context: RunContext, { name, trace, gpuObjects }: { name: string; trace: boolean; gpuObjects: boolean }): Promise<{ text: string }> {
    if (this.#window) throw new Error(`"${this.#window.name}" is being profiled: end it first with perf profile stop`)
    if (trace && this.#tools.untraceable) throw new Error(this.#tools.untraceable)
    const tracing = trace ? this.#tools.trace() : undefined
    this.measure.next = tracing ?? this.#tools.readings(gpuObjects)
    const begun = Promise.withResolvers<void>()
    const end = Promise.withResolvers<void>()
    const done = context.phase(name, {}, () => {
      begun.resolve()
      return end.promise
    })
    done.catch(() => {})
    try {
      await Promise.race([begun.promise, done])
    } catch (error) {
      // a trace that goes on without its phase would refuse the next one
      await tracing?.finish()
      throw error
    } finally {
      this.measure.next = undefined
    }
    this.#window = { name, startedAt: new Date(), steps: [], steppedAt: Date.now(), trace: tracing, end: end.resolve, done }
    return { text: tracing ? `recording "${name}". A trace of a busy place is full after about 40 s: do what is slow, then perf profile stop` : `measuring "${name}". Frame times need 30 s or more; end it with perf profile stop` }
  }

  async #stop(): Promise<{ text: string; value: unknown }> {
    const window = this.#window
    if (!window) throw new Error('nothing is being profiled: perf profile start')
    const holdSeconds = Math.round((Date.now() - window.steppedAt) / 1000)
    const phases = this.#phases.length
    this.#window = undefined
    // the saved scenario has it although its results may fail
    this.steps.push({ kind: 'profile', name: window.name, holdSeconds, steps: window.steps })
    window.end()
    await window.done
    await window.trace?.finish()
    const folder = path.join(this.#tools.out, `${++this.#windows}-${safeName(window.name)}`)
    const { text, value } = await this.#tools.results(folder, this.#phases[phases]!, window.startedAt, window.trace)
    return { text: `${text}\n  results in ${folder}`, value }
  }

  async #save(file: string): Promise<{ text: string; value: unknown }> {
    if (this.#window) throw new Error(`"${this.#window.name}" is being profiled: end it first with perf profile stop`)
    if (this.steps.length === 0) throw new Error('nothing was done yet that could be saved')
    const { app, client } = this.#tools
    await saveScenario(this.steps, file, client.redact)
    return { text: `${this.steps.length} step${this.steps.length === 1 ? '' : 's'} in ${file}. It waits only for what its steps wait for: see that it passes with\n  pnpm run perf check ${quotedPath(file)}${app ? ` --app ${quotedPath(app)}` : ''}`, value: file }
  }
}

function firstLine(text: string, most = 100): string {
  const line = text.trim().split('\n')[0]!
  return line.length > most ? `${line.slice(0, most)}…` : line
}

/** How the page's own report of a panic begins (engine/boot.js). */
const REPORTED = '[engine error] panic '

/** Where a panic was and what it said, which are two lines. */
function panicLine(text: string): string {
  const [where, why] = text.split('\n').map((line) => line.trim()).filter(Boolean)
  return firstLine(why === undefined || why === 'Stack:' ? where! : `${where} ${why}`, LONGEST_LINE)
}

/** A list keeps all its lines, each cut, before any of it is left out. */
function shortened(text: string): string {
  if (text.length <= MOST_TEXT) return text
  const lines = text.split('\n')
  const list = lines.map((line) => (line.length > SHORT_LINE ? `${line.slice(0, SHORT_LINE)}…` : line)).join('\n')
  if (lines.length >= LIST_LINES && list.length <= MOST_TEXT) return `${list}\n(long lines are cut: --json has them whole)`
  return `${text.slice(0, MOST_TEXT)}\n… cut here: ${text.length.toLocaleString('en-US')} characters in all. Ask for less, or keep it with artifact(name, text)`
}

const quotedPath = (file: string): string => (/^[\w./\\:-]+$/.test(file) ? file : `"${file}"`)

/** A method that is not there: with those that are. */
function withMethods(error: unknown, scope: Readonly<Record<string, unknown>>): unknown {
  const called = error instanceof TypeError && /^(\w+(?:\.\w+)*)\.\w+ is not a function$/.exec(error.message)
  if (!called) return error
  let object: unknown = called[1]!.split('.').reduce<unknown>((of, name) => (of as Record<string, unknown> | undefined)?.[name], scope)
  if (typeof object !== 'object' || object === null || Array.isArray(object)) return error
  const names = new Set<string>()
  for (; object && object !== Object.prototype; object = Object.getPrototypeOf(object)) {
    for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(object))) if (typeof value === 'function' && name !== 'constructor') names.add(name)
  }
  return names.size > 0 ? new TypeError(`${error.message}. It has ${[...names].sort().join(', ')}`) : error
}

/** Each line once, with how often it came. */
function counted(lines: readonly string[]): string[] {
  const counts = new Map<string, number>()
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1)
  return [...counts].map(([line, count]) => (count > 1 ? `${line} (${count} times)` : line))
}

function asJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function kindOf(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'png'
  return bytes[0] === 0xff && bytes[1] === 0xd8 ? 'jpg' : 'bin'
}
