// Records a scenario for `perf explain`: a trace that starts in the lobby, with a mark where each
// phase begins and ends.
import { open } from 'node:fs/promises'
import path from 'node:path'
import { type DclDevClient, ENGINE_WASM } from '../driver/dcl-dev.ts'
import { withinBudget } from '../driver/evidence.ts'
import type { Measure, Reading, ScenarioClient } from '../driver/run-scenario.ts'
import type { TraceRecording } from '../driver/web.ts'
import { phaseMarks } from './explain.ts'
import { checkNamesOfBuild, readEngineNames } from './engine-names.ts'
import { TRACE_CATEGORIES } from './trace.ts'

/** What the page needs after a trace starts, which holds all its threads still for about a second. */
const SETTLE_MS = 2_000
/** Chrome takes about 80 s to convert the largest trace. */
const WRITE_TIMEOUT_MS = 300_000

export class TraceMeasure implements Measure {
  readonly #client: Pick<DclDevClient, 'explorer' | 'trace'>
  readonly #file: string
  readonly #settleMs: number
  #recording: TraceRecording | undefined
  #phase = -1
  /** Whether Chrome dropped a part of the trace; undefined while there is none to read. */
  lost: boolean | undefined
  /** Why there is no trace. */
  problem: unknown

  constructor(client: Pick<DclDevClient, 'explorer' | 'trace'>, file: string, settleMs = SETTLE_MS) {
    this.#client = client
    this.#file = file
    this.#settleMs = settleMs
  }

  async begin(): Promise<void> {
    this.#phase++
    if (!this.#recording) {
      this.#recording = await this.#client.trace(TRACE_CATEGORIES)
      // else the first phase is charged with the trace's own start
      await this.#client.explorer.worldState()
      await new Promise((resolve) => setTimeout(resolve, this.#settleMs))
    }
    await this.#recording.mark(phaseMarks(this.#phase).from)
  }

  hold(): void {}

  async end(): Promise<Record<string, Reading>> {
    await this.#recording!.mark(phaseMarks(this.#phase).to)
    return {}
  }

  taken(): Record<string, Reading> {
    return {}
  }

  async stop(): Promise<void> {}

  /** The client to run on: before it closes, the trace is written. */
  over(client: ScenarioClient): ScenarioClient {
    const { explorer, home, messages } = client
    return {
      explorer,
      home,
      messages,
      worldUrl: (name) => client.worldUrl(name),
      close: async () => {
        await this.finish()
        await client.close()
      }
    }
  }

  /** Writes the trace: it needs the client. */
  async finish(): Promise<void> {
    const recording = this.#recording
    this.#recording = undefined
    if (!recording) return
    try {
      this.lost = (await withinBudget(recording.end(this.#file), WRITE_TIMEOUT_MS, 'Chrome to write the trace')).lost
    } catch (error) {
      this.problem = error
    }
  }
}

/** `main`'s build is optimized, which drops the names, and a pull request that leaves the engine as
 *  it is takes `main`'s. */
const NAMED_BUILD = '--app with the CI build of a pull request that changes the engine, or yours from `make web-dev`'

/** Why the slow frames of a client can't be explained: nothing names its engine's functions. */
export async function unexplainable({ app, names }: { app?: string; names?: string }): Promise<string | undefined> {
  if (names) {
    const owner = await readEngineNames(names, { only: 'owner' })
    if (app) await checkNamesOfBuild(owner, app)
    return undefined
  }
  if (app && (await namesFunctions(app))) return undefined
  return `${app ? `the engine in ${app}` : "the live page's engine"} doesn't name its functions. Give their names with --names, or use ${NAMED_BUILD}`
}

/** Whether the engine in a build's folder names its functions: `wasm-opt` drops the names unless it
 *  is asked to keep them. It reads only the headers of the file's sections. */
export async function namesFunctions(folder: string): Promise<boolean> {
  const file = await open(path.join(folder, ENGINE_WASM))
  try {
    const { size } = await file.stat()
    const header = Buffer.alloc(16)
    for (let at = 8; at < size; ) {
      const { bytesRead } = await file.read(header, 0, header.length, at)
      let next = 1
      const number = (): number => {
        let value = 0
        for (let shift = 0; next < bytesRead; shift += 7) {
          const byte = header[next++]!
          value += (byte & 127) * 2 ** shift
          if (byte < 128) break
        }
        return value
      }
      const length = number()
      const content = at + next
      // a section of its own kind, 0, begins with its name
      if (header[0] === 0 && header.subarray(next + 1, next + 5).toString() === 'name' && header[next] === 4) return true
      at = content + length
    }
    return false
  } finally {
    await file.close()
  }
}
