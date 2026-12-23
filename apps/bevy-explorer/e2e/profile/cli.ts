// `pnpm run perf`: run an Explorer scenario on dcl.dev. `check` says whether it passes: it measures
// nothing and does not hold. `run` measures it, `explain` names what filled its slow frames,
// `compare` runs two builds in pairs, `report` shows measured runs on one page and `doctor` says
// whether this machine can measure.
// profile/README.md is its guide.
import { mkdtempSync, rmSync } from 'node:fs'
import { access, copyFile, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { scrubCredentials } from '../driver/console.ts'
import { openDclDev, readBuild, refusedUntil, type DclDevClient } from '../driver/dcl-dev.ts'
import { PACKAGE_ROOT, REPORT_DIR } from '../driver/paths.ts'
import { safeName } from '../driver/report.ts'
import { message, RefusedError, runParams, runScenario, type RunResult } from '../driver/run-scenario.ts'
import { scenarioRan, type Scenario } from '../driver/scenario.ts'
import { freshSlot, shareSlot, type Slot, slotsDir, takeSlot } from '../driver/slot.ts'
import { parseWindowSize } from '../driver/target.ts'
import { BootError, findChrome } from '../driver/web.ts'
import { closeOnSignal } from '../scripts/drive.ts'
import { comparedLines, comparePairs, type Launched, METRICS, pairLine, type Side } from './compare.ts'
import { clientFindings, contentFinding, type Finding, findingLine, freeGiB, lobby, machineFindings } from './doctor.ts'
import { explain, type Explained } from './explain.ts'
import { namesFunctions, TraceMeasure } from './explain-run.ts'
import { gpuObjectsProbe } from './gpu-objects.ts'
import { PhaseMeasure } from './measure.ts'
import { memoryProbes } from './probes.ts'
import { engineDigest, loadPerCore, machine, makeRecord, readRecord, type RunRecord } from './record.ts'
import { reportPage } from './report.ts'
import { explainedLines, phaseLine, summary } from './summary.ts'
import { readTrace } from './trace.ts'

const USAGE = `usage: pnpm run perf doctor [options]               can this computer measure?
       pnpm run perf check <scenario> [options]     does it pass?
       pnpm run perf run [scenario] [options]       measure its memory and frames
       pnpm run perf explain [scenario] --app <folder>   what filled its slow frames?
       pnpm run perf compare [scenario] --base <folder> --change <folder> --metric <name>
                                                    does a build keep more memory than another?
       pnpm run perf report <results>... [--out f]  put measured runs on one page

  A scenario is a file, or one of the tool's own: stand (the default), tour (compare's default),
  there-and-back, meet.
  Results are the folders that runs left.

  --app <folder>        a web build to serve and open; the live dcl.dev page by default
  --metric <name>       compare: engineGrowth, the engine's memory gained a visit, or engineLeft, what
                        the first trip away and back left
  --pairs <number>      compare: launch each build this often, 6 by default; fewer give no verdict
  --hold <seconds>      run, explain, compare: hold every phase this long instead of as long as it says
  --param <name=value>  change one of the scenario's parameters; repeat it for more
  --fresh               a new guest in an empty browser profile, instead of this machine's
  --headless            no window; the browser may then draw with a slower renderer
  --window <WxH>        the window's size, 1280x800 by default
  --gpu-objects         run only: also count the buffers, textures and pipelines on the GPU
  --keep-trace          explain only: keep the browser's trace too; it may hold credentials
  --out <folder>        where to keep the results; report/perf/<scenario>/<time> by default.
                        For a report, the page's file; comparison.html in the first folder by default`

export interface ClientOptions {
  app?: string
  fresh: boolean
  headless: boolean
  windowSize?: [number, number]
}

export interface ScenarioCommand extends ClientOptions {
  command: 'check' | 'run' | 'explain'
  file: string
  holdSeconds?: number
  /** Count what the client holds on the GPU. */
  gpuObjects: boolean
  keepTrace: boolean
  params: Record<string, string>
  out?: string
}

export interface CompareCommand extends Omit<ScenarioCommand, 'command' | 'app' | 'fresh' | 'gpuObjects' | 'keepTrace'> {
  command: 'compare'
  builds: Record<Side, string>
  metric: string
  pairs: number
}

export type Command = ScenarioCommand | CompareCommand | (ClientOptions & { command: 'doctor' }) | { command: 'report'; runs: string[]; out?: string }

export class UsageError extends Error {}

/** `main`'s build is optimized, which drops the names, and a pull request that leaves the engine as
 *  it is takes `main`'s. */
const NAMED_BUILD = "the CI build of a pull request that changes the engine, or yours from `make web-dev`"

/** The options each command takes. */
const TAKES: Record<Command['command'], readonly string[]> = {
  doctor: ['app', 'fresh', 'headless', 'window'],
  check: ['app', 'param', 'fresh', 'headless', 'window', 'out'],
  run: ['app', 'gpu-objects', 'hold', 'param', 'fresh', 'headless', 'window', 'out'],
  explain: ['app', 'hold', 'param', 'fresh', 'headless', 'window', 'out', 'keep-trace'],
  compare: ['base', 'change', 'metric', 'pairs', 'hold', 'param', 'headless', 'window', 'out'],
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
        base: { type: 'string' },
        change: { type: 'string' },
        metric: { type: 'string' },
        pairs: { type: 'string' },
        hold: { type: 'string' },
        param: { type: 'string', multiple: true },
        fresh: { type: 'boolean' },
        'gpu-objects': { type: 'boolean' },
        headless: { type: 'boolean' },
        window: { type: 'string' },
        'keep-trace': { type: 'boolean' },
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
  const file = rest[0] ?? { check: undefined, run: 'stand', explain: 'stand', compare: 'tour' }[command]
  if (!file || rest.length > 1) throw new UsageError(`${command} takes one scenario`)
  if (command === 'explain' && !values.app) throw new UsageError(`explain needs --app <folder>: the live page's engine doesn't name its functions. Give it ${NAMED_BUILD}`)
  const holdSeconds = values.hold === undefined ? undefined : Number(values.hold)
  if (holdSeconds !== undefined && !(holdSeconds >= 0 && holdSeconds <= 3600)) throw new UsageError(`--hold takes seconds, not "${values.hold}"`)
  const params: Record<string, string> = {}
  for (const given of values.param ?? []) {
    const at = given.indexOf('=')
    if (at < 1) throw new UsageError(`--param takes name=value, not "${given}"`)
    params[given.slice(0, at)] = given.slice(at + 1)
  }
  if (command !== 'compare') return { command, file, holdSeconds, params, out: values.out, gpuObjects: values['gpu-objects'] ?? false, keepTrace: values['keep-trace'] ?? false, ...client }
  const { base, change, metric, pairs = '6' } = values
  if (!base || !change) throw new UsageError('compare takes two build folders: --base <folder> --change <folder>')
  if (!metric) throw new UsageError(`say what decides before you run it: --metric ${Object.keys(METRICS).join(' or --metric ')}`)
  if (!Object.hasOwn(METRICS, metric)) throw new UsageError(`compare can't judge "${metric}", only ${Object.keys(METRICS).join(' and ')}. The laptop benchmark judges frame times and peak memory; the page's memory and the counts differ too much between two runs of one build`)
  if (!/^[1-9]\d?$/.test(pairs)) throw new UsageError(`--pairs takes a number from 1 to 99, not "${pairs}"`)
  return { command, builds: { base, change }, metric, pairs: Number(pairs), file, holdSeconds, params, out: values.out, headless: client.headless, windowSize: client.windowSize }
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

/** The one way out for text: a page's message can quote a credential. */
function say(line: string, client?: DclDevClient): void {
  process.stdout.write(`${client ? client.redact(line) : scrubCredentials(line)}\n`)
}

/** The profile and guest of each player of a launch. */
type Slots = (player: number) => Promise<Slot>

/** Open the client in this machine's profile and give it to `use`, with what opens another player's.
 *  Whatever ends the program closes them all. Gives undefined when a signal did: its own exit
 *  follows, so nothing may start after it. */
async function withClient<T>(
  options: ClientOptions & { slots?: Slots },
  use: (client: DclDevClient, ending: { readonly ended: boolean }, open: (signal: AbortSignal) => Promise<DclDevClient>) => Promise<T | undefined>
): Promise<T | undefined> {
  const slots = options.slots ?? (() => (options.fresh ? freshSlot() : takeSlot(slotsDir())))
  const giveUp = new AbortController()
  const clients: Promise<DclDevClient>[] = []
  const open = (signal: AbortSignal): Promise<DclDevClient> => {
    const player = clients.length
    const opening = slots(player).then((slot) =>
      openDclDev({ app: options.app, slot, headless: options.headless, windowSize: options.windowSize, guestName: player === 0 ? undefined : `e2etester${player + 1}`, signal })
    )
    clients.push(opening)
    return opening
  }
  const opened = open(giveUp.signal)
  const ending = closeOnSignal(async () => {
    giveUp.abort()
    await Promise.all(clients.map((opening) => opening.then((client) => client.close(), () => {})))
  })
  try {
    const client = await opened
    try {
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

/** The scenario and its parameters, checked before a browser opens for a run that cannot start. */
async function ready({ file, params }: Pick<ScenarioCommand, 'file' | 'params'>): Promise<{ scenario: Scenario; params: Record<string, string> }> {
  const scenario = await loadScenario(file)
  scenarioRan(scenario)
  try {
    return { scenario, params: runParams(scenario, params) }
  } catch (error) {
    throw new UsageError(message(error))
  }
}

const resultsFolder = (scenario: Scenario): string => path.join(REPORT_DIR, 'perf', safeName(scenario.name), new Date().toISOString().replace(/[:.]/g, '-'))

async function start(options: ScenarioCommand): Promise<number> {
  const { scenario, params } = await ready(options)
  if (options.command === 'explain') {
    await readBuild(options.app!)
    if (!(await namesFunctions(options.app!))) throw new Error(`the engine in ${options.app} doesn't name its functions. Give explain ${NAMED_BUILD}`)
  }
  const launched = await launch(options, scenario, params, options.out ?? resultsFolder(scenario))
  return launched && launched.error === undefined ? 0 : 1
}

/** Open the client once, run the scenario and keep what it leaves in `out`. Gives undefined when a
 *  signal ended it. */
async function launch(options: ScenarioCommand & { slots?: Slots }, scenario: Scenario, params: Record<string, string>, out: string, tell = say): Promise<Required<Launched> | undefined> {
  const explains = options.command === 'explain'
  const startedAt = Date.now()
  const load = loadPerCore()
  tell(`${scenario.name}: opening ${options.app ?? 'https://dcl.dev/play'}`)
  const fresh = options.fresh || scenario.client?.profile === 'fresh'
  return withClient({ ...options, fresh, windowSize: options.windowSize ?? scenario.client?.windowSize }, async (client, ending, open) => {
    const { facts } = client
    tell(`  ${facts.version}, ${facts.browser}, ${facts.guest} guest, in the lobby after ${seconds(Date.now() - startedAt)}`, client)
    if (options.app && !facts.versionChecked) tell('  the folder has no build-info.json, so nothing says which build this is')
    const measures = options.command === 'run'
    const hold = options.command === 'check' ? 'skip' : (options.holdSeconds ?? 'scenario')
    const { gpu, ...view } = await client.display()
    const notes = new Set<string>()
    const note = (problem: string): void => void notes.add(problem)
    // last: the garbage it has the browser collect must not count in the other readings of its phase
    const probes = [...memoryProbes(client, note), ...(options.gpuObjects ? [gpuObjectsProbe(client, note)] : [])]
    const traceFile = explains ? path.join(privateFolder(), 'trace.json.gz') : undefined
    const tracing = traceFile ? new TraceMeasure(client, traceFile) : undefined
    const result = await runScenario(scenario, tracing?.over(client) ?? client, {
      params,
      hold,
      onPhase: (phase) => tell(phaseLine(phase), client),
      open: async (name, signal) => {
        const other = await open(signal)
        tell(`  ${name}: ${other.facts.guest} guest, in the lobby`, other)
        return other
      },
      measure: tracing ?? (measures ? new PhaseMeasure(probes) : undefined)
    })
    if (ending.ended) return undefined
    const record = makeRecord({
      kind: explains ? 'explain' : measures ? 'measure' : 'check',
      scenario: scenario.name,
      params,
      startedAt: new Date(startedAt).toISOString(),
      settings: { gpu, view, headless: options.headless, holdSeconds: hold === 'skip' ? 0 : (options.holdSeconds ?? null) },
      client: { ...facts, ...(options.app ? { engine: await engineDigest(options.app) } : {}) },
      machine: machine(),
      load: { before: load, after: loadPerCore() },
      phases: result.phases,
      notes: [...notes],
      error: result.error
    })
    let error = result.error
    if (tracing) {
      try {
        const explained = await explainRun(tracing, traceFile!, record)
        record.invalid.push(...explained.missing.map((part) => `the trace misses ${part}`))
        const text = `${explainedLines(explained, record).join('\n')}\n`
        Object.assign(result.files, { 'explain.json': `${JSON.stringify(explained, null, 2)}\n`, 'summary.txt': text })
        tell(`\n${text}`, client)
      } catch (problem) {
        // why the scenario failed says more than why its trace can't be read
        error ??= problem
        if (error !== problem) tell(`  its slow frames can't be explained: ${message(problem)}`, client)
      }
    }
    const kept = await keep(out, client, record, result.files)
    if (options.keepTrace) await keepTrace(traceFile!, out)
    if (measures) tell(`\n${summary(record).join('\n')}\n`, client)
    tell(error === undefined ? `PASS in ${seconds(Date.now() - startedAt)}` : `FAIL: ${message(error)}`, client)
    if (result.error instanceof RefusedError) {
      const when = await refusedUntil(result.error.url)
      if (when) tell(`  ${when}`)
    }
    tell(`  results in ${out}`)
    return { record: kept, error }
  })
}

/** A folder that goes with this program, however it ends: a trace can hold credentials. */
function privateFolder(): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'explorer-trace-'))
  process.once('exit', () => rmSync(folder, { recursive: true, force: true }))
  return folder
}

async function explainRun(tracing: TraceMeasure, file: string, { phases }: RunRecord): Promise<Explained> {
  if (tracing.lost === undefined) throw new Error(`there is no trace: ${tracing.problem === undefined ? 'the run ended before its first phase' : message(tracing.problem)}`)
  const explained = explain(await readTrace(file), phases)
  if (tracing.lost) explained.missing.push('events that Chrome dropped')
  return explained
}

async function keepTrace(file: string, out: string): Promise<void> {
  const kept = path.join(out, 'trace.json.gz')
  try {
    await copyFile(file, kept)
  } catch (error) {
    return say(`  the trace was not kept: ${message(error)}`)
  }
  say(`  the trace is ${kept}; open it in Chrome's Performance panel. It is not redacted: don't share it`)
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
      const seen = await withClient(options, lobby)
      // interrupted: it found nothing out
      if (!seen) return 1
      tell(...clientFindings(seen))
    } catch (error) {
      tell({ state: 'problem', what: `the client does not open: ${message(error)}` })
    }
  }
  const problems = found.filter(({ state }) => state === 'problem').length
  say(problems === 0 ? 'Ready: pnpm run perf run' : `Not ready: ${problems} problem${problems > 1 ? 's' : ''}`)
  return problems === 0 ? 0 : 1
}

async function compare(options: CompareCommand): Promise<number> {
  const { builds, pairs } = options
  const { scenario, params } = await ready(options)
  if (scenario.client?.profile === 'fresh') throw new UsageError(`"${scenario.name}" starts with an empty browser profile, and ${2 * pairs} of those ask for more files than dcl.dev gives in an hour`)
  const [base, change] = [await readBuild(builds.base), await readBuild(builds.change)].map((build) => build?.engine?.optimized)
  if (base !== undefined && change !== undefined && base !== change) throw new Error(`only the ${base ? 'base' : 'change'} is optimized, and that changes more than the code does. CI optimizes a pull request's build once it has the performance-suite label`)
  // another slot has another cache and guest, and the launches must differ in the build alone
  const shared: ReturnType<typeof shareSlot>[] = []
  try {
    return await comparePairsIn(async (player) => (shared[player] ??= shareSlot(await takeSlot(slotsDir()))).each, options, scenario, params, [base, change].includes(undefined))
  } finally {
    for (const slot of shared) await slot.release()
  }
}

async function comparePairsIn(slots: Slots, { builds, metric, pairs, ...options }: CompareCommand, scenario: Scenario, params: Record<string, string>, unsure: boolean): Promise<number> {
  const out = options.out ?? resultsFolder(scenario)
  const folders: string[] = []
  const once = async (side: Side, command: 'check' | 'run', name: string): Promise<Launched | undefined> => {
    const folder = path.join(out, name)
    const launched = await launch({ ...options, command, app: builds[side], slots, fresh: false, gpuObjects: false, keepTrace: false }, scenario, params, folder, () => {}).catch((error: unknown) => ({ error }))
    if (command === 'run' && launched && 'record' in launched) folders.push(folder)
    return launched
  }
  say(`${scenario.name}: ${pairs} pair${pairs > 1 ? 's' : ''} of launches, after one of each build that fills the browser's cache`)
  if (pairs < 6) say('  a verdict takes six pairs: this shows the numbers alone')
  if (unsure) say('  not both folders say whether they are optimized. An optimized build beside one that is not differs by more than the code')
  for (const side of ['base', 'change'] as const) {
    const filled = await once(side, 'check', `cache-${side}`)
    if (!filled) return 1
    if (filled.error !== undefined) throw new Error(`the ${side} does not pass the scenario: ${message(filled.error)}`)
  }
  const startedAt = Date.now()
  let left = pairs
  const compared = await comparePairs(metric, pairs, (side, pair) => once(side, 'run', `pair-${pair}-${side}`), (pair, index) => {
    if (pair.dropped.length === 0) left--
    const minutes = Math.round(((Date.now() - startedAt) / 60_000 / index) * left)
    say(`${pairLine(pair, index)}${minutes > 0 ? `; about ${minutes} min left` : ''}`)
  })
  if (!compared) return 1
  const text = comparedLines(compared).join('\n')
  await mkdir(out, { recursive: true })
  const named = await Promise.all(folders.map(async (folder) => ({ name: path.basename(folder), record: await readRecord(folder) })))
  await writeFile(path.join(out, 'compare.json'), scrubCredentials(`${JSON.stringify(compared, null, 2)}\n`))
  await writeFile(path.join(out, 'summary.txt'), scrubCredentials(`${text}\n`))
  if (named.length > 0) await writeFile(path.join(out, 'comparison.html'), reportPage(named))
  say(`\n${text}\n\n  results in ${out}`)
  return compared.pairs.filter(({ dropped }) => dropped.length === 0).length === pairs ? 0 : 1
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
      case 'compare':
        return await compare(options)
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
