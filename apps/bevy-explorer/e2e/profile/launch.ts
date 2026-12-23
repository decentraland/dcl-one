// What `perf`'s commands share: opening the client in this machine's profile, what a run's record says
// of it, and keeping results without credentials.
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { scrubCredentials } from '../driver/console.ts'
import { type DclDevClient, openDclDev } from '../driver/dcl-dev.ts'
import { REPORT_DIR } from '../driver/paths.ts'
import { safeName } from '../driver/report.ts'
import { message, type Phase, type RunResult } from '../driver/run-scenario.ts'
import { freshSlot, type Slot, slotsDir, takeSlot } from '../driver/slot.ts'
import { closeOnSignal } from '../scripts/drive.ts'
import { checkNamesOfVersion, readEngineNames } from './engine-names.ts'
import { explain, type Explained } from './explain.ts'
import type { TraceMeasure } from './explain-run.ts'
import { engineDigest, loadPerCore, machine, makeRecord, type RunRecord } from './record.ts'
import { reportPage } from './report.ts'
import { summary } from './summary.ts'
import { printable } from './text.ts'
import { readTrace } from './trace.ts'

/** The command line asks for something it can't have. */
export class UsageError extends Error {}

export interface ClientOptions {
  app?: string
  fresh: boolean
  headless: boolean
  windowSize?: [number, number]
  /** The names of the engine's functions, for one that doesn't carry them. */
  names?: string
}

/** Keep everything a run leaves, without credentials; gives its record without them too. */
export async function keep(dir: string, client: Pick<DclDevClient, 'redact'>, said: RunRecord, files: RunResult['files']): Promise<RunRecord> {
  await mkdir(dir, { recursive: true })
  // before it is put into HTML, whose escaped quotes hide a credential's field
  const record = JSON.parse(JSON.stringify(said), (_, value) => (typeof value === 'string' ? client.redact(value) : value)) as RunRecord
  const all: RunResult['files'] = { ...files, 'run.json': `${JSON.stringify(record, null, 2)}\n` }
  if (record.kind === 'measure') {
    all['summary.txt'] = `${summary(record).join('\n')}\n`
    all['report.html'] = reportPage([{ name: path.basename(path.resolve(dir)), record }])
  }
  for (const [name, content] of Object.entries(all)) await writeFile(path.join(dir, name), typeof content === 'string' ? client.redact(content) : content)
  return record
}

/** The one way out for text: a page's message can quote a credential, or hold what a terminal obeys. */
export function say(line: string, client?: DclDevClient): void {
  process.stdout.write(`${printable(client ? client.redact(line) : scrubCredentials(line))}\n`)
}

/** The profile and guest of each player of a launch. */
export type Slots = (player: number) => Promise<Slot>

/** What stands in for the client in a test. */
export type Tools = { openClient?: typeof openDclDev; slots?: Slots }

/** Open the client in this machine's profile and give it to `use`, with what opens another player's.
 *  Whatever ends the program closes them all. Gives undefined when a signal did: its own exit
 *  follows, so nothing may start after it. */
export async function withClient<T>(
  options: ClientOptions & Tools & { signal?: AbortSignal },
  use: (client: DclDevClient, ending: { readonly ended: boolean }, open: (signal: AbortSignal) => Promise<DclDevClient>) => Promise<T | undefined>
): Promise<T | undefined> {
  const { openClient = openDclDev, slots = () => (options.fresh ? freshSlot() : takeSlot(slotsDir())) } = options
  const giveUp = new AbortController()
  const clients: Promise<DclDevClient>[] = []
  const open = (signal: AbortSignal): Promise<DclDevClient> => {
    const player = clients.length
    const opening = slots(player).then((slot) =>
      openClient({ app: options.app, slot, headless: options.headless, windowSize: options.windowSize, guestName: player === 0 ? undefined : `e2etester${player + 1}`, signal })
    )
    clients.push(opening)
    return opening
  }
  const opened = open(options.signal ? AbortSignal.any([giveUp.signal, options.signal]) : giveUp.signal)
  const ending = closeOnSignal(async () => {
    giveUp.abort()
    await Promise.all(clients.map((opening) => opening.then((client) => client.close(), () => {})))
  })
  try {
    const client = await opened
    try {
      if (options.names && !options.app) checkNamesOfVersion(await readEngineNames(options.names, { only: 'owner' }), client.facts.version)
      const used = await use(client, ending, (signal) => open(AbortSignal.any([giveUp.signal, signal])))
      return ending.ended ? undefined : used
    } finally {
      await client.close()
    }
  } catch (error) {
    if (ending.ended) return undefined
    throw error
  } finally {
    ending.release()
  }
}

/** Hear what somebody's code left behind when nobody waits for it any more: a promise without its
 *  `await`, a timer. It would end the process. */
export function hearStrays(tell: (error: unknown) => void): () => void {
  const events = ['unhandledRejection', 'uncaughtException'] as const
  // the process gives each of them something else after the error
  const hear = (error: unknown): void => tell(error)
  for (const event of events) process.on(event, hear)
  return () => {
    for (const event of events) process.off(event, hear)
  }
}

/** What the records of one client's runs have in common, whatever each measured. */
export async function recorder(client: DclDevClient, { app, headless }: Pick<ClientOptions, 'app' | 'headless'>): Promise<(run: Pick<RunRecord, 'kind' | 'scenario' | 'params' | 'phases' | 'startedAt' | 'notes'> & { holdSeconds: number | null; loadBefore: number | null; error?: unknown }) => RunRecord> {
  const { gpu, ...view } = await client.display()
  const engine = app ? { engine: await engineDigest(app) } : {}
  return ({ holdSeconds, loadBefore, ...run }) =>
    makeRecord({
      ...run,
      settings: { gpu, view, headless, holdSeconds },
      client: { ...client.facts, ...engine },
      machine: machine(),
      load: { before: loadBefore, after: loadPerCore() }
    })
}

export const resultsFolder = (name: string): string => path.join(REPORT_DIR, 'perf', safeName(name), new Date().toISOString().replace(/[:.]/g, '-'))

/** A folder that goes with this program, however it ends: a trace can hold credentials. */
export function privateFolder(): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'explorer-trace-'))
  process.once('exit', () => rmSync(folder, { recursive: true, force: true }))
  return folder
}

/** What filled the slow frames of `phases`, which are all that `tracing` recorded. */
export async function explainRun(tracing: TraceMeasure, file: string, phases: readonly Phase[], names?: readonly string[]): Promise<Explained> {
  if (tracing.lost === undefined) throw new Error(`there is no trace: ${tracing.problem === undefined ? 'the run ended before its first phase' : message(tracing.problem)}`)
  const explained = explain(await readTrace(file, names), phases)
  if (tracing.lost) explained.missing.push('events that Chrome dropped')
  return explained
}
