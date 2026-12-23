// `pnpm run perf`: run an Explorer scenario on dcl.dev. `check` says whether it passes: it measures
// nothing and does not hold. `run` measures it, `report` shows measured runs on one page and
// `doctor` says whether this machine can measure. profile/README.md is its guide.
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
import { BootError, findChrome } from '../driver/web.ts'
import { closeOnSignal } from '../scripts/drive.ts'
import { clientFindings, contentFinding, type Finding, findingLine, freeGiB, lobby, machineFindings } from './doctor.ts'
import { PhaseMeasure } from './measure.ts'
import { memoryProbes } from './probes.ts'
import { engineDigest, loadPerCore, machine, makeRecord, readRecord, type RunRecord } from './record.ts'
import { reportPage } from './report.ts'
import { phaseLine, summary } from './summary.ts'

const USAGE = `usage: pnpm run perf doctor [options]               can this computer measure?
       pnpm run perf check <scenario> [options]     does it pass?
       pnpm run perf run [scenario] [options]       measure its memory and frames
       pnpm run perf report <results>... [--out f]  put measured runs on one page

  A scenario is a file, or one of the tool's own: stand (the default), tour, there-and-back.
  Results are the folders that runs left.

  --app <folder>        a web build to serve and open; the live dcl.dev page by default
  --hold <seconds>      run only: hold every phase this long instead of as long as it says
  --param <name=value>  change one of the scenario's parameters; repeat it for more
  --fresh               a new guest in an empty browser profile, instead of this machine's
  --headless            no window; the browser may then draw with a slower renderer
  --window <WxH>        the window's size, 1280x800 by default
  --out <folder>        where to keep the results; report/perf/<scenario>/<time> by default.
                        For a report, the page's file; comparison.html in the first folder by default`

export interface ClientOptions {
  app?: string
  fresh: boolean
  headless: boolean
  windowSize?: [number, number]
}

export interface ScenarioCommand extends ClientOptions {
  command: 'check' | 'run'
  file: string
  holdSeconds?: number
  params: Record<string, string>
  out?: string
}

export type Command = ScenarioCommand | (ClientOptions & { command: 'doctor' }) | { command: 'report'; runs: string[]; out?: string }

export class UsageError extends Error {}

/** The options each command takes. */
const TAKES: Record<Command['command'], readonly string[]> = {
  doctor: ['app', 'fresh', 'headless', 'window'],
  check: ['app', 'param', 'fresh', 'headless', 'window', 'out'],
  run: ['app', 'hold', 'param', 'fresh', 'headless', 'window', 'out'],
  report: ['out']
}

export function parseCommand(argv: string[]): Command {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        app: { type: 'string' },
        hold: { type: 'string' },
        param: { type: 'string', multiple: true },
        fresh: { type: 'boolean' },
        headless: { type: 'boolean' },
        window: { type: 'string' },
        out: { type: 'string' }
      }
    })
  } catch (error) {
    throw new UsageError(message(error))
  }
  const { values, positionals } = parsed
  const [command, ...rest] = positionals
  if (!command) throw new UsageError('say what to do')
  if (!isCommand(command)) throw new UsageError(`there is no command "${command}"`)
  const extra = Object.keys(values).find((name) => !TAKES[command].includes(name))
  if (extra) throw new UsageError(`${command} takes no --${extra}`)
  if (command === 'report') {
    if (rest.length === 0) throw new UsageError('report takes the results folder of one run or more')
    return { command, runs: rest, out: values.out }
  }
  if (values.window !== undefined && !/^\d+x\d+$/.test(values.window)) throw new UsageError(`--window takes <width>x<height>, not "${values.window}"`)
  const client: ClientOptions = {
    app: values.app,
    fresh: values.fresh ?? false,
    headless: values.headless ?? false,
    windowSize: values.window === undefined ? undefined : parseWindowSize(values.window)
  }
  if (command === 'doctor') {
    if (rest.length > 0) throw new UsageError('doctor takes no scenario')
    return { command, ...client }
  }
  const file = rest[0] ?? (command === 'run' ? 'stand' : undefined)
  if (!file || rest.length > 1) throw new UsageError(`${command} takes one scenario`)
  const holdSeconds = values.hold === undefined ? undefined : Number(values.hold)
  if (holdSeconds !== undefined && !(holdSeconds >= 0 && holdSeconds <= 3600)) throw new UsageError(`--hold takes seconds, not "${values.hold}"`)
  const params: Record<string, string> = {}
  for (const given of values.param ?? []) {
    const at = given.indexOf('=')
    if (at < 1) throw new UsageError(`--param takes name=value, not "${given}"`)
    params[given.slice(0, at)] = given.slice(at + 1)
  }
  return { command, file, holdSeconds, params, out: values.out, ...client }
}

function isCommand(name: string): name is Command['command'] {
  return Object.hasOwn(TAKES, name)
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
export async function keep(dir: string, client: Pick<DclDevClient, 'redact'>, said: RunRecord, files: RunResult['files']): Promise<void> {
  await mkdir(dir, { recursive: true })
  // before it is put into HTML, whose escaped quotes hide a credential's field
  const record = JSON.parse(JSON.stringify(said), (_, value) => (typeof value === 'string' ? client.redact(value) : value)) as RunRecord
  const all: RunResult['files'] = { ...files, 'run.json': `${JSON.stringify(record, null, 2)}\n` }
  if (record.kind === 'measure') {
    all['summary.txt'] = `${summary(record).join('\n')}\n`
    all['report.html'] = reportPage([{ name: path.basename(path.resolve(dir)), record }])
  }
  for (const [name, content] of Object.entries(all)) await writeFile(path.join(dir, name), typeof content === 'string' ? client.redact(content) : content)
}

/** The one way out for text: a page's message can quote a credential. */
function say(line: string, client?: DclDevClient): void {
  process.stdout.write(`${client ? client.redact(line) : scrubCredentials(line)}\n`)
}

/** Open the client in this machine's profile and give it to `use`, whatever ends the program. */
async function withClient(options: ClientOptions, use: (client: DclDevClient, ending: { readonly ended: boolean }) => Promise<number>): Promise<number> {
  const slot = await (options.fresh ? freshSlot() : takeSlot(slotsDir()))
  const giveUp = new AbortController()
  const opened = openDclDev({ app: options.app, slot, headless: options.headless, windowSize: options.windowSize, signal: giveUp.signal })
  const ending = closeOnSignal(async () => {
    giveUp.abort()
    await opened.then((client) => client.close(), () => {})
  })
  try {
    const client = await opened
    try {
      return await use(client, ending)
    } finally {
      await client.close()
    }
  } catch (error) {
    // interrupted while it opened: the signal's own exit follows
    if (ending.ended) return 1
    throw error
  } finally {
    ending.release()
  }
}

async function start(options: ScenarioCommand): Promise<number> {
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
  const fresh = options.fresh || scenario.client?.profile === 'fresh'
  return withClient({ ...options, fresh, windowSize: options.windowSize ?? scenario.client?.windowSize }, async (client, ending) => {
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
  })
}

async function doctor(options: ClientOptions): Promise<number> {
  const found: Finding[] = []
  const tell = (...findings: Finding[]): void => {
    found.push(...findings)
    for (const finding of findings) say(findingLine(finding))
  }
  const chrome = await findChrome()
  tell(...machineFindings({ node: process.version, chrome, freeGiB: await freeGiB(slotsDir()), loadPerCore: loadPerCore() }), await contentFinding())
  if (chrome) {
    try {
      const status = await withClient(options, async (client, ending) => {
        const seen = await lobby(client)
        if (ending.ended) return 1
        tell(...clientFindings(seen))
        return 0
      })
      // interrupted: it found nothing out
      if (status !== 0) return status
    } catch (error) {
      tell({ state: 'problem', what: `the client does not open: ${message(error)}` })
    }
  }
  const problems = found.filter(({ state }) => state === 'problem').length
  say(problems === 0 ? 'Ready: pnpm run perf run' : `Not ready: ${problems} problem${problems > 1 ? 's' : ''}`)
  return problems === 0 ? 0 : 1
}

async function report({ runs, out }: { runs: string[]; out?: string }): Promise<number> {
  const named = await Promise.all(runs.map(async (folder) => ({ name: path.basename(path.resolve(folder)), record: await readRecord(folder) })))
  // beside the first run's own page, not over it
  const file = out ?? path.join(runs[0]!, runs.length > 1 ? 'comparison.html' : 'report.html')
  await writeFile(file, reportPage(named))
  say(`the page is ${path.resolve(file)}`)
  return 0
}

async function main(argv: string[]): Promise<number> {
  try {
    const options = parseCommand(argv)
    switch (options.command) {
      case 'doctor':
        return await doctor(options)
      case 'report':
        return await report(options)
      default:
        return await start(options)
    }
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
