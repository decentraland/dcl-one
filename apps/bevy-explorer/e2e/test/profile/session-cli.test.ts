// The commands of an open session as they are typed, and what they say before a browser opens.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { PACKAGE_ROOT } from '../../driver/paths.ts'
import { parseCommand } from '../../profile/cli.ts'
import { UsageError } from '../../profile/launch.ts'
import { type AskCommand, type OpenCommand, replyLines } from '../../profile/session-cli.ts'
import { idleTimer } from '../../profile/session-host.ts'

const PERF = path.join(PACKAGE_ROOT, 'profile', 'cli.ts')
const requestOf = (...args: string[]): AskCommand['request'] => (parseCommand(args) as AskCommand).request

describe("when a session's command is read", () => {
  it('should open one that closes after half an hour alone', () => {
    const { command, session, idleMinutes, app } = parseCommand(['open']) as OpenCommand
    assert.deepEqual({ command, session, idleMinutes, app }, { command: 'open', session: 'default', idleMinutes: 30, app: undefined })
  })

  it('should take its name, its build and how long it may be alone', () => {
    const { session, idleMinutes, app } = parseCommand(['open', '--session', 'friend', '--app', 'dist/web', '--idle', '5']) as OpenCommand
    assert.deepEqual({ session, idleMinutes, app }, { session: 'friend', idleMinutes: 5, app: 'dist/web' })
  })

  for (const [args, request] of [
    [['go', 'genesis'], { ask: 'go', place: 'genesis' }],
    [['go', '-71,-18'], { ask: 'go', place: '-71,-18' }],
    [['go', 'http://127.0.0.1:5147'], { ask: 'go', place: 'http://127.0.0.1:5147' }],
    [['do', '/time 12'], { ask: 'do', code: '/time 12' }],
    [['do', 'explorer.position()', '--timeout', '5'], { ask: 'do', code: 'explorer.position()', timeoutSeconds: 5 }],
    [['do', '-'], { ask: 'do', code: '-' }],
    [['look'], { ask: 'look' }],
    [['logs'], { ask: 'logs', pattern: undefined, last: 40 }],
    [['logs', 'panick', '--last', '5'], { ask: 'logs', pattern: 'panick', last: 5 }],
    [['profile', 'start'], { ask: 'start', name: 'profile', trace: false, gpuObjects: false }],
    [['profile', 'start', 'walk', '--trace'], { ask: 'start', name: 'walk', trace: true, gpuObjects: false }],
    [['profile', 'start', 'walk', '--gpu-objects'], { ask: 'start', name: 'walk', trace: false, gpuObjects: true }],
    [['profile', 'stop'], { ask: 'stop' }],
    [['save', 'case.ts'], { ask: 'save', file: path.resolve('case.ts') }],
    [['status'], { ask: 'status' }],
    [['close'], { ask: 'close' }]
  ] as [string[], AskCommand['request']][]) {
    it(`should ask for ${args.join(' ')}`, () => assert.deepEqual(requestOf(...args), request))
  }

  it('should ask the session it names, for a program when it says so', () => {
    const { session, json } = parseCommand(['status', '--session', 'friend', '--json']) as AskCommand
    assert.deepEqual({ session, json }, { session: 'friend', json: true })
  })

  for (const [what, args, says] of [
    ['a session named as a path', ['status', '--session', '../x'], /a session's name takes up to 24/],
    ['a place that is none', ['go', 'plaza'], /"plaza" is no place/],
    ['no place', ['go'], /go takes a place/],
    ['a snippet without its quotes', ['do', 'await', 'explorer.position()'], /do takes a console line, or a snippet in quotes/],
    ['a time that is none', ['do', '/x', '--timeout', '0'], /--timeout takes a number from 1 to 3600, not "0"/],
    ['a session that never closes', ['open', '--idle', '0'], /--idle takes a number from 1 to 1440/],
    ['a profile that neither starts nor stops', ['profile', 'walk'], /profile takes start, with a name if you like, or stop/],
    ['what to record when it stops', ['profile', 'stop', '--trace'], /profile stop takes nothing/],
    ['a trace that counts', ['profile', 'start', '--trace', '--gpu-objects'], /--trace or --gpu-objects, not both/],
    ['no file to save', ['save'], /save takes the file to write/],
    ['more than it takes', ['close', 'now'], /close takes no "now"/],
    ['an option of another command', ['look', '--trace'], /look takes no --trace/]
  ] as const) {
    it(`should refuse ${what}`, () => {
      assert.throws(() => parseCommand([...args]), (error: unknown) => error instanceof UsageError && says.test(error.message))
    })
  }
})

describe('when a reply is written for a person', () => {
  it('should mark what the page said', () => {
    assert.deepEqual(replyLines({ ok: true, text: 'done', news: ['a file is missing'] }), ['done', '! a file is missing'])
  })
})

describe('when a command cannot reach a session', () => {
  let home: string
  let perf: (...args: string[]) => { status: number | null; output: string }

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'home-'))
    const { NODE_TEST_CONTEXT: _, ...env } = process.env
    perf = (...args) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, [PERF, ...args], { encoding: 'utf8', env: { ...env, HOME: home, XDG_CACHE_HOME: home, LOCALAPPDATA: home } })
      return { status, output: stdout + stderr }
    }
  })

  afterEach(() => rm(home, { recursive: true, force: true }))

  it('should say that none is open and how to open one', () => {
    const { status, output } = perf('look')
    assert.equal(status, 1)
    assert.match(output, /no session is open: pnpm run perf open/)
  })

  it('should answer whether one is open', () => {
    const { status, output } = perf('status', '--json')
    assert.equal(status, 0)
    assert.deepEqual((JSON.parse(output) as { value: unknown }).value, { open: false })
  })

  it('should not open one on a folder that is no build', () => {
    const { status, output } = perf('open', '--app', home, '--out', path.join(home, 'out'))
    assert.equal(status, 1)
    assert.match(output, /is not a web build/)
  })
})

describe('when a session is left alone', () => {
  let ended: number
  let busy: boolean
  let timer: ReturnType<typeof idleTimer>

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] })
    ended = 0
    busy = false
    timer = idleTimer(1, () => busy, () => void ended++)
  })

  afterEach(() => {
    timer.stop()
    mock.timers.reset()
  })

  it('should end once its time has passed', () => {
    mock.timers.tick(59_999)
    assert.equal(ended, 0)
    mock.timers.tick(1)
    assert.equal(ended, 1)
  })

  it('should start again with each request', () => {
    mock.timers.tick(59_000)
    timer.touch()
    mock.timers.tick(59_000)
    assert.equal(ended, 0)
  })

  it('should not end while something runs', () => {
    busy = true
    mock.timers.tick(60_000)
    assert.equal(ended, 0)
    busy = false
    mock.timers.tick(60_000)
    assert.equal(ended, 1)
  })
})
