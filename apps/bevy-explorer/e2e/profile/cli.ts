// `pnpm run perf`: run an Explorer scenario on dcl.dev. `check` says whether it passes: it measures
// nothing and does not hold. `run` measures it, `explain` names what filled its slow frames,
// `compare` runs two builds in pairs, `report` shows measured runs on one page and `doctor` says
// whether this machine can measure.
// profile/README.md is its guide.
import { access, copyFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { scrubCredentials } from '../driver/console.ts'
import { readBuild, refusedUntil } from '../driver/dcl-dev.ts'
import { PACKAGE_ROOT } from '../driver/paths.ts'
import { message, RefusedError, runParams, runScenario } from '../driver/run-scenario.ts'
import { scenarioRan, type Scenario } from '../driver/scenario.ts'
import { shareSlot, slotsDir, takeSlot } from '../driver/slot.ts'
import { parseWindowSize } from '../driver/target.ts'
import { BootError, findChrome } from '../driver/web.ts'
import { comparedLines, comparePairs, type Launched, METRICS, pairLine, type Side } from './compare.ts'
import { clientFindings, contentFinding, type Finding, findingLine, freeGiB, lobby, machineFindings } from './doctor.ts'
import { readEngineNames } from './engine-names.ts'
import { TraceMeasure, unexplainable } from './explain-run.ts'
import { gpuObjectsProbe } from './gpu-objects.ts'
import { type ClientOptions, explainRun, hearStrays, keep, privateFolder, recorder, resultsFolder, say, type Slots, type Tools, UsageError, withClient } from './launch.ts'
import { PhaseMeasure } from './measure.ts'
import { memoryProbes } from './probes.ts'
import { loadPerCore, readRecord } from './record.ts'
import { reportPage } from './report.ts'
import { ask, type AskCommand, type OpenCommand, openSession, parseSession, SESSION_TAKES, type SessionCommand } from './session-cli.ts'
import { explainedLines, phaseLine, summary } from './summary.ts'

const USAGE = `usage: pnpm run perf doctor [options]               can this computer measure?
       pnpm run perf check <scenario> [options]     does it pass?
       pnpm run perf run [scenario] [options]       measure its memory and frames
       pnpm run perf explain [scenario] --app <folder> | --names <file>
                                                    what filled its slow frames?
       pnpm run perf compare [scenario] --base <folder> --change <folder> --metric <name>
                                                    does a build keep more memory than another?
       pnpm run perf report <results>... [--out f]  put measured runs on one page

  A client that stays open, driven one command at a time:
       pnpm run perf open [options]                 open it, in the lobby
       pnpm run perf go <place>                     genesis, x.dcl.eth, -71,-18 or a realm's address
       pnpm run perf do <line | snippet | ->        run a console line, or a scenario's JavaScript
       pnpm run perf look                           a picture, the place, the players, the controls
       pnpm run perf logs [pattern] [--last n]      what the page and its workers said
       pnpm run perf profile start [name] [--trace | --gpu-objects]
       pnpm run perf profile stop                   what it measured, or what filled the slow frames
       pnpm run perf status                         what it is doing, and did last
       pnpm run perf save <file>                    write its steps as a scenario
       pnpm run perf close

  A scenario is a file, or one of the tool's own: stand (the default), tour (compare's default),
  there-and-back, meet.
  Results are the folders that runs left.

  --app <folder>        a web build to serve and open; the live dcl.dev page by default
  --names <file>        explain, open: the names of the engine's functions, for an engine that doesn't
                        carry them, such as the live page's
  --metric <name>       compare: engineGrowth, the engine's memory gained a visit, or engineLeft, what
                        the first trip away and back left
  --pairs <number>      compare: launch each build this often, 6 by default; fewer give no verdict
  --hold <seconds>      run, explain, compare: hold every phase this long instead of as long as it says
  --param <name=value>  change one of the scenario's parameters; repeat it for more
  --fresh               a new guest in an empty browser profile, instead of this machine's
  --headless            no window; the browser may then draw with a slower renderer
  --window <WxH>        the window's size, 1280x800 by default
  --gpu-objects         run, profile start: also count the buffers, textures and pipelines on the GPU
  --keep-trace          explain only: keep the browser's trace too; it may hold credentials
  --session <name>      an open client's name, for more than one at a time
  --idle <minutes>      open: close it after this long without a command, 30 by default
  --timeout <seconds>   do: how long to wait for it, 300 by default
  --trace               profile start: record what fills the slow frames, instead of measuring
  --json                an open client's reply for a program: ok, text, value and news
  --out <folder>        where to keep the results; report/perf/<scenario>/<time> by default.
                        For a report, the page's file; comparison.html in the first folder by default`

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

export type Command = { command: 'help' } | ScenarioCommand | CompareCommand | OpenCommand | AskCommand | (ClientOptions & { command: 'doctor' }) | { command: 'report'; runs: string[]; out?: string }

/** The options each command takes. */
const TAKES: Record<Exclude<Command['command'], 'ask' | 'help'> | SessionCommand, readonly string[]> = {
  doctor: ['app', 'fresh', 'headless', 'window'],
  check: ['app', 'param', 'fresh', 'headless', 'window', 'out'],
  run: ['app', 'gpu-objects', 'hold', 'param', 'fresh', 'headless', 'window', 'out'],
  explain: ['app', 'names', 'hold', 'param', 'fresh', 'headless', 'window', 'out', 'keep-trace'],
  compare: ['base', 'change', 'metric', 'pairs', 'hold', 'param', 'headless', 'window', 'out'],
  report: ['out'],
  ...SESSION_TAKES
}

export function parseCommand(argv: string[]): Command {
  let parsed
  try {
    parsed = parseArgs({
      // a parcel west of the centre begins as an option does
      args: argv.map((given) => (/^-\d+,-?\d+$/.test(given) ? ` ${given}` : given)),
      allowPositionals: true,
      options: {
        app: { type: 'string' },
        names: { type: 'string' },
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
        session: { type: 'string' },
        idle: { type: 'string' },
        timeout: { type: 'string' },
        last: { type: 'string' },
        trace: { type: 'boolean' },
        json: { type: 'boolean' },
        out: { type: 'string' },
        help: { type: 'boolean', short: 'h' }
      }
    })
  } catch (error) {
    throw new UsageError(message(error))
  }
  const { values, positionals } = parsed
  const [command, ...rest] = positionals
  if (values.help) return { command: 'help' }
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
    names: values.names,
    fresh: values.fresh ?? false,
    headless: values.headless ?? false,
    windowSize: values.window === undefined ? undefined : parseWindowSize(values.window)
  }
  if (Object.hasOwn(SESSION_TAKES, command)) return parseSession(command as SessionCommand, rest, values, client)
  if (command === 'doctor') {
    if (rest.length > 0) throw new UsageError('doctor takes no scenario')
    return { command, ...client }
  }
  if (command !== 'check' && command !== 'run' && command !== 'explain' && command !== 'compare') throw new UsageError(`there is no command "${command}"`)
  const file = rest[0] ?? { check: undefined, run: 'stand', explain: 'stand', compare: 'tour' }[command]
  if (!file || rest.length > 1) throw new UsageError(`${command} takes one scenario`)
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

function isCommand(name: string): name is keyof typeof TAKES {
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

async function start(options: ScenarioCommand, tools: Tools): Promise<number> {
  const { scenario, params } = await ready(options)
  if (options.command === 'explain') {
    if (options.app) await readBuild(options.app)
    const why = await unexplainable(options)
    if (why) throw new Error(why)
  }
  const launched = await launch({ ...options, ...tools }, scenario, params, options.out ?? resultsFolder(scenario.name))
  return launched && launched.error === undefined ? 0 : 1
}

/** Open the client once, run the scenario and keep what it leaves in `out`. Gives undefined when a
 *  signal ended it. */
async function launch(options: ScenarioCommand & Tools, scenario: Scenario, params: Record<string, string>, out: string, tell = say): Promise<Required<Launched> | undefined> {
  const explains = options.command === 'explain'
  const startedAt = Date.now()
  const load = loadPerCore()
  tell(`${scenario.name}: opening ${options.app ?? 'https://dcl.dev/play'}`)
  const fresh = options.fresh || scenario.client?.profile === 'fresh'
  // nobody else hears of it before the scenario runs, and the client may never open: it ends the launch
  const broken = new AbortController()
  let hear = (error: unknown): void => broken.abort(new Error(`something failed before the scenario began, with nobody waiting for it: ${message(error)}`, { cause: error }))
  const deafen = hearStrays((error) => hear(error))
  return withClient({ ...options, signal: broken.signal, fresh, windowSize: options.windowSize ?? scenario.client?.windowSize }, async (client, ending, open) => {
    const { facts } = client
    tell(`  ${facts.version}, ${facts.browser}, ${facts.guest} guest, in the lobby after ${seconds(Date.now() - startedAt)}`, client)
    if (options.app && !facts.versionChecked) tell('  the folder does not say which commit it was built from')
    const measures = options.command === 'run'
    const hold = options.command === 'check' ? 'skip' : (options.holdSeconds ?? 'scenario')
    const toRecord = await recorder(client, options)
    const notes = new Set<string>()
    const note = (problem: string): void => void notes.add(problem)
    // last: the garbage it has the browser collect must not count in the other readings of its phase
    const probes = [...memoryProbes(client, note), ...(options.gpuObjects ? [gpuObjectsProbe(client, note)] : [])]
    const traceFile = explains ? path.join(privateFolder(), 'trace.json.gz') : undefined
    const tracing = traceFile ? new TraceMeasure(client, traceFile) : undefined
    broken.signal.throwIfAborted()
    const result = await runScenario(scenario, tracing?.over(client) ?? client, {
      params,
      hold,
      onPhase: (phase) => tell(phaseLine(phase), client),
      open: async (name, signal) => {
        const other = await open(signal)
        tell(`  ${name}: ${other.facts.guest} guest, in the lobby`, other)
        return other
      },
      measure: tracing ?? (measures ? new PhaseMeasure(probes) : undefined),
      strays: (tell) => void (hear = tell)
    })
    hear = (error) => say(`  something failed after the run, with nobody waiting for it: ${message(error)}`, client)
    if (ending.ended) return undefined
    const record = toRecord({
      kind: explains ? 'explain' : measures ? 'measure' : 'check',
      scenario: scenario.name,
      params,
      startedAt: new Date(startedAt).toISOString(),
      holdSeconds: hold === 'skip' ? 0 : (options.holdSeconds ?? null),
      loadBefore: load,
      phases: result.phases,
      notes: [...notes],
      error: result.error
    })
    let error = result.error
    if (tracing) {
      try {
        const explained = await explainRun(tracing, traceFile!, record.phases, options.names ? (await readEngineNames(options.names)).names : undefined)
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
    .catch((error: unknown) => {
      throw broken.signal.aborted ? broken.signal.reason : error
    })
    .finally(deafen)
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
  say(problems === 0 ? 'Ready: pnpm run perf open, to look into something, or pnpm run perf run, to measure' : `Not ready: ${problems} problem${problems > 1 ? 's' : ''}`)
  return problems === 0 ? 0 : 1
}

async function compare(options: CompareCommand, { slots, openClient }: Tools): Promise<number> {
  const { builds, pairs } = options
  const { scenario, params } = await ready(options)
  if (scenario.client?.profile === 'fresh') throw new UsageError(`"${scenario.name}" starts with an empty browser profile, and ${2 * pairs} of those ask for more files than dcl.dev gives in an hour`)
  const [base, change] = [await readBuild(builds.base), await readBuild(builds.change)].map((build) => build?.engine?.optimized)
  if (base !== undefined && change !== undefined && base !== change) throw new Error(`only the ${base ? 'base' : 'change'} is optimized, and that changes more than the code does. CI optimizes a pull request's build once it has the performance-suite label`)
  // another slot has another cache and guest, and the launches must differ in the build alone
  const shared: ReturnType<typeof shareSlot>[] = []
  try {
    const each: Slots = async (player) => (shared[player] ??= shareSlot(await takeSlot(slotsDir()))).each
    return await comparePairsIn({ openClient, slots: slots ?? each }, options, scenario, params, [base, change].includes(undefined))
  } finally {
    for (const slot of shared) await slot.release()
  }
}

async function comparePairsIn(tools: Tools, { builds, metric, pairs, ...options }: CompareCommand, scenario: Scenario, params: Record<string, string>, unsure: boolean): Promise<number> {
  const out = options.out ?? resultsFolder(scenario.name)
  const folders: string[] = []
  const once = async (side: Side, command: 'check' | 'run', name: string): Promise<Launched | undefined> => {
    const folder = path.join(out, name)
    const launched = await launch({ ...options, command, app: builds[side], ...tools, fresh: false, gpuObjects: false, keepTrace: false }, scenario, params, folder, () => {}).catch((error: unknown) => ({ error }))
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

/** Run a command line; gives the exit code. */
export async function main(argv: string[], tools: Tools = {}): Promise<number> {
  try {
    const options = parseCommand(argv)
    switch (options.command) {
      case 'doctor':
        return await doctor(options)
      case 'compare':
        return await compare(options, tools)
      case 'report':
        return await report(options)
      case 'help':
        say(USAGE)
        return 0
      case 'open':
        return await openSession(options)
      case 'ask':
        return await ask(options)
      default:
        return await start(options, tools)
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
