// A scenario: what a player does, written once. It names no measurement, so the same file runs as
// a check (`pnpm run perf check`) and as whatever is measured over it. `profile/README.md` says
// how to write one.
import type { Explorer, WorldState } from './explorer.ts'
import type { Cdp, Target } from './web.ts'

/** Somewhere to go. */
export interface Place {
  /** What its phases and messages call it. */
  name: string
  /** A world's name (`x.dcl.eth`) or a realm's URL; the target's own realm by default. */
  realm?: string
  /** The parcel; where the realm lands the player by default. */
  position?: readonly [number, number]
  /** The title of the scene that must be running there. */
  title?: RegExp
  /** What makes the place usable after each arrival, such as closing its tutorial. */
  prepare?(explorer: Explorer): Promise<void>
}

export interface ClientOptions {
  /** `warm` (the default) keeps the browser's cache and the guest account from run to run; `fresh`
   *  starts with neither, as a new visitor. */
  profile?: 'warm' | 'fresh'
  /** `required` waits for the scene's room and Pulse after each arrival, and fails without them. */
  connections?: 'required' | 'record'
  /** Whether a panic anywhere in the engine fails the run (the default). */
  panics?: 'fail' | 'record'
  windowSize?: [number, number]
}

export interface ArrivalOptions {
  /** How long to let the place settle before the scenario goes on. */
  warmupSeconds?: number
}

/** Someone in the world: a guest in a browser of its own. */
export interface Player {
  readonly explorer: Explorer
  /** Whether it has left the lobby. */
  readonly entered: boolean
  /** Leave the lobby for `place`, once and first. */
  enter(place: Place, options?: ArrivalOptions): Promise<WorldState>
  /** Go from one place to another. */
  travel(place: Place, options?: ArrivalOptions): Promise<WorldState>
  /** What the page and its workers said that matches, from its launch on; it grows as they speak. */
  lines(pattern: RegExp): readonly string[]
}

/** The run is its own player's: each `enter`, from the lobby's Jump In on, and each `travel` of it
 *  is a phase, or part of the phase it is made in. */
export interface RunContext extends Player {
  /** The scenario's `params`, with the values the command line gave. */
  readonly params: Readonly<Record<string, string>>
  /** Bring another player to its lobby, on the same client build. What it does is part of the phase
   *  it does it in, and nothing is measured of it. */
  open(name: string): Promise<Player>
  /** A stretch of the run that is reported, and measured when the run measures: `action`, then
   *  `holdSeconds` more. A check does not hold. */
  phase<T = void>(name: string, options: { holdSeconds?: number }, action?: () => Promise<T>): Promise<T | undefined>
  /** Read a value every `everyMs` until the run ends, into `<name>.jsonl`. */
  sample(name: string, everyMs: number, read: () => Promise<unknown>): void
  /** Keep a file with the run's results. */
  artifact(name: string, content: Uint8Array | string): void
  /** Register how to undo a change; the undos run at the end whatever the outcome, last first. */
  restore(undo: () => Promise<void>): void
  /** What `cdp` can ask by its id: the page, its frames and its workers. */
  targets(): Promise<Target[]>
  /** One command of Chrome's DevTools protocol. A setting made on a target given by its id ends with
   *  the command. */
  cdp: Cdp
}

export interface Scenario {
  name: string
  client?: ClientOptions
  /** The console commands it cannot run without. */
  needs?: readonly `/${string}`[]
  /** What the command line can change, with `--param name=value`, and the defaults. */
  params?: Readonly<Record<string, string>>
  /** The longest the run may take once the client is in the lobby; 10 minutes by default. */
  timeoutMs?: number
  run(context: RunContext): Promise<void>
}

const notRun = new Set<Scenario>()

/** Declare a scenario, as a file's default export. A process that ends without running it fails:
 *  `node --test my-scenario.ts` would otherwise report a pass for a file that did nothing. */
export function defineScenario(scenario: Scenario): Scenario {
  if (notRun.size === 0) process.once('exit', failIfNotRun)
  notRun.add(scenario)
  return scenario
}

/** Say that `scenario` was run. */
export function scenarioRan(scenario: Scenario): void {
  notRun.delete(scenario)
  if (notRun.size === 0) process.off('exit', failIfNotRun)
}

function failIfNotRun(code: number): void {
  if (code !== 0) return
  const names = [...notRun].map((scenario) => `"${scenario.name}"`).join(', ')
  console.error(`the scenario ${names} was defined but never run; run it with: pnpm run perf check <file>`)
  process.exitCode = 1
}
