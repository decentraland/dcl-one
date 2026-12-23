// `pnpm run perf`: run an Explorer scenario on dcl.dev. `check` says whether it passes: it measures
// nothing and does not hold. `run` measures it. profile/README.md is its guide.
import { access, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { scrubCredentials } from '../driver/console.ts'
import { openDclDev, refusedUntil, type DclDevClient } from '../driver/dcl-dev.ts'
import { PACKAGE_ROOT, REPORT_DIR } from '../driver/paths.ts'
import { safeName } from '../driver/report.ts'
import { message, RefusedError, runParams, runScenario, type RunResult } from '../driver/run-scenario.ts'
import { scenarioRan, type Scenario } from '../driver/scenario.ts'
import { freshSlot, slotsDir, takeSlot } from '../driver/slot.ts'
import { parseWindowSize } from '../driver/target.ts'
import { BootError } from '../driver/web.ts'
import { closeOnSignal } from '../scripts/drive.ts'
import { PhaseMeasure } from './measure.ts'
import { memoryProbes } from './probes.ts'
import { engineDigest, loadPerCore, machine, makeRecord, type RunRecord } from './record.ts'
import { phaseLine, summary } from './summary.ts'

const USAGE = `usage: pnpm run perf check <scenario> [options]   does it pass?
       pnpm run perf run [scenario] [options]     measure its memory and frames

  A scenario is a file, or one of the tool's own: stand (the default), tour, there-and-back.

  --app <folder>        a web build to serve and open; the live dcl.dev page by default
  --hold <seconds>      run only: hold every phase this long instead of as long as it says
  --param <name=value>  change one of the scenario's parameters; repeat it for more
  --fresh               a new guest in an empty browser profile, instead of this machine's
  --headless            no window; the browser may then draw with a slower renderer
  --window <WxH>        the window's size, 1280x800 by default
  --out <folder>        where to keep the results; report/perf/<scenario>/<time> by default`

export interface CheckOptions {
  command: 'check' | 'run'
  file: string
  holdSeconds?: number
  app?: string
  params: Record<string, string>
  fresh: boolean
  headless: boolean
  windowSize?: [number, number]
  out?: string
}

export class UsageError extends Error {}

export function parseCommand(argv: string[]): CheckOptions {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        app: { type: 'string' },
        hold: { type: 'string' },
        param: { type: 'string', multiple: true, default: [] },
        fresh: { type: 'boolean', default: false },
        headless: { type: 'boolean', default: false },
        window: { type: 'string' },
        out: { type: 'string' }
      }
    })
  } catch (error) {
    throw new UsageError(message(error))
  }
  const { values, positionals } = parsed
  const [command, given, ...rest] = positionals
  if (command !== 'check' && command !== 'run') throw new UsageError(command ? `there is no command "${command}"` : 'say what to do')
  const file = given ?? (command === 'run' ? 'stand' : undefined)
  if (!file || rest.length > 0) throw new UsageError(`${command} takes one scenario`)
  const holdSeconds = values.hold === undefined ? undefined : Number(values.hold)
  if (holdSeconds !== undefined && (command === 'check' || !(holdSeconds >= 0 && holdSeconds <= 3600))) {
    throw new UsageError(command === 'check' ? 'a check does not hold: use run' : `--hold takes seconds, not "${values.hold}"`)
  }
  if (values.window !== undefined && !/^\d+x\d+$/.test(values.window)) throw new UsageError(`--window takes <width>x<height>, not "${values.window}"`)
  const params: Record<string, string> = {}
  for (const given of values.param) {
    const at = given.indexOf('=')
    if (at < 1) throw new UsageError(`--param takes name=value, not "${given}"`)
    params[given.slice(0, at)] = given.slice(at + 1)
  }
  return {
    command,
    file,
    holdSeconds,
    app: values.app,
    params,
    fresh: values.fresh,
    headless: values.headless,
    windowSize: values.window === undefined ? undefined : parseWindowSize(values.window),
    out: values.out
  }
}

/** The scenario a file exports by default; a bare name is one of the tool's own. */
export async function loadScenario(name: string): Promise<Scenario> {
  const file = /^[a-z-]+$/.test(name) ? path.join(PACKAGE_ROOT, 'profile', 'scenarios', `${name}.ts`) : name
  await access(file).catch(() => {
    throw new UsageError(file === name ? `there is no file ${file}` : `there is no scenario "${name}"`)
  })
  const module = (await import(pathToFileURL(path.resolve(file)).href)) as { default?: Partial<Scenario> }
  const scenario = module.default
  if (typeof scenario?.name !== 'string' || typeof scenario.run !== 'function') throw new UsageError(`${file} exports no scenario: export default defineScenario({ ... })`)
  return scenario as Scenario
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`

/** Everything a run leaves, without credentials. */
export async function keep(dir: string, client: Pick<DclDevClient, 'redact'>, record: RunRecord, files: RunResult['files']): Promise<void> {
  await mkdir(dir, { recursive: true })
  const all: RunResult['files'] = { ...files, 'run.json': `${JSON.stringify(record, null, 2)}\n` }
  if (record.kind === 'measure') all['summary.txt'] = `${summary(record).join('\n')}\n`
  for (const [name, content] of Object.entries(all)) await writeFile(path.join(dir, name), typeof content === 'string' ? client.redact(content) : content)
}

/** The one way out for text: a page's message can quote a credential. */
function say(line: string, client?: DclDevClient): void {
  process.stdout.write(`${client ? client.redact(line) : scrubCredentials(line)}\n`)
}

async function start(options: CheckOptions): Promise<number> {
  const scenario = await loadScenario(options.file)
  // before a browser opens for a run that cannot start
  scenarioRan(scenario)
  let params: Record<string, string>
  try {
    params = runParams(scenario, options.params)
  } catch (error) {
    throw new UsageError(message(error))
  }
  const startedAt = Date.now()
  const load = loadPerCore()
  say(`${scenario.name}: opening ${options.app ?? 'https://dcl.dev/play'}`)
  const slot = await (options.fresh || scenario.client?.profile === 'fresh' ? freshSlot() : takeSlot(slotsDir()))
  const giveUp = new AbortController()
  const opened = openDclDev({ app: options.app, slot, headless: options.headless, windowSize: options.windowSize ?? scenario.client?.windowSize, signal: giveUp.signal })
  const ending = closeOnSignal(async () => {
    giveUp.abort()
    await opened.then((client) => client.close(), () => {})
  })
  try {
    const client = await opened
    const { facts } = client
    say(`  ${facts.version}, ${facts.browser}, ${facts.guest} guest, in the lobby after ${seconds(Date.now() - startedAt)}`, client)
    if (options.app && !facts.versionChecked) say('  the folder has no build-info.json, so nothing says which build this is')
    const measures = options.command === 'run'
    const { gpu, ...view } = await client.display()
    const notes = new Set<string>()
    const result = await runScenario(scenario, client, {
      params,
      hold: measures ? (options.holdSeconds ?? 'scenario') : 'skip',
      onPhase: (phase) => say(phaseLine(phase), client),
      measure: measures ? new PhaseMeasure(memoryProbes(client, (problem) => notes.add(problem))) : undefined
    })
    if (ending.ended) return 1
    const record = makeRecord({
      kind: measures ? 'measure' : 'check',
      scenario: scenario.name,
      params,
      startedAt: new Date(startedAt).toISOString(),
      settings: { gpu, view, headless: options.headless, holdSeconds: measures ? (options.holdSeconds ?? null) : 0 },
      client: { ...facts, ...(options.app ? { engine: await engineDigest(options.app) } : {}) },
      machine: machine(),
      load: { before: load, after: loadPerCore() },
      phases: result.phases,
      notes: [...notes],
      error: result.error
    })
    const out = options.out ?? path.join(REPORT_DIR, 'perf', safeName(scenario.name), new Date(startedAt).toISOString().replace(/[:.]/g, '-'))
    await keep(out, client, record, result.files)
    if (measures) say(`\n${summary(record).join('\n')}\n`, client)
    say(result.error === undefined ? `PASS in ${seconds(Date.now() - startedAt)}` : `FAIL: ${message(result.error)}`, client)
    if (result.error instanceof RefusedError) {
      const when = await refusedUntil(result.error.url)
      if (when) say(`  ${when}`)
    }
    say(`  results in ${out}`)
    return result.error === undefined ? 0 : 1
  } catch (error) {
    // interrupted while it opened: the signal's own exit follows
    if (ending.ended) return 1
    throw error
  } finally {
    ending.release()
  }
}

async function main(argv: string[]): Promise<number> {
  try {
    return await start(parseCommand(argv))
  } catch (error) {
    if (error instanceof UsageError) {
      say(`${error.message}\n\n${USAGE}`)
      return 2
    }
    say(`FAIL: ${message(error)}`)
    if (error instanceof BootError) for (const line of error.console.slice(-20)) say(`  ${line}`)
    return 1
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2))
  // a scenario that was cut short can leave a timer or a socket that would hold the process
  process.stdout.write('', () => process.exit(code))
}
