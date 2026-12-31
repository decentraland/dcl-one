// The process behind a session: who gets its name, what it outlives, and what it leaves.
import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { PACKAGE_ROOT } from '../../driver/paths.ts'
import { slotsDir } from '../../driver/slot.ts'
import { until } from '../../driver/wait.ts'
import { ask } from '../../profile/session-cli.ts'
import type { HostOptions, HostWord } from '../../profile/session-host.ts'
import type { Reply, Request } from '../../profile/session.ts'
import { askSession, isOpen, readSession, sessionsDir, SilentError } from '../../profile/session-wire.ts'

const HOST = path.join(PACKAGE_ROOT, 'test', 'fake-host.ts')
/** What says where the sessions are kept. */
const HOMES = ['HOME', 'USERPROFILE', 'XDG_CACHE_HOME', 'LOCALAPPDATA']

describe('when the process of a session runs', () => {
  let home: string
  let dir: string
  let out: string
  let profile: string
  let hosts: ChildProcess[]
  let before: [name: string, value: string | undefined][]

  /** Start one and wait for what it tells who opened it. */
  const open = async (more: Partial<HostOptions> = {}, openMs = 0): Promise<{ word: HostWord; process: ChildProcess }> => {
    const options: HostOptions = { name: 'default', out, idleMinutes: 5, headless: true, fresh: false, ...more }
    const { NODE_TEST_CONTEXT: _, ...env } = process.env
    const child = spawn(process.execPath, [HOST, JSON.stringify(options), String(openMs), profile], { env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    hosts.push(child)
    const [word] = (await once(child, 'message')) as [HostWord]
    return { word, process: child }
  }
  const tell = (request: Request, silentMs?: number): Promise<Reply> => askSession(dir, 'default', request, silentMs)
  const ended = async (child: ChildProcess): Promise<number | null> => {
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit')
    return child.exitCode
  }
  const folders = async (): Promise<string[]> => (await readSession(dir, 'default'))!.folders

  beforeEach(async () => {
    // a socket's path has to be short, and macOS has a long temporary folder
    home = await mkdtemp(path.join(process.platform === 'win32' ? tmpdir() : '/tmp', 'perf-'))
    before = HOMES.map((name) => [name, process.env[name]])
    for (const name of HOMES) process.env[name] = home
    dir = sessionsDir(slotsDir())
    out = path.join(home, 'out')
    profile = path.join(home, 'profile')
    await mkdir(profile)
    hosts = []
  })

  afterEach(async () => {
    for (const child of hosts) {
      child.kill('SIGKILL')
      await ended(child)
    }
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(home, { recursive: true, force: true })
  })

  describe('and it is closed', () => {
    let child: ChildProcess
    let kept: string[]
    let reply: Reply

    beforeEach(async () => {
      child = (await open()).process
      await tell({ ask: 'do', code: '1' })
      kept = await folders()
      reply = await tell({ ask: 'close' })
    })

    it('should say what it did and pass', async () => {
      assert.match(reply.text, /^closed after 1 step; results in /)
      assert.equal(await ended(child), 0)
    })

    it('should leave its results, and nothing else', async () => {
      await ended(child)
      assert.deepEqual(await readdir(dir), [])
      assert.equal(kept.length, 1)
      assert.deepEqual(kept.filter(existsSync), [])
      assert.deepEqual((await readdir(out)).sort(), ['console.txt', 'run.json'])
    })
  })

  describe('and nobody asks for anything', () => {
    let child: ChildProcess

    beforeEach(async () => {
      child = (await open({ idleMinutes: 0.01 })).process
      await ended(child)
    })

    it('should end, and tell the next command why', async () => {
      await assert.rejects(tell({ ask: 'look' }), /the session ended: nobody asked for anything in 0\.01 min\. Its results are in /)
    })
  })

  describe('and a step forgets an await', () => {
    beforeEach(async () => {
      await open()
      await tell({ ask: 'do', code: "void Promise.reject(new Error('nobody waited'))" })
      await tell({ ask: 'do', code: "setTimeout(() => { throw new Error('too late') }, 1); await sleep(50)" })
    })

    it('should go on, and tell what failed', async () => {
      assert.equal((await tell({ ask: 'do', code: '1 + 1' })).value, 2)
      const { text } = await tell({ ask: 'logs', last: 10 })
      assert.match(text, /a step left something behind that failed: nobody waited/)
      assert.match(text, /a step left something behind that failed: too late/)
    })
  })

  describe('and a step never gives its process back', () => {
    let child: ChildProcess
    let kept: string[]
    let said: string[]

    beforeEach(async () => {
      child = (await open()).process
      kept = await folders()
      said = []
      mock.method(process.stdout, 'write', (line: string) => (said.push(line), true))
      await tell({ ask: 'do', code: 'while (true) {}' }, 300).catch(() => {})
    })

    afterEach(() => mock.restoreAll())

    it('should tell who asks that it does not answer', async () => {
      await assert.rejects(tell({ ask: 'look' }, 300), (error) => error instanceof SilentError && /a step holds its process.*perf close ends it$/.test(error.message))
      assert.equal(await ask({ command: 'ask', session: 'default', json: true, request: { ask: 'status' } }, 300), 1)
      assert.deepEqual((JSON.parse(said.at(-1)!) as Reply).value, { open: true, answers: false })
    })

    it('should be ended by a close, with what it would have removed', async () => {
      assert.equal(await ask({ command: 'ask', session: 'default', json: false, request: { ask: 'close' } }, 300), 1)
      assert.match(said.at(-1)!, /its process was ended\. What it had kept is in .*out/)
      await ended(child)
      assert.equal(child.signalCode ?? 'SIGKILL', 'SIGKILL')
      assert.equal(await isOpen(dir, 'default'), false)
      assert.deepEqual([kept.length, kept.filter(existsSync), await readdir(dir)], [1, [], []])
    })
  })

  describe('and two are opened at once', () => {
    it('should give the name to one, and tell the other', async () => {
      const words = (await Promise.all([open(), open()])).map(({ word }) => word)
      assert.equal(words.filter((word) => 'open' in word).length, 1)
      assert.match(words.flatMap((word) => ('failed' in word ? [word.failed] : [])).join(), /^a session is open already/)
      assert.equal((await tell({ ask: 'do', code: '1' })).ok, true)
    })
  })

  describe('and the last one was killed', () => {
    beforeEach(async () => {
      const { process: child } = await open()
      child.kill('SIGKILL')
      await ended(child)
    })

    it('should take its place', async () => {
      assert.match(((await open()).word as { open: string }).open, /in the lobby/)
      assert.equal((await tell({ ask: 'do', code: '1' })).ok, true)
    })
  })

  describe('and it is still opening', () => {
    let opening: ReturnType<typeof open>

    beforeEach(async () => {
      opening = open({}, 60_000)
      await until(() => isOpen(dir, 'default'), Boolean, { timeoutMs: 20_000, intervalMs: 20, what: 'the session' })
    })

    it('should say so, and close without waiting for it', async () => {
      assert.match((await tell({ ask: 'status' })).text, /^opening since /)
      assert.deepEqual(await tell({ ask: 'close' }), { ok: true, text: 'closed before it was open', news: [] })
      assert.deepEqual((await opening).word, { failed: 'it was closed before it was open' })
    })
  })

  describe('and it is closed while something is profiled', () => {
    beforeEach(async () => {
      await open()
      await tell({ ask: 'start', name: 'walk', trace: false, gpuObjects: false })
    })

    it('should say that nothing is kept of it', async () => {
      assert.match((await tell({ ask: 'close' })).text, /"walk" was still being profiled, and nothing is kept of it$/)
    })
  })

  describe('and a profile cannot read what this tool looks for', () => {
    let run: { notes: string[] }

    beforeEach(async () => {
      await open()
      await tell({ ask: 'start', name: 'stand', trace: false, gpuObjects: false })
      const { value } = await tell({ ask: 'stop' })
      run = JSON.parse(await readFile(path.join((value as { folder: string }).folder, 'run.json'), 'utf8')) as { notes: string[] }
    })

    it('should say so in its results', () => {
      assert.ok(run.notes.some((note) => note.includes('/performance_state has no engineMemoryMiB')), run.notes.join('\n'))
    })
  })
})
