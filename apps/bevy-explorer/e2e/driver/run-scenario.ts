// Runs a scenario on a client that stands in the lobby: the context its `run` gets, the phases it
// recorded, and every way it can end (its own error, a crash, a panic, its time limit).
import { failureEvidence, withinBudget } from './evidence.ts'
import type { Explorer, WorldState } from './explorer.ts'
import { waitFirstRingReady } from './loading-time.ts'
import { ClientGoneError } from './console.ts'
import type { ArrivalOptions, Place, Player, RunContext, Scenario } from './scenario.ts'
import { scenarioRan } from './scenario.ts'
import { safeName } from './report.ts'
import { until } from './wait.ts'
import type { Cdp, PageMessage, Target } from './web.ts'

export const JUMP_IN = { name: 'Jump In', role: 'button' } as const
export const DEFAULT_RUN_TIMEOUT_MS = 600_000
const ARRIVAL_TIMEOUT_MS = 240_000
const SCENE_TIMEOUT_MS = 120_000
const CONNECTIONS_TIMEOUT_MS = 60_000
const UNDO_TIMEOUT_MS = 30_000
/** How long the scenario's own code is given to stop once its client is closed. */
const STOP_TIMEOUT_MS = 2_000

/** The client a scenario runs on. */
export interface ScenarioClient {
  readonly explorer: Explorer
  /** The target's own realm, and the name it goes by. */
  readonly home: { url: string; name: string }
  /** The realm URL of a world on the target. */
  worldUrl(name: string): string
  readonly messages: PageMessages
  /** Only a browser has these. */
  targets?(): Promise<Target[]>
  cdp?: Cdp
  close(): Promise<void>
}

export interface Phase {
  name: string
  /** From the run's start. */
  startMs: number
  durationMs: number
  /** Moments inside the phase, from its start. */
  marks: Record<string, number>
  /** How long it held after its action. */
  heldMs?: number
  /** The entity of the scene the player arrived at. */
  scene?: string
  /** What was measured, when the run measures. */
  readings?: Record<string, Reading>
  error?: string
}

export interface RunOptions {
  params?: Record<string, string>
  /** `skip` for a check; else each phase holds for as long as the scenario says, or this long. */
  hold?: 'skip' | 'scenario' | number
  onPhase?: (phase: Phase) => void
  measure?: Measure
  /** A run that does nothing passes: a session that was opened and closed. */
  mayDoNothing?: boolean
  /** Bring another player to its lobby. It gives up, and leaves nothing open, once `signal` aborts. */
  open?: (name: string, signal: AbortSignal) => Promise<ScenarioClient>
  /** Tell of what failed with nobody waiting for it any more, such as a promise without its `await`.
   *  It fails the run. */
  strays?: (tell: (error: unknown) => void) => void
}

export interface RunResult {
  phases: Phase[]
  /** Why the run failed: absent when it passed. */
  error?: unknown
  /** What the run keeps, by file name. */
  files: Record<string, Uint8Array | string>
}

/** Date a moment of a phase. */
type Mark = (name: string, atMs?: number) => void

/** Going somewhere: it dates its moments with `mark` and tells which scene it arrived at. */
type Trip = (mark: Mark, record: Pick<Phase, 'scene'>) => Promise<void>

export const PANIC = /\bpanicked at\b/
const REFUSED = /failed to retrieve `([^`]+\/contents\/[^`]+)`: server responded with status 429\b/

/** The content server has given this network all the files it gives it for now. What is left is a
 *  world with holes in it, which says nothing about the client. */
export class RefusedError extends Error {
  readonly url: string

  constructor(url: string) {
    super(`the content server refused a file: too many requests from this network (429, ${url})`)
    this.name = 'RefusedError'
    this.url = url
  }
}

/** Everything the page and its workers said, and who waits to hear more. */
export class PageMessages {
  readonly all: PageMessage[] = []
  readonly #listeners = new Set<(message: PageMessage) => void>()

  readonly push = (message: PageMessage): void => {
    this.all.push(message)
    for (const listener of this.#listeners) listener(message)
  }

  /** Hear every message, those already said first. */
  listen(listener: (message: PageMessage) => void): () => void {
    for (const message of this.all) listener(message)
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }
}

export function isWorld(realm: string | null | undefined): boolean {
  return realm != null && /^[a-z0-9-]+(\.dcl)?\.eth$/i.test(realm)
}

const bareWorld = (name: string): string => name.toLowerCase().replace(/(\.dcl)?\.eth$/, '')

/** The parameters of a run: the scenario's, changed by `given`, which may add none. */
export function runParams(scenario: Scenario, given: Record<string, string> = {}): Record<string, string> {
  const known = scenario.params ?? {}
  for (const name of Object.keys(given)) {
    if (!(name in known)) throw new Error(`"${scenario.name}" has no parameter ${name}; it takes ${Object.keys(known).join(', ') || 'none'}`)
  }
  return { ...known, ...given }
}

/** What measures a run's phases. The runner waits for each call outside the phase's own time. */
export interface Measure {
  begin(): Promise<void>
  /** The phase's action is over; what is left of it is its hold. */
  hold(): void
  end(): Promise<Record<string, Reading>>
  /** What it has read of a phase that failed. It asks the client for nothing. */
  taken(): Record<string, Reading>
  /** The run is over, perhaps inside a phase. */
  stop(): Promise<void>
}

export interface Reading {
  /** What the phase settled at. */
  value: number | null
  /** The most it read in the phase; the same as `value` for what is read once. */
  peak: number | null
}

const noBrowser = (): Promise<never> => Promise.reject(new Error('this client is not a browser'))

export async function runScenario(scenario: Scenario, client: ScenarioClient, options: RunOptions = {}): Promise<RunResult> {
  scenarioRan(scenario)
  const { explorer } = client
  const params = runParams(scenario, options.params)
  const startedAt = performance.now()
  const phases: Phase[] = []
  const files: Record<string, Uint8Array | string> = {}
  const undos: (() => Promise<void>)[] = []
  const samplers: Promise<void>[] = []
  const unlisten: (() => void)[] = []
  const over = new AbortController()
  const others = new Map<string, Promise<ScenarioClient>>()
  const opened: [string, ScenarioClient][] = []
  /** Ends the opening of the others. Their undos come first. */
  const leaving = new AbortController()
  let current: { name: string; mark: Mark; end(error?: unknown): void } | undefined

  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (over.signal.aborted) return resolve()
      const timer = setTimeout(done, ms)
      function done(): void {
        clearTimeout(timer)
        over.signal.removeEventListener('abort', done)
        resolve()
      }
      over.signal.addEventListener('abort', done)
    })

  const phase = async <T>(name: string, holdMs: number, action: (mark: Mark, record: Phase) => Promise<T>): Promise<T> => {
    if (over.signal.aborted) throw new Error(`the run is over: "${name}" does not start`)
    if (current) throw new Error(`the phase "${name}" starts inside "${current.name}"`)
    let start = performance.now()
    const record: Phase = { name, startMs: 0, durationMs: 0, marks: {} }
    // a run that ends inside a phase ends it from outside, before the phase's own code stops
    const end = (error?: unknown, at = performance.now()): void => {
      if (phases.includes(record)) return
      record.durationMs = Math.round(at - start)
      if (error !== undefined) {
        record.error = message(error)
        record.readings ??= options.measure?.taken()
      }
      phases.push(record)
      current = undefined
      options.onPhase?.(record)
    }
    const mark = (event: string, at = performance.now()): void => void (record.marks[event] = Math.max(0, Math.round(at - start)))
    current = { name, mark, end }
    try {
      await options.measure?.begin()
      start = performance.now()
      record.startMs = Math.round(start - startedAt)
      const value = await action(mark, record)
      options.measure?.hold()
      if (holdMs > 0) {
        record.heldMs = holdMs
        await pause(holdMs)
      }
      const stoppedAt = performance.now()
      const readings = await options.measure?.end()
      if (readings) record.readings = readings
      end(undefined, stoppedAt)
      return value
    } catch (error) {
      end(error)
      throw error
    }
  }

  /** A trip is a phase of its own. Made inside a phase it is part of that one, and dates its moments there. */
  const trip = async (name: string, go: Trip): Promise<void> => {
    if (!current) return phase(name, 0, go)
    const { mark } = current
    await go((event, at) => mark(`${name}: ${event}`, at), {})
  }

  /** Be at `place`, with its scene running and everything around it loaded. */
  const arrive = async (client: ScenarioClient, place: Place, mark: Mark, record: Pick<Phase, 'scene'>): Promise<void> => {
    const { explorer } = client
    let state = await explorer.worldState()
    if (!inRealm(state, place, client)) {
      const realm = place.realm ?? client.home.url
      state = await explorer.changeRealm(isWorld(realm) ? client.worldUrl(realm) : realm, { timeoutMs: ARRIVAL_TIMEOUT_MS })
    }
    if (place.position && !standsIn(state, place.position)) state = await explorer.teleport(...place.position, { timeoutMs: ARRIVAL_TIMEOUT_MS })
    mark('arrived')
    const ringAt = await waitFirstRingReady(explorer, { arrival: state.arrivals, timeoutMs: ARRIVAL_TIMEOUT_MS, what: `everything around the player at ${place.name}` })
    // the engine dates it by the wall clock
    mark('ready', performance.now() - (Date.now() - ringAt))
    record.scene = await checkPlace(explorer, place, client)
    if (scenario.client?.connections === 'required') {
      await waitConnections(explorer, place)
      mark('connected')
    }
  }

  /** What anyone in the world can do. `step` runs each trip. */
  const player = (client: ScenarioClient, step: (name: string, go: Trip) => Promise<void>): Player => {
    const { explorer } = client
    let entered = false
    const go = async (name: string, place: Place, { warmupSeconds = 0 }: ArrivalOptions, leave: (mark: Mark) => Promise<void>): Promise<WorldState> => {
      await step(name, async (mark, record) => {
        await leave(mark)
        await arrive(client, place, mark, record)
      })
      await place.prepare?.(explorer)
      await pause(warmupSeconds * 1000)
      return explorer.worldState()
    }
    return {
      explorer,
      get entered() {
        return entered
      },
      async enter(place, arrival = {}) {
        if (entered) throw new Error('enter() leaves the lobby, once: use travel() from then on')
        // a first try may have got through late, or somebody clicked the button
        const isOut = await until(
          async () => (await explorer.worldState()).inWorld || !(await explorer.hud.wait(JUMP_IN, { state: 'actionable', timeoutMs: 5_000 })),
          () => true,
          { timeoutMs: 90_000, what: 'the lobby' }
        )
        return go(`enter ${place.name}`, place, arrival, async (mark) => {
          if (!isOut) await explorer.hud.click(JUMP_IN)
          await explorer.waitInWorld(ARRIVAL_TIMEOUT_MS)
          entered = true
          mark('in world')
        })
      },
      async travel(place, arrival = {}) {
        if (!entered) throw new Error('travel() needs a player in the world: call enter() first')
        return go(`to ${place.name}`, place, arrival, async () => {})
      },
      lines(pattern) {
        // a `g` or `y` pattern keeps its place from one test to the next
        const each = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
        const found: string[] = []
        unlisten.push(client.messages.listen(({ text }) => each.test(text) && found.push(text)))
        return found
      }
    }
  }

  const context: RunContext = Object.assign(player(client, trip), {
    params,
    async open(name) {
      if (!options.open) throw new Error('no other player can be opened here')
      if (over.signal.aborted) throw new Error(`the run is over: "${name}" does not open`)
      if (others.has(name)) throw new Error(`there is a player "${name}" already`)
      const opening = options.open(name, leaving.signal)
      others.set(name, opening)
      const other = await opening.catch((error: unknown) => {
        others.delete(name)
        throw error
      })
      opened.push([name, other])
      watch(other, name)
      return player(other, async (step, go) => {
        await go(() => {}, {}).catch((error: unknown) => {
          throw new Error(`${name}, ${step}: ${message(error)}`, { cause: error })
        })
      })
    },
    async phase(name, { holdSeconds = 0 }, action) {
      const hold = options.hold ?? 'scenario'
      const seconds = hold === 'skip' ? 0 : hold === 'scenario' ? holdSeconds : hold
      return phase(name, seconds * 1000, async () => action?.())
    },
    sample(name, everyMs, read) {
      const rows: string[] = []
      samplers.push(
        (async () => {
          while (!over.signal.aborted) {
            const atMs = Math.round(performance.now() - startedAt)
            const row = await read().then((value) => ({ atMs, value }), (error: unknown) => ({ atMs, error: message(error) }))
            rows.push(JSON.stringify(row))
            await pause(everyMs)
          }
          files[`${safeName(name)}.jsonl`] = rows.map((row) => `${row}\n`).join('')
        })()
      )
    },
    artifact(name, content) {
      files[safeName(name)] = content
    },
    restore(undo) {
      undos.push(undo)
    },
    targets: client.targets ?? noBrowser,
    cdp: client.cdp ?? noBrowser
  } satisfies Omit<RunContext, keyof Player>)

  /** Rejects once a client is lost, even while the scenario only waits. */
  let lose!: (error: unknown) => void
  const lost = new Promise<never>((_, reject) => (lose = reject))
  lost.catch(() => {})
  const watch = ({ explorer, messages }: ScenarioClient, name?: string): void => {
    const who = name === undefined ? '' : `${name}: `
    unlisten.push(
      messages.listen(({ kind, text }) => {
        if (kind === 'crash') {
          // a frame of another site may crash without the client: ask the client itself
          explorer.worldState().catch((error: unknown) => error instanceof ClientGoneError && lose(name === undefined ? error : new Error(`${who}${error.message}`, { cause: error })))
        } else if (PANIC.test(text) && scenario.client?.panics !== 'record') {
          lose(new Error(`${who}the engine panicked: ${text.slice(0, 500)}`))
        } else if (REFUSED.test(text)) {
          lose(new RefusedError(REFUSED.exec(text)![1]!))
        }
      })
    )
  }
  watch(client)
  let stray: Error | undefined
  options.strays?.((error) => {
    stray ??= new Error(`the scenario left something behind that failed: ${message(error)}`, { cause: error })
    lose(stray)
  })

  const timeoutMs = scenario.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS
  const errors: unknown[] = []
  const body = (async () => {
    await checkNeeds(explorer, scenario.needs ?? [])
    await scenario.run(context)
    if (phases.length === 0 && !options.mayDoNothing) throw new Error('the scenario ran nothing: it entered no place and recorded no phase')
  })()
  try {
    await withinBudget(Promise.race([body, lost]), timeoutMs, `"${scenario.name}" to finish`)
  } catch (error) {
    errors.push(error)
    current?.end(error)
    const evidence = async (from: Explorer, prefix = ''): Promise<void> => {
      const found = await failureEvidence(from.console).catch((problem: unknown) => ({ 'page.txt': `no page evidence: ${message(problem)}\n` }))
      for (const [name, content] of Object.entries(found)) files[`${prefix}${name}`] = content
    }
    await Promise.all([evidence(explorer), ...opened.map(([name, other]) => evidence(other.explorer, `${safeName(name)}-`))])
  }
  over.abort()
  // it can fail with the client, or wait for it: neither may hide why the run ended or hold its close
  const unmeasured = options.measure?.stop()
  const ended = Promise.allSettled([body, unmeasured, ...samplers])
  for (const undo of undos.reverse()) {
    try {
      await withinBudget(undo(), UNDO_TIMEOUT_MS, 'an undo to finish')
    } catch (error) {
      errors.push(error)
    }
  }
  leaving.abort()
  // closing the clients ends whatever the scenario still waits for
  await Promise.all([client.close(), ...[...others.values()].map((opening) => opening.then((other) => other.close(), () => {}))])
  await withinBudget(ended, STOP_TIMEOUT_MS, 'the scenario to stop').catch(() => {})
  // a last check without its `await` fails only now, and Node tells of it after this turn
  await new Promise(setImmediate)
  if (stray && errors.length === 0) errors.push(stray)
  for (const stop of unlisten) stop()
  const error = errors.length > 1 ? new AggregateError(errors, errors.map(message).join('; and then: ')) : errors[0]
  return { phases, files, ...(error === undefined ? {} : { error }) }
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Whether the player is in the realm of `place`. In a world the client keeps the catalyst's URL
 *  as its `realm`, so only `realmName` tells a world from the target's own realm. */
export function inRealm(state: Pick<WorldState, 'realm' | 'realmName'>, place: Pick<Place, 'realm'>, { home }: Pick<ScenarioClient, 'home'>): boolean {
  const at = state.realmName
  if (isWorld(place.realm)) return at != null && bareWorld(at) === bareWorld(place.realm!)
  const slash = (url: string): string => url.toLowerCase().replace(/\/+$/, '')
  const wanted = place.realm ?? home.url
  return slash(state.realm) === slash(wanted) && (slash(wanted) !== slash(home.url) || at === home.name)
}

export function standsIn(state: Pick<WorldState, 'position'>, [x, y]: readonly [number, number]): boolean {
  return state.position != null && Math.floor(state.position[0] / 16) === x && Math.floor(state.position[2] / 16) === y
}

/** The scene under the player runs, and is the one the place names. */
async function checkPlace(explorer: Explorer, place: Place, client: ScenarioClient): Promise<string | undefined> {
  const settled = await until(
    () => explorer.sceneState(),
    // a failed scene the client still means to load again is not over
    (scene) => (scene.outOfWorld === false && scene.isReady) || ['none', 'broken', 'refused'].includes(scene.state) || (scene.state === 'failed' && !scene.retrying),
    { timeoutMs: SCENE_TIMEOUT_MS, what: `the scene at ${place.name} to run` }
  )
  if (!settled.isReady && (settled.state !== 'none' || place.title)) throw new Error(`the scene at ${place.name} is ${settled.state}: ${settled.stage}`)
  const state = await explorer.worldState()
  if (!inRealm(state, place, client)) throw new Error(`the player is in ${state.realmName ?? state.realm}, not at ${place.name}`)
  if (place.title) {
    const title = (await explorer.liveScenes()).find((scene) => scene.hash === settled.sceneHash)?.title ?? ''
    if (!place.title.test(title)) throw new Error(`the scene at ${place.name} is "${title}", not ${place.title}`)
  }
  return settled.sceneHash ?? undefined
}

/** Every room is connected, the scene's among them, and Pulse knows the player. */
async function waitConnections(explorer: Explorer, place: Place): Promise<void> {
  await until(
    async () => {
      const { rooms, connectionLost } = await explorer.connectivity()
      const pulse = await explorer.json<{ state: string; authenticated: boolean }>('/pulse_state')
      return { rooms: rooms.map((room) => `${room.scope} ${room.state}`), connectionLost, pulse: pulse.authenticated }
    },
    ({ rooms, connectionLost, pulse }) => pulse && !connectionLost && rooms.includes('scene connected') && rooms.every((room) => room.endsWith(' connected')),
    { timeoutMs: CONNECTIONS_TIMEOUT_MS, what: `Pulse and the rooms at ${place.name}` }
  )
}

async function checkNeeds(explorer: Explorer, needs: readonly string[]): Promise<void> {
  if (needs.length === 0) return
  // an unknown command's error lists the known ones
  const reply = await explorer.run('/commands_this_client_knows').catch(message)
  const known = JSON.parse(/Recognized commands: (\[.*\])/s.exec(reply)?.[1] ?? 'null') as string[] | null
  if (!known) throw new Error('could not read which commands this client has')
  const missing = needs.filter((name) => !known.includes(name))
  if (missing.length > 0) throw new Error(`this client has no ${missing.join(', ')}`)
}
