// The `perf` command line, and that a scenario file which only gets loaded never counts as run.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { scrubCredentials } from '../driver/console.ts'
import { PACKAGE_ROOT } from '../driver/paths.ts'
import { loadScenario, parseCommand, type CompareCommand, type ScenarioCommand } from '../profile/cli.ts'
import { keep, UsageError } from '../profile/launch.ts'
import type { RunRecord } from '../profile/record.ts'
import { phaseLine } from '../profile/summary.ts'
import { scenarioRan } from '../driver/scenario.ts'

const SCENARIO = path.join(PACKAGE_ROOT, 'profile', 'scenarios', 'there-and-back.ts')
const PERF = path.join(PACKAGE_ROOT, 'profile', 'cli.ts')

function node(...args: string[]): { status: number | null; output: string } {
  // a test runner started inside another one would report to it instead of printing
  const { NODE_TEST_CONTEXT: _, ...env } = process.env
  const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8', env })
  return { status, output: stdout + stderr }
}

describe('when a command line is read', () => {
  it('should take the file, the build and the parameters', () => {
    const { file, app, params, fresh } = parseCommand(['check', 'route.ts', '--app', 'dist/web', '--param', 'world=x.dcl.eth', '--param', 'query=a=b', '--fresh']) as ScenarioCommand
    assert.deepEqual({ file, app, params, fresh }, { file: 'route.ts', app: 'dist/web', params: { world: 'x.dcl.eth', query: 'a=b' }, fresh: true })
  })

  it('should measure standing in the Plaza when it names no scenario', () => {
    const { command, file, holdSeconds } = parseCommand(['run']) as ScenarioCommand
    assert.deepEqual({ command, file, holdSeconds }, { command: 'run', file: 'stand', holdSeconds: undefined })
  })

  it('should take how long every phase holds', () => {
    assert.equal((parseCommand(['run', 'tour', '--hold', '0']) as ScenarioCommand).holdSeconds, 0)
  })

  it('should explain standing in the Plaza when it names no scenario', () => {
    const { command, file, app, keepTrace } = parseCommand(['explain', '--app', 'dist', '--keep-trace']) as ScenarioCommand
    assert.deepEqual({ command, file, app, keepTrace }, { command: 'explain', file: 'stand', app: 'dist', keepTrace: true })
  })

  it('should compare two builds on a tour in six pairs when it names no other', () => {
    const { command, file, builds, metric, pairs } = parseCommand(['compare', '--base', 'a', '--change', 'b', '--metric', 'engineGrowth']) as CompareCommand
    assert.deepEqual({ command, file, builds, metric, pairs }, { command: 'compare', file: 'tour', builds: { base: 'a', change: 'b' }, metric: 'engineGrowth', pairs: 6 })
  })

  it('should take the runs to put on one page', () => {
    assert.deepEqual(parseCommand(['report', 'a', 'b', '--out', 'x.html']), { command: 'report', runs: ['a', 'b'], out: 'x.html' })
  })

  for (const [what, args, says] of [
    ['no command', [], /say what to do/],
    ['an unknown command', ['fly', 'route.ts'], /there is no command "fly"/],
    ['no file to check', ['check'], /takes one scenario/],
    ['two files', ['check', 'a.ts', 'b.ts'], /takes one scenario/],
    ['a hold in a check', ['check', 'a.ts', '--hold', '5'], /check takes no --hold/],
    ['to keep the trace of a run that records none', ['run', '--keep-trace'], /run takes no --keep-trace/],
    ['to compare one build', ['compare', '--base', 'a', '--metric', 'engineGrowth'], /compare takes two build folders/],
    ['to compare without saying what decides', ['compare', '--base', 'a', '--change', 'b'], /--metric engineGrowth or --metric engineLeft/],
    ['to compare what the laptop benchmark judges', ['compare', '--base', 'a', '--change', 'b', '--metric', 'frameP95Ms'], /can't judge "frameP95Ms".*The laptop benchmark judges frame times/],
    ['to compare with empty profiles', ['compare', '--base', 'a', '--change', 'b', '--metric', 'engineLeft', '--fresh'], /compare takes no --fresh/],
    ['no pairs', ['compare', '--base', 'a', '--change', 'b', '--metric', 'engineLeft', '--pairs', '0'], /--pairs takes a number from 1 to 99/],
    ['a report of nothing', ['report'], /takes the results folder/],
    ['a report of a build', ['report', 'a', '--app', 'dist'], /report takes no --app/],
    ['a scenario to examine', ['doctor', 'tour'], /doctor takes no scenario/],
    ['a name every object has', ['toString'], /there is no command "toString"/],
    ['a hold that is no time', ['run', '--hold', 'long'], /--hold takes seconds/],
    ['a parameter without a value', ['check', 'a.ts', '--param', 'world'], /--param takes name=value/],
    ['an unknown option', ['check', 'a.ts', '--fast'], /--fast/],
    ['a window size that is none', ['check', 'a.ts', '--window', 'big'], /--window takes <width>x<height>, not "big"/]
  ] as const) {
    it(`should refuse ${what}`, () => {
      assert.throws(() => parseCommand([...args]), (error: unknown) => error instanceof UsageError && says.test(error.message))
    })
  }

  it('should give its usage when asked for it', () => {
    const { status, output } = node(PERF, 'open', '--help')
    assert.equal(status, 0)
    assert.match(output, /^usage: pnpm run perf doctor/)
  })

  it('should exit with 2 and say how to use it', () => {
    const { status, output } = node(PERF, 'fly')
    assert.equal(status, 2)
    assert.match(output, /usage: pnpm run perf doctor/)
  })
})

describe('when runs are reported', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'perf-report-'))
    const phases = [{ name: 'at plaza', startMs: 0, durationMs: 1, marks: {} }]
    for (const run of ['one', 'two']) {
      const record = { schema: 1, kind: 'measure', scenario: 'stand', params: {}, startedAt: '2026-12-23T09:00:00.000Z', settings: { gpu: 'GPU', view: { width: 1, height: 1, pixelRatio: 1 }, headless: false, holdSeconds: null }, client: { target: 'app', version: 'bevy-web-1', browser: 'Chrome' }, machine: {}, load: { before: 0, after: 0 }, phases, invalid: [], notes: [] }
      await keep(path.join(dir, run), { redact: scrubCredentials }, record as unknown as RunRecord, {})
    }
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('should put both on a page of their own, beside the one each run left', async () => {
    const { status } = node(PERF, 'report', path.join(dir, 'one'), path.join(dir, 'two'))
    assert.equal(status, 0)
    assert.match(await readFile(path.join(dir, 'one', 'report.html'), 'utf8'), /1 run of/)
    assert.match(await readFile(path.join(dir, 'one', 'comparison.html'), 'utf8'), /2 runs of/)
  })

  it('should refuse a run that was slowed down to explain it', async () => {
    const file = path.join(dir, 'one', 'run.json')
    await writeFile(file, (await readFile(file, 'utf8')).replace('"measure"', '"explain"'))
    const { status, output } = node(PERF, 'report', path.join(dir, 'one'))
    assert.equal(status, 1)
    assert.match(output, /recording them slowed the client down: use perf run/)
  })

  it('should fail for a folder without results', () => {
    const { status, output } = node(PERF, 'report', path.join(dir, 'one'), dir)
    assert.equal(status, 1)
    assert.match(output, /holds no results of a run/)
  })
})

describe('when builds are compared that cannot be', () => {
  let folder: string

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'perf-compare-'))
    for (const [build, optimized] of [['main', true], ['pr', false]] as const) {
      await mkdir(path.join(folder, build, 'engine'), { recursive: true })
      for (const file of ['index.html', 'app.html', 'engine/engine.js']) await writeFile(path.join(folder, build, file), '')
      await writeFile(path.join(folder, build, 'build-info.json'), JSON.stringify({ revision: 'a', engine: { revision: 'a', optimized } }))
    }
  })

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true })
  })

  const compare = (...args: string[]): ReturnType<typeof node> => node(PERF, 'compare', '--metric', 'engineLeft', '--base', path.join(folder, 'main'), ...args)

  it('should fail before a browser opens when only one of them is optimized, and say how to get the other', () => {
    const { status, output } = compare('--change', path.join(folder, 'pr'))
    assert.equal(status, 1)
    assert.match(output, /only the base is optimized.*the performance-suite label/)
  })

  it('should fail for a folder that is no build', () => {
    const { status, output } = compare('--change', folder)
    assert.equal(status, 1)
    assert.match(output, /is not a web build: it has no index\.html/)
  })
})

describe('when a build is explained that cannot be', () => {
  let folder: string

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'perf-explain-'))
    await mkdir(path.join(folder, 'engine', 'pkg'), { recursive: true })
    for (const file of ['index.html', 'app.html', 'engine/engine.js']) await writeFile(path.join(folder, file), '')
    await writeFile(path.join(folder, 'engine', 'pkg', 'webgpu_build_bg.wasm'), Buffer.from('\0asm\x01\0\0\0', 'latin1'))
  })

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true })
  })

  it('should fail for a folder that is no build', () => {
    const { status, output } = node(PERF, 'explain', '--app', path.join(folder, 'engine'))
    assert.equal(status, 1)
    assert.match(output, /is not a web build: it has no index\.html/)
  })

  it('should fail before a browser opens when its functions have no names, and say which builds have them', () => {
    const { status, output } = node(PERF, 'explain', '--app', folder)
    assert.equal(status, 1)
    assert.match(output, /doesn't name its functions\. Give their names with --names, or use --app with the CI build of a pull request that changes the engine/)
    assert.doesNotMatch(output, /opening/)
  })
})

describe('when a scenario file is loaded', () => {
  it('should give the scenario it exports', async () => {
    const scenario = await loadScenario(SCENARIO)
    scenarioRan(scenario)
    assert.equal(scenario.name, 'there and back')
  })

  for (const name of ['stand', 'tour', 'there-and-back', 'meet']) {
    it(`should find ${name} by its name`, async () => {
      const scenario = await loadScenario(name)
      scenarioRan(scenario)
      assert.equal(scenario.name, name.replaceAll('-', ' '))
    })
  }

  it('should refuse a name that is none', async () => {
    await assert.rejects(loadScenario('nowhere'), (error: unknown) => error instanceof UsageError && error.message === 'there is no scenario "nowhere"')
  })

  it('should refuse a file that is not there', async () => {
    await assert.rejects(loadScenario('nowhere.ts'), (error: unknown) => error instanceof UsageError && /there is no file nowhere\.ts/.test(error.message))
  })

  it('should refuse a file that exports none', async () => {
    await assert.rejects(loadScenario(path.join(PACKAGE_ROOT, 'driver', 'wait.ts')), /exports no scenario/)
  })
})

describe('when a command runs a scenario', () => {
  const ENGINE = ['engine/engine.js', 'engine/pkg/webgpu_build.js', 'engine/pkg/webgpu_build_bg.wasm']
  let dir: string
  let result: ReturnType<typeof node>
  const at = (name: string): string => path.join(dir, name)
  const read = async <T>(name: string): Promise<T> => JSON.parse(await readFile(at(name), 'utf8')) as T

  const scenario = async (body: string): Promise<string> => {
    const url = (name: string): string => pathToFileURL(path.join(PACKAGE_ROOT, 'driver', name)).href
    await writeFile(at('case.ts'), `import { place } from '${url('places.ts')}'
import { defineScenario } from '${url('scenario.ts')}'
export default defineScenario({ name: 'case', async run({ explorer, enter, sleep, phase }) { await enter(place('0,0')); ${body} } })
`)
    return at('case.ts')
  }
  const perf = (...args: string[]): void => void (result = node(path.join(PACKAGE_ROOT, 'test', 'fake-perf.ts'), ...args, '--out', at('out')))

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'perf-test-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  describe('and it does all it says', () => {
    beforeEach(async () => perf('check', await scenario("await phase('stay', { holdSeconds: 60 })")))

    it('should pass with exit code 0', () => {
      assert.equal(result.status, 0, result.output)
      assert.match(result.output, /^PASS in /m)
    })

    it('should not hold in a check', async () => {
      const { phases } = await read<RunRecord>('out/run.json')
      assert.deepEqual(phases.map(({ name, heldMs }) => [name, heldMs]), [['enter 0,0', undefined], ['stay', undefined]])
    })
  })

  describe('and it is measured for as long as the command says', () => {
    beforeEach(async () => perf('run', await scenario("await phase('stay', { holdSeconds: 60 })"), '--hold', '0.1'))

    it('should hold for that long and read the engine', async () => {
      assert.equal(result.status, 0, result.output)
      const { phases } = await read<RunRecord>('out/run.json')
      assert.deepEqual([phases[1]!.heldMs, phases[1]!.readings!.engineMiB!.value], [100, 400])
    })
  })

  describe('and something nobody waits for fails while the client opens', () => {
    beforeEach(async () => {
      process.env.STRAY = '1'
      perf('check', await scenario(''))
    })

    afterEach(() => {
      delete process.env.STRAY
    })

    it('should end at once and say so, not wait for the client', () => {
      assert.equal(result.status, 1)
      assert.match(result.output, /^FAIL: something failed before the scenario began, with nobody waiting for it: nobody waited$/m)
    })
  })

  describe('and a step of it fails', () => {
    beforeEach(async () => perf('check', await scenario("throw new Error('the door is shut')")))

    it('should fail with exit code 1 and say why', () => {
      assert.equal(result.status, 1)
      assert.match(result.output, /^FAIL: the door is shut$/m)
    })
  })

  describe('and what it does not wait for fails', () => {
    beforeEach(async () => perf('check', await scenario("void explorer.json('/no_such'); await phase('stay', {}, () => new Promise((resolve) => setTimeout(resolve, 5_000)))")))

    it('should fail at once and say so', () => {
      assert.equal(result.status, 1)
      assert.match(result.output, /^FAIL: the scenario left something behind that failed: `\/no_such` failed/m)
    })

    it('should keep its record', async () => {
      const { phases, error } = await read<RunRecord>('out/run.json')
      assert.deepEqual(phases.map((phase) => [phase.name, phase.error !== undefined]), [['enter 0,0', false], ['stay', true]])
      assert.match(error!, /left something behind/)
    })
  })

  describe('and its last check is not waited for', () => {
    beforeEach(async () => perf('check', await scenario("void explorer.json('/no_such')")))

    it('should not pass', () => {
      assert.equal(result.status, 1, result.output)
      assert.match(result.output, /^FAIL: the scenario left something behind that failed/m)
    })
  })

  describe("and the names it is given are another engine's", () => {
    beforeEach(async () => {
      await writeFile(at('names.gz'), gzipSync(`engine ${'a'.repeat(40)} ${'b'.repeat(64)}\n0:f\n`))
      perf('explain', await scenario(''), '--names', at('names.gz'))
    })

    it('should refuse them before it does anything, and close the client', () => {
      assert.equal(result.status, 1)
      assert.match(result.output, /^FAIL: the names are those of the engine a{40}, and this is bevy-web-abc$/m)
      assert.match(result.output, /^client 1 closed$/m)
      assert.doesNotMatch(result.output, /enter 0,0/)
    })
  })

  describe('and two builds are compared with it', () => {
    const stays = "for (const _ of [1, 2]) await phase('stay', { holdSeconds: 0.01 })"
    const compare = async (body: string): Promise<void> => {
      for (const build of ['base', 'change']) {
        await mkdir(at(`${build}/engine/pkg`), { recursive: true })
        await writeFile(at(`${build}/build-info.json`), JSON.stringify({ revision: 'local' }))
        for (const file of ['index.html', 'app.html', ...ENGINE]) await writeFile(at(`${build}/${file}`), build)
      }
      perf('compare', await scenario(body), '--base', at('base'), '--change', at('change'), '--metric', 'engineLeft', '--pairs', '1')
    }

    it('should pass once it has every pair, after a launch of each that fills the cache', async () => {
      await compare(stays)
      assert.equal(result.status, 0, result.output)
      assert.match(result.output, /^client 4 closed$/m)
      assert.doesNotMatch(result.output, /client 5/)
      const { pairs } = await read<{ pairs: { dropped: string[] }[] }>('out/compare.json')
      assert.deepEqual(pairs.map(({ dropped }) => dropped), [[]])
    })

    it('should end when a build does not pass the scenario at all', async () => {
      await compare("throw new Error('the door is shut')")
      assert.equal(result.status, 1)
      assert.match(result.output, /^FAIL: the base does not pass the scenario: the door is shut$/m)
      assert.doesNotMatch(result.output, /client 2/)
    })

    it('should not pass without its pairs, and say which build failed more', async () => {
      await compare(`${stays}; if (process.env.BUILD === 'change' && Number(process.env.LAUNCH) > 2) throw new Error('the door is shut')`)
      assert.equal(result.status, 1, result.output)
      assert.match(result.output, /FAILS MORE|did not count|dropped/i)
    })
  })
})

describe('when a scenario file is started without the command', () => {
  for (const [how, args] of [
    ['by the test runner', ['--test', SCENARIO]],
    ['by the test runner without isolation', ['--test', '--test-isolation=none', SCENARIO]],
    ['by node itself', [SCENARIO]]
  ] as const) {
    it(`should fail ${how} and say how to run it`, () => {
      const { status, output } = node(...args)
      assert.equal(status, 1)
      assert.match(output, /"there and back" was defined but never run; run it with: pnpm run perf check/)
    })
  }
})

describe('when what a run says holds a credential', () => {
  const PLANTED = `access_token=fake-${'planted-'.repeat(6)}token`
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'perf-test-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('should not print it', () => {
    const { output } = node(PERF, 'check', `nowhere?${PLANTED}`)
    assert.match(output, /there is no file nowhere/)
    assert.doesNotMatch(output, /planted/)
  })

  it('should not keep it in any file', async () => {
    const phase = { name: 'step', startMs: 0, durationMs: 1, marks: {}, error: PLANTED }
    await keep(dir, { redact: scrubCredentials }, { kind: 'check', phases: [phase], error: PLANTED } as unknown as RunRecord, { 'console.txt': PLANTED })
    const files = await readdir(dir)
    assert.deepEqual(files.sort(), ['console.txt', 'run.json'])
    for (const file of files) assert.doesNotMatch(await readFile(path.join(dir, file), 'utf8'), /planted/)
  })

  describe('and it is quoted in the error of a measured run', () => {
    let record: RunRecord

    beforeEach(() => {
      const error = `the server said {"signature":"fake-planted-${'planted-'.repeat(6)}"}`
      const phase = { name: 'at plaza', startMs: 0, durationMs: 1, marks: {}, error }
      const client = { target: 'app', version: 'bevy-web-1', browser: 'Chrome' }
      const settings = { gpu: 'GPU', view: { width: 1, height: 1, pixelRatio: 1 }, headless: false, holdSeconds: null }
      record = { schema: 1, kind: 'measure', scenario: 'stand', params: {}, startedAt: '2026-12-23T09:00:00.000Z', settings, client, machine: {}, load: { before: 0, after: 0 }, phases: [phase], invalid: [], notes: [], error } as unknown as RunRecord
    })

    it('should not keep it in the page either, where quotes are escaped', async () => {
      await keep(dir, { redact: scrubCredentials }, record, {})
      assert.match(await readFile(path.join(dir, 'report.html'), 'utf8'), /the server said/)
      for (const file of ['run.json', 'summary.txt', 'report.html']) {
        const text = await readFile(path.join(dir, file), 'utf8')
        assert.equal(text.includes('planted'), false, file)
      }
    })
  })
})

describe('when a phase is printed', () => {
  it('should give its duration, its moments and whether it failed', () => {
    const line = phaseLine({ name: 'to the mall', startMs: 0, durationMs: 7_240, marks: { arrived: 5_900 }, error: 'x' })
    assert.match(line, /^ {2}to the mall +7\.2 s {3}arrived 5\.9 s {3}FAILED$/)
  })
})
