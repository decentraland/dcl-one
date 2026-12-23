// The process behind an open session: it opens the client, answers `perf`'s commands and closes the
// client when it is told to, when nobody asked for anything in a while, or when the client is gone.
// `perf open` starts it, apart from the shell that ran it.
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { message, runScenario } from '../driver/run-scenario.ts'
import { freshSlot, type Slot, slotsDir } from '../driver/slot.ts'
import { BootError, consoleLine } from '../driver/web.ts'
import { TraceMeasure } from './explain-run.ts'
import { nameStack, namesCommand, readEngineNames } from './engine-names.ts'
import { gpuObjectsProbe } from './gpu-objects.ts'
import { type ClientOptions, explainRun, hearStrays, keep, privateFolder, recorder, say, withClient } from './launch.ts'
import { PhaseMeasure } from './measure.ts'
import { memoryProbes } from './probes.ts'
import { loadPerCore } from './record.ts'
import { type Reply, type Request, Session } from './session.ts'
import { serveSession, sessionsDir, type Wire } from './session-wire.ts'
import { explainedLines, summary } from './summary.ts'

export interface HostOptions extends ClientOptions {
  name: string
  out: string
  idleMinutes: number
  /** Why slow frames can't be explained on this build. */
  untraceable?: string
}

/** What the host tells the command that started it. */
export type HostWord = { said: string } | { open: string } | { failed: string }

/** `perf open` waits for the last word, and leaves. */
function tell(word: HostWord): void {
  if (process.connected) process.send!(word, undefined, undefined, () => {})
}

/** Calls `end` once `minutes` have passed in which nobody asked for anything and nothing ran. */
export function idleTimer(minutes: number, busy: () => boolean, end: () => void): { touch(): void; stop(): void } {
  let timer: NodeJS.Timeout | undefined
  const touch = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => (busy() ? touch() : end()), minutes * 60_000)
  }
  touch()
  return { touch, stop: () => clearTimeout(timer) }
}

/** `tools` stand in for the client in a test. */
export async function host(options: HostOptions, tools: Pick<Parameters<typeof withClient>[0], 'openClient' | 'slots'> = {}): Promise<number> {
  const { name, out, idleMinutes } = options
  let session: Session | undefined
  let deafen = (): void => {}
  let idle = false
  /** What the next command is told, when nobody closed the session. */
  let word: string | undefined = 'its process was interrupted'
  const giveUp = new AbortController()
  const opened = Promise.withResolvers<Session>()
  const finished = Promise.withResolvers<Reply>()
  opened.promise.catch(() => {})
  const startedAt = new Date()

  const answer = async (request: Request): Promise<Reply> => {
    timer.touch()
    if (request.ask === 'close') {
      word = undefined
      if (session) session.close()
      else giveUp.abort()
      return finished.promise
    }
    if (request.ask === 'status' && !session) return { ok: true, text: `opening since ${startedAt.toLocaleTimeString('en-GB')}`, news: [] }
    const reply = await (await opened.promise).answer(request)
    timer.touch()
    return reply
  }
  const timer = idleTimer(idleMinutes, () => session === undefined || session.busy, () => {
    idle = true
    session?.close()
  })
  let wire: Wire
  try {
    wire = await serveSession(sessionsDir(slotsDir()), name, out, answer)
  } catch (error) {
    timer.stop()
    tell({ failed: message(error) })
    return 1
  }
  // however the process ends; whoever has to kill it removes the same
  process.once('exit', () => wire.leave(word))
  const held = (folder: string): string => (wire.holds(folder), folder)
  const slots = async (): Promise<Slot> => {
    const slot = await freshSlot()
    held(slot.profile)
    return slot
  }

  try {
    const loadBefore = loadPerCore()
    const done = await withClient({ ...options, ...(options.fresh ? { slots } : {}), signal: giveUp.signal, ...tools }, async (client, ending, open) => {
      const { facts } = client
      const toRecord = await recorder(client, options)
      const notes = new Set<string>()
      /** What the profile that began last can't read, and the load it began under. */
      let own = { notes: new Set<string>(), load: loadBefore }
      const begin = (): ((problem: string) => void) => {
        const { notes: mine } = (own = { notes: new Set(), load: loadPerCore() })
        return (problem) => void (notes.add(problem), mine.add(problem))
      }
      const traces = options.untraceable === undefined ? held(privateFolder()) : ''
      const { names = [] } = options.names ? await readEngineNames(options.names) : {}
      // it may have been closed meanwhile
      giveUp.signal.throwIfAborted()
      const readable = (text: string): string => nameStack(text, names)
      const command = namesCommand(facts.version)
      const untraceable = options.untraceable && `they can't be explained: ${options.untraceable}${command ? `.\n  An optimized engine's names: ${command}` : ''}`
      const files = new Map<TraceMeasure, string>()
      const one = new Session({
        client,
        out,
        app: options.app,
        untraceable,
        readable,
        readings(gpuObjects) {
          const note = begin()
          return new PhaseMeasure([...memoryProbes(client, note), ...(gpuObjects ? [gpuObjectsProbe(client, note)] : [])])
        },
        trace() {
          begin()
          const file = path.join(traces, `${files.size}.json.gz`)
          const tracing = new TraceMeasure(client, file)
          files.set(tracing, file)
          return tracing
        },
        async results(folder, phase, from, trace) {
          const record = toRecord({ kind: trace ? 'explain' : 'measure', scenario: phase.name, params: {}, startedAt: from.toISOString(), holdSeconds: null, loadBefore: own.load, phases: [phase], notes: [...own.notes], error: phase.error })
          if (!trace) {
            await keep(folder, client, record, {})
            return { text: summary(record).join('\n'), value: { folder, ...record } }
          }
          const file = files.get(trace)!
          const explained = await explainRun(trace, file, record.phases, names).finally(() => rm(file, { force: true }))
          record.invalid.push(...explained.missing.map((part) => `the trace misses ${part}`))
          const text = explainedLines(explained, record).join('\n')
          await keep(folder, client, record, { 'explain.json': `${JSON.stringify(explained, null, 2)}\n`, 'summary.txt': `${text}\n` })
          return { text, value: { folder, ...explained } }
        }
      })
      wire.opened()
      session = one
      deafen = hearStrays((error) => client.messages.push({ at: Date.now(), target: 'session', kind: 'error', text: `a step left something behind that failed: ${message(error)}` }))
      opened.resolve(one)
      tell({ open: client.redact(`${facts.version}, ${facts.browser}, ${facts.guest} guest, in the lobby after ${((Date.now() - startedAt.getTime()) / 1000).toFixed(1)} s\n  slow frames: ${untraceable ?? 'can be explained'}`) })
      const result = await runScenario(one.scenario, client, { mayDoNothing: true, measure: one.measure, onPhase: one.onPhase, open: (_, signal) => open(signal) })
      if (ending.ended) return undefined
      if (result.error !== undefined) one.ended(message(result.error))
      const { phases } = result
      const record = toRecord({ kind: phases.length > 0 ? 'measure' : 'check', scenario: 'session', params: {}, startedAt: startedAt.toISOString(), holdSeconds: null, loadBefore, phases, notes: [...notes], error: result.error })
      await keep(out, client, record, { ...result.files, 'console.txt': `${client.messages.all.map((said) => readable(consoleLine(said))).join('\n')}\n` })
      return { error: result.error, steps: one.steps.length, profiling: one.profiling }
    })
    // interrupted: its own exit follows
    if (!done) return 1
    const { error, steps, profiling } = done
    if (error !== undefined) word = message(error)
    else if (idle) word = `nobody asked for anything in ${idleMinutes} min`
    const lost = profiling === undefined ? '' : `. "${profiling}" was still being profiled, and nothing is kept of it`
    finished.resolve(error === undefined ? { ok: true, text: `closed after ${steps} step${steps === 1 ? '' : 's'}; results in ${out}${lost}`, news: [] } : { ok: false, text: `it had ended: ${word}. Results in ${out}`, news: [] })
    await wire.close()
    return error === undefined ? 0 : 1
  } catch (error) {
    if (giveUp.signal.aborted) {
      tell({ failed: 'it was closed before it was open' })
      opened.reject(new Error('the session was closed before it was open'))
      finished.resolve({ ok: true, text: 'closed before it was open', news: [] })
    } else {
      const said = [message(error), ...(error instanceof BootError ? error.console.slice(-20).map((line) => `  ${line}`) : [])].join('\n')
      say(said)
      word = process.connected ? undefined : `the client did not open: ${message(error)}`
      tell({ failed: said })
      opened.reject(error)
      finished.resolve({ ok: false, text: said, news: [] })
    }
    await wire.close()
    return 1
  } finally {
    timer.stop()
    deafen()
  }
}

if (import.meta.main) {
  const code = await host(JSON.parse(process.argv[2]!) as HostOptions)
  process.exit(code)
}
