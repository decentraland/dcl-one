// `pnpm run perf`: run an Explorer scenario on dcl.dev. `check` says whether it passes; it
// measures nothing and does not hold. profile/README.md is its guide.
import { access, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { scrubCredentials } from '../driver/console.ts'
import { openDclDev, refusedUntil, type DclDevClient } from '../driver/dcl-dev.ts'
import { REPORT_DIR } from '../driver/paths.ts'
import { safeName } from '../driver/report.ts'
import { message, RefusedError, runParams, runScenario, type Phase, type RunResult } from '../driver/run-scenario.ts'
import { scenarioRan, type Scenario } from '../driver/scenario.ts'
import { freshSlot, slotsDir, takeSlot } from '../driver/slot.ts'
import { parseWindowSize } from '../driver/target.ts'
import { BootError } from '../driver/web.ts'
import { closeOnSignal } from '../scripts/drive.ts'

const USAGE = `usage: pnpm run perf check <scenario file> [options]

  --app <folder>        a web build to serve and open; the live dcl.dev page by default
  --param <name=value>  change one of the scenario's parameters; repeat it for more
  --fresh               a new guest in an empty browser profile, instead of this machine's
  --headless            no window; the browser may then draw with a slower renderer
  --window <WxH>        the window's size, 1280x800 by default
  --out <folder>        where to keep the results; report/perf/<scenario>/<time> by default`

export interface CheckOptions {
  file: string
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
  const [command, file, ...rest] = positionals
  if (command !== 'check') throw new UsageError(command ? `there is no command "${command}"` : 'say what to do')
  if (!file || rest.length > 0) throw new UsageError('check takes one scenario file')
  if (values.window !== undefined && !/^\d+x\d+$/.test(values.window)) throw new UsageError(`--window takes <width>x<height>, not "${values.window}"`)
  const params: Record<string, string> = {}
  for (const given of values.param) {
    const at = given.indexOf('=')
    if (at < 1) throw new UsageError(`--param takes name=value, not "${given}"`)
    params[given.slice(0, at)] = given.slice(at + 1)
  }
  return {
    file,
    app: values.app,
    params,
    fresh: values.fresh,
    headless: values.headless,
    windowSize: values.window === undefined ? undefined : parseWindowSize(values.window),
    out: values.out
  }
}

/** The scenario a file exports by default. */
export async function loadScenario(file: string): Promise<Scenario> {
  await access(file).catch(() => {
    throw new UsageError(`there is no file ${file}`)
  })
  const module = (await import(pathToFileURL(path.resolve(file)).href)) as { default?: Partial<Scenario> }
  const scenario = module.default
  if (typeof scenario?.name !== 'string' || typeof scenario.run !== 'function') throw new UsageError(`${file} exports no scenario: export default defineScenario({ ... })`)
  return scenario as Scenario
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`

export function phaseLine({ name, durationMs, marks, error }: Phase): string {
  const moments = Object.entries(marks).map(([event, ms]) => `${event} ${seconds(ms)}`).join(', ')
  return `  ${name.padEnd(28)} ${seconds(durationMs).padStart(8)}${moments ? `   ${moments}` : ''}${error ? '   FAILED' : ''}`
}

/** Everything a run leaves, without credentials. */
export async function keep(dir: string, client: Pick<DclDevClient, 'facts' | 'redact'>, result: RunResult): Promise<void> {
  await mkdir(dir, { recursive: true })
  const { phases, error, files } = result
  const run = { client: client.facts, phases, ...(error === undefined ? {} : { error: message(error) }) }
  const all: RunResult['files'] = { ...files, 'run.json': `${JSON.stringify(run, null, 2)}\n` }
  for (const [name, content] of Object.entries(all)) await writeFile(path.join(dir, name), typeof content === 'string' ? client.redact(content) : content)
}

/** The one way out for text: a page's message can quote a credential. */
function say(line: string, client?: DclDevClient): void {
  process.stdout.write(`${client ? client.redact(line) : scrubCredentials(line)}\n`)
}

async function check(options: CheckOptions): Promise<number> {
  const scenario = await loadScenario(options.file)
  // before a browser opens for a run that cannot start
  scenarioRan(scenario)
  try {
    runParams(scenario, options.params)
  } catch (error) {
    throw new UsageError(message(error))
  }
  const startedAt = Date.now()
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
    const result = await runScenario(scenario, client, { params: options.params, hold: 'skip', onPhase: (phase) => say(phaseLine(phase), client) })
    if (ending.ended) return 1
    const out = options.out ?? path.join(REPORT_DIR, 'perf', safeName(scenario.name), new Date(startedAt).toISOString().replace(/[:.]/g, '-'))
    await keep(out, client, result)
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
    return await check(parseCommand(argv))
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
