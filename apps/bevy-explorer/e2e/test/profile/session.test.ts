// An open session on a fake engine: what each request does and says, and what a failure leaves.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { type Phase, runScenario, type RunResult } from '../../driver/run-scenario.ts'
import type { TraceMeasure } from '../../profile/explain-run.ts'
import { PhaseMeasure } from '../../profile/measure.ts'
import { type Reply, type Request, Session, type SessionTools } from '../../profile/session.ts'
import { FakeEngine } from '../fake-engine.ts'

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0])
const SECRET = `eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(40)}.${'b'.repeat(43)}`

/** Records that it was used, in place of Chrome's trace. */
class FakeTrace extends PhaseMeasure {
  finished = false

  constructor() {
    super([])
  }

  async finish(): Promise<void> {
    this.finished = true
  }
}

describe('when a session is open', () => {
  let engine: FakeEngine
  let out: string
  let session: Session
  let run: Promise<RunResult>
  let kept: { folder: string; phase: Phase; traced: boolean }[]
  let traces: FakeTrace[]
  let counted: boolean[]
  let ask: (request: Exclude<Request, { ask: 'close' }>) => Promise<Reply>

  const open = (changes: Partial<SessionTools> = {}): void => {
    session = new Session({
      client: {
        explorer: engine.client.explorer,
        messages: engine.messages,
        facts: { target: 'deployed', version: 'bevy-web-abc', optimized: null, versionChecked: false, browser: 'Chrome/159', convertedAssets: null, featureFlags: 'service', guest: 'reused' },
        screenshot: async () => JPEG,
        redact: (text) => text.replaceAll(SECRET, '<redacted>')
      },
      out,
      readings(gpuObjects) {
        counted.push(gpuObjects)
        return new PhaseMeasure([{ sample: async () => ({ engineMiB: 100 }) }])
      },
      trace() {
        const trace = new FakeTrace()
        traces.push(trace)
        return trace as unknown as TraceMeasure
      },
      results: async (folder, phase, _, trace) => (kept.push({ folder, phase, traced: trace !== undefined }), { text: `read ${phase.name}`, value: { name: phase.name } }),
      ...changes
    })
    run = runScenario(session.scenario, engine.client, { mayDoNothing: true, measure: session.measure, onPhase: session.onPhase })
    run.catch(() => {})
    ask = (request) => session.answer(request)
  }

  beforeEach(async () => {
    out = await mkdtemp(path.join(tmpdir(), 'session-'))
    engine = new FakeEngine()
    kept = []
    traces = []
    counted = []
    open()
  })

  afterEach(async () => {
    session.close()
    await run
    await rm(out, { recursive: true, force: true })
  })

  describe('and nobody asks for anything before it is closed', () => {
    it('should pass and close the client', async () => {
      session.close()
      assert.equal((await run).error, undefined)
      assert.equal(engine.console.closed, true)
    })
  })

  describe('and it is told to go somewhere', () => {
    let first: Reply
    let second: Reply

    beforeEach(async () => {
      first = await ask({ ask: 'go', place: '0,-1' })
      second = await ask({ ask: 'go', place: 'flagtag.dcl.eth' })
    })

    it('should leave the lobby the first time and travel from then on', () => {
      assert.equal(engine.console.sent('hud_click').length, 1)
      assert.deepEqual(engine.console.sent('changerealm'), ['/changerealm https://dcl.dev/worlds-content-server/world/flagtag.dcl.eth'])
      assert.deepEqual(session.steps, [{ kind: 'go', place: '0,-1', first: true }, { kind: 'go', place: 'flagtag.dcl.eth', first: false }])
    })

    it('should say where the player is and what the trip read', () => {
      assert.match(first.text, /^at "Genesis Plaza" in dcl-one-poc, parcel 0,-1, position 8 0 -8, after 0\.\d s\nenter 0,-1 .*ready 0\.0 s\nengine 100 MiB/)
      assert.match(second.text, /in flagtag\.dcl\.eth, parcel 0,0/)
    })

    it('should say so when the scene there has no title', async () => {
      engine.replies.live_scenes = '[bafyscene]'
      assert.match((await ask({ ask: 'go', place: '0,-1' })).text, /^at a scene without a title in /)
    })

    it('should say how to check what is saved, on the build it was done on', async () => {
      const file = path.join(out, 'a.ts')
      assert.match((await ask({ ask: 'save', file })).text, /see that it passes with\n {2}pnpm run perf check \S+a\.ts"?$/)
      session.close()
      await run
      engine = new FakeEngine()
      open({ app: '/builds/my web' })
      await ask({ ask: 'do', code: '1' })
      assert.match((await ask({ ask: 'save', file: path.join(out, 'b.ts') })).text, /b\.ts"? --app "\/builds\/my web"$/)
    })
  })

  describe('and the first trip fails', () => {
    let reply: Reply

    beforeEach(async () => {
      const click = engine.replies.hud_click!
      engine.replies.hud_click = () => {
        throw new Error('the button moved')
      }
      reply = await ask({ ask: 'go', place: '0,-1' })
      engine.replies.hud_click = click
    })

    it('should say why, and save nothing of it', () => {
      assert.equal(reply.ok, false)
      assert.match(reply.text, /the button moved/)
      assert.deepEqual(session.steps, [])
    })

    it('should still be able to go there, and save that trip as the one that leaves the lobby', async () => {
      assert.equal((await ask({ ask: 'go', place: '0,-1' })).ok, true)
      assert.deepEqual(session.steps, [{ kind: 'go', place: '0,-1', first: true }])
    })
  })

  describe('and the first trip leaves the lobby but does not get there', () => {
    beforeEach(async () => {
      const { teleport } = engine.replies
      engine.replies.teleport = () => {
        throw new Error('the server is busy')
      }
      await ask({ ask: 'go', place: '-71,-18' })
      engine.replies.teleport = teleport!
    })

    it('should go on from there, and save a scenario that begins in the lobby', async () => {
      assert.equal(engine.inWorld, true)
      assert.equal((await ask({ ask: 'go', place: '-71,-18' })).ok, true)
      assert.deepEqual(session.steps, [{ kind: 'go', place: '-71,-18', first: true }])
    })
  })

  describe('and it is told to do something', () => {
    it("should give a console line's reply, and its value to a program", async () => {
      const reply = await ask({ ask: 'do', code: '/pulse_state' })
      assert.equal(reply.text, '{"state":"connected","authenticated":true}')
      assert.deepEqual(reply.value, { state: 'connected', authenticated: true })
    })

    it('should give what an expression gives', async () => {
      assert.deepEqual((await ask({ ask: 'do', code: 'explorer.worldState().then(({ inWorld }) => inWorld);' })).value, false)
    })

    it('should give what a snippet prints, before what it gives', async () => {
      assert.equal((await ask({ ask: 'do', code: "console.log('one', { two: 2 }); return 3" })).text, 'one { two: 2 }\n3')
      assert.equal((await ask({ ask: 'do', code: "console.log('so far'); throw new Error('mine')" })).text, 'so far\nmine')
    })

    for (const [what, code] of [['a comment', '// two\n1 + 1'], ['a pattern', "/ab/.test('ab') ? 2 : 0"]] as const) {
      it(`should take one that starts with ${what} for a snippet`, async () => {
        assert.equal((await ask({ ask: 'do', code })).value, 2)
      })
    }

    it('should give what a snippet of several lines returns', async () => {
      assert.equal((await ask({ ask: 'do', code: 'const two = 1 + 1\nreturn `it is ${two}`' })).text, 'it is 2')
    })

    it('should say that one which gives nothing is done', async () => {
      assert.equal((await ask({ ask: 'do', code: 'const unused = 1' })).text, 'done')
    })

    it('should keep vars from step to step', async () => {
      await ask({ ask: 'do', code: 'vars.count = 3' })
      assert.equal((await ask({ ask: 'do', code: 'vars.count + 1' })).value, 4)
    })

    it('should write a picture to a file and give its path', async () => {
      const { text } = await ask({ ask: 'do', code: 'new Uint8Array([0xff, 0xd8, 0xff])' })
      assert.equal(path.extname(text), '.jpg')
      assert.deepEqual([...(await readFile(text))], [0xff, 0xd8, 0xff])
    })

    it('should give bytes inside a value by their size', async () => {
      assert.deepEqual((await ask({ ask: 'do', code: '({ image: new Uint8Array(2048), n: 1n })' })).value, { image: '(2 KB)', n: '1' })
    })

    it('should write an artifact at once, without credentials', async () => {
      await ask({ ask: 'do', code: `artifact('note.txt', 'token ${SECRET}')` })
      assert.equal(await readFile(path.join(out, 'note.txt'), 'utf8'), 'token <redacted>')
    })

    it('should give no credential back', async () => {
      const reply = await ask({ ask: 'do', code: `({ token: '${SECRET}' })` })
      assert.equal(JSON.stringify(reply).includes(SECRET), false)
    })

    it('should cut the lines of a long list before it leaves any out', async () => {
      const { text, value } = await ask({ ask: 'do', code: "Array.from({ length: 200 }, (_, at) => `/command_${at} ${'x'.repeat(200)}`).join('\\n')" })
      assert.match(text, /\n\/command_199 x+…\n\(long lines are cut: --json has them whole\)$/)
      assert.equal((value as string).split('\n')[199]!.length, 213)
    })

    it('should cut a long text and say so', async () => {
      const { text, value } = await ask({ ask: 'do', code: "'x'.repeat(30_000)" })
      assert.match(text, /cut here: 30,000 characters in all/)
      assert.equal((value as string).length, 30_000)
    })
  })

  describe('and a step fails', () => {
    let reply: Reply

    beforeEach(async () => {
      reply = await ask({ ask: 'do', code: "throw new Error('mine')" })
    })

    it('should give its error', () => {
      assert.deepEqual({ ok: reply.ok, text: reply.text }, { ok: false, text: 'mine' })
    })

    it('should name the methods there are when it called one that is not', async () => {
      assert.match((await ask({ ask: 'do', code: "explorer.hud.waitFor({ role: 'button' })" })).text, /^explorer\.hud\.waitFor is not a function\. It has .*\bwait, .*\bwaitHidden\b/)
    })

    it('should add nothing where nothing has methods', async () => {
      assert.match((await ask({ ask: 'do', code: 'vars.friend.wave()' })).text, /^Cannot read properties of undefined \(reading 'wave'\)$/)
    })

    it('should go on with the next step', async () => {
      assert.equal((await ask({ ask: 'do', code: '1 + 1' })).value, 2)
    })

    it('should not save it', async () => {
      await ask({ ask: 'do', code: '1 + 1' })
      assert.deepEqual(session.steps, [{ kind: 'code', code: '1 + 1', expression: true }])
    })
  })

  describe('and a step never ends', () => {
    let hung: Promise<Reply>

    beforeEach(async () => {
      hung = ask({ ask: 'do', code: 'new Promise(() => {})', timeoutSeconds: 0.2 })
    })

    it('should still say what it is doing', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      assert.match((await ask({ ask: 'status' })).text, /running: do new Promise\(\(\) => \{\}\), for 0 s/)
      assert.equal(session.busy, true)
    })

    it('should answer it when the session is closed', async () => {
      session.close()
      assert.match((await hung).text, /the session ended: it was closed/)
    })

    it('should not save one that ends after its limit', async () => {
      await hung
      assert.equal((await ask({ ask: 'do', code: 'await sleep(60); return 1', timeoutSeconds: 0.02 })).ok, false)
      await new Promise((resolve) => setTimeout(resolve, 80))
      assert.deepEqual(session.steps, [])
    })

    it('should give it up at its limit and go on', async () => {
      assert.match((await hung).text, /timed out after 200 ms waiting for "do new Promise.*it may still go on/)
      assert.equal((await ask({ ask: 'do', code: '1' })).value, 1)
    })
  })

  describe('and two steps are asked for at once', () => {
    it('should do one after the other', async () => {
      const slow = ask({ ask: 'do', code: "await sleep(20); vars.order = 'slow'" })
      const quick = ask({ ask: 'do', code: "vars.order += ', quick'" })
      await Promise.all([slow, quick])
      assert.equal((await ask({ ask: 'do', code: 'vars.order' })).value, 'slow, quick')
    })
  })

  describe('and it is asked what a player sees', () => {
    beforeEach(() => {
      engine.replies.avatar_state = JSON.stringify([{ kind: 'you' }, { kind: 'otherPlayer' }])
      engine.replies.hud_list = JSON.stringify([{ role: 'button', name: 'Map' }, { role: 'tooltip', name: 'Map' }, { role: 'button', name: 'Share' }, { role: 'button', name: 'Share' }])
    })

    it('should give a picture, the place, the players and the controls', async () => {
      engine.replies.performance_state = JSON.stringify({ fps: 60, engineMemoryMiB: 500, entityCount: 1234 })
      const { text } = await ask({ ask: 'look' })
      const [picture, ...others] = text.split('\n')
      assert.deepEqual(await readFile(picture!.replace('picture: ', '')), JPEG)
      assert.deepEqual(others, ['place: the lobby', 'players: 1 other', 'engine: 60 frames a second, 500 MiB, 1,234 entities', 'controls: button "Map", button "Share" (2 times)'])
    })

    it('should give the rest when a part cannot be read', async () => {
      const { ok, text } = await ask({ ask: 'look' })
      assert.equal(ok, true)
      assert.match(text, /engine: not read: .*\ncontrols: button "Map"/)
    })
  })

  describe('and the page says something', () => {
    beforeEach(() => {
      engine.say('all is well', 'log')
      engine.say('a file is missing')
      engine.say('a file is missing')
      engine.say('worker panicked at a.rs:1', 'log')
    })

    it('should tell the errors with the next reply, a panic first', async () => {
      assert.deepEqual((await ask({ ask: 'status' })).news, ['worker panicked at a.rs:1', 'a file is missing (2 times)'])
    })

    it('should tell each error once, and every panic', async () => {
      await ask({ ask: 'status' })
      engine.say('a file is missing')
      engine.say('worker panicked at a.rs:1', 'log')
      assert.deepEqual((await ask({ ask: 'status' })).news, ['worker panicked at a.rs:1'])
    })

    it('should tell a panic with its reason, and not again for the report the page makes of it', async () => {
      await ask({ ask: 'status' })
      engine.say('panicked at b.rs:2:\nno entry found for key\n\nStack:\n\nError')
      engine.say('[engine error] panic panicked at b.rs:2:\nno entry found for key')
      assert.deepEqual((await ask({ ask: 'status' })).news, ['panicked at b.rs:2: no entry found for key'])
    })

    it('should tell a panic that only the page reported', async () => {
      await ask({ ask: 'status' })
      engine.say('[engine error] panic panicked at c.rs:3:\nmine')
      assert.deepEqual((await ask({ ask: 'status' })).news, ['[engine error] panic panicked at c.rs:3: mine'])
    })

    it('should give the last lines that match', async () => {
      const { text, value } = await ask({ ask: 'logs', pattern: 'FILE', last: 1 })
      assert.match(text, /^\(the last 1 of 2 lines\)\n.* iframe error: a file is missing$/)
      assert.equal((value as string[]).length, 1)
    })

    it("should give a panic with its stack, in the engine's own names", async () => {
      session.close()
      await run
      engine = new FakeEngine()
      open({ readable: (text) => text.replace('wasm-function[7]', 'loader::load') })
      engine.say('panicked at a.rs:1\nStack:\n at wasm-function[7]')
      assert.match((await ask({ ask: 'logs', pattern: 'loader::', last: 5 })).text, /panicked at a\.rs:1\n {4}Stack:\n {5}at loader::load$/)
    })

    it('should give a stack once, and say when a line is cut', async () => {
      engine.say('panicked at b.rs:2:\nmine\n at load')
      engine.say('panicked at b.rs:2:\nmine\n at load')
      engine.say('x'.repeat(400), 'log')
      const { text, value } = await ask({ ask: 'logs', pattern: 'b\\.rs|xxx', last: 5 })
      assert.match(text, /b\.rs:2:\n {4}mine\n {5}at load\n.*b\.rs:2:\n.*x…\n\(long lines are cut: --json has them whole\)$/)
      assert.equal((value as string[])[2]!.length > 400, true)
    })

    it('should leave out the oldest lines when not all of them fit', async () => {
      for (let line = 1; line <= 100; line++) engine.say(`${line} ${'y'.repeat(250)}`, 'log')
      const { text, value } = await ask({ ask: 'logs', pattern: 'yyy', last: 1_000 })
      const [, shown] = /^\(the last (\d+) of 100 lines\)\n/.exec(text)!
      assert.match(text, /: 100 y+$/)
      assert.equal(text.split('\n').length, Number(shown) + 1)
      assert.doesNotMatch(text, /cut here/)
      assert.equal((value as string[]).length, 100)
    })

    it('should refuse a pattern it cannot read', async () => {
      assert.match((await ask({ ask: 'logs', pattern: '(', last: 1 })).text, /the pattern can't be read/)
    })
  })

  describe('and a stretch is profiled', () => {
    beforeEach(async () => {
      await ask({ ask: 'go', place: '0,-1' })
      await ask({ ask: 'start', name: 'away', trace: false, gpuObjects: true })
      await ask({ ask: 'go', place: 'flagtag.dcl.eth' })
      await ask({ ask: 'do', code: '1' })
    })

    it('should give what was read of all that was done in it', async () => {
      const { text, value } = await ask({ ask: 'stop' })
      assert.match(text, /^read away\n {2}results in .*1-away$/)
      assert.deepEqual(value, { name: 'away' })
      assert.equal(kept.length, 1)
      assert.deepEqual(Object.keys(kept[0]!.phase.marks), ['to flagtag.dcl.eth: arrived', 'to flagtag.dcl.eth: ready'])
      assert.equal(kept[0]!.phase.readings?.engineMiB?.value, 100)
      assert.deepEqual(counted, [false, true])
    })

    it('should save its steps inside it', async () => {
      await ask({ ask: 'stop' })
      assert.deepEqual(session.steps[1], { kind: 'profile', name: 'away', holdSeconds: 0, steps: [{ kind: 'go', place: 'flagtag.dcl.eth', first: false }, { kind: 'code', code: '1', expression: true }] })
    })

    it('should refuse to profile another one, or to save, until it is stopped', async () => {
      assert.match((await ask({ ask: 'start', name: 'more', trace: false, gpuObjects: false })).text, /"away" is being profiled: end it first/)
      assert.match((await ask({ ask: 'save', file: path.join(out, 'a.ts') })).text, /"away" is being profiled/)
    })

    it('should go on after a step in it fails', async () => {
      await ask({ ask: 'do', code: "throw new Error('mine')" })
      assert.equal((await ask({ ask: 'stop' })).ok, true)
    })

    it('should measure the next one anew', async () => {
      await ask({ ask: 'stop' })
      await ask({ ask: 'start', name: 'second', trace: false, gpuObjects: false })
      assert.match((await ask({ ask: 'stop' })).text, /results in .*2-second$/)
    })
  })

  describe('and slow frames are recorded', () => {
    it('should write a trace for each stretch and read it', async () => {
      for (const name of ['one', 'two']) {
        await ask({ ask: 'start', name, trace: true, gpuObjects: false })
        await ask({ ask: 'stop' })
      }
      assert.deepEqual(traces.map(({ finished }) => finished), [true, true])
      assert.deepEqual(kept.map(({ phase, traced }) => [phase.name, traced]), [['one', true], ['two', true]])
    })
  })

  describe('and a profile cannot start', () => {
    let failing: FakeTrace
    let reply: Reply

    beforeEach(async () => {
      failing = new FakeTrace()
      failing.begin = () => Promise.reject(new Error('Chrome is recording already'))
      session.close()
      await run
      engine = new FakeEngine()
      let first = true
      open({ trace: () => ((first ? ((first = false), failing) : new FakeTrace()) as unknown as TraceMeasure) })
      reply = await ask({ ask: 'start', name: 'one', trace: true, gpuObjects: false })
    })

    it('should say why, and end what it had begun', () => {
      assert.deepEqual([reply.ok, reply.text, failing.finished], [false, 'Chrome is recording already', true])
    })

    it('should be able to start the next one', async () => {
      assert.equal((await ask({ ask: 'start', name: 'two', trace: true, gpuObjects: false })).ok, true)
      assert.equal((await ask({ ask: 'stop' })).ok, true)
    })
  })

  describe('and what strangers wrote is shown', () => {
    beforeEach(async () => {
      await ask({ ask: 'go', place: '0,-1' })
      engine.replies.live_scenes = 'Genesis\u001b[2J Plaza\u202e [bafyscene]'
    })

    it('should print nothing of it that moves the cursor or turns the text around', async () => {
      const { text } = await ask({ ask: 'look' })
      assert.match(text, /"Genesis\[2J Plaza" in /)
    })
  })

  describe('and nothing is being profiled', () => {
    it('should refuse to stop', async () => {
      assert.match((await ask({ ask: 'stop' })).text, /nothing is being profiled/)
    })
  })

  describe('and the client is lost', () => {
    let waiting: Promise<Reply>

    beforeEach(async () => {
      waiting = ask({ ask: 'do', code: 'new Promise(() => {})' })
      await new Promise((resolve) => setTimeout(resolve, 5))
      engine.gone = true
      engine.say('the page crashed', 'crash')
      session.ended((await run).error instanceof Error ? ((await run).error as Error).message : '')
    })

    it('should tell who still waits', async () => {
      assert.match((await waiting).text, /the session ended: .*the page crashed/)
    })

    it('should tell who asks afterwards', async () => {
      assert.match((await ask({ ask: 'do', code: '1' })).text, /the session ended: .*the page crashed/)
    })
  })
})

describe("when a session's build names no functions", () => {
  let session: Session
  let engine: FakeEngine

  beforeEach(() => {
    engine = new FakeEngine()
    session = new Session({
      client: { ...engine.client, facts: { target: 'deployed', version: 'v', optimized: null, versionChecked: false, browser: 'b', convertedAssets: null, featureFlags: 'service', guest: 'new' }, screenshot: async () => JPEG, redact: (text) => text },
      out: tmpdir(),
      untraceable: "they can't be explained: no names",
      readings: () => new PhaseMeasure([]),
      trace: () => assert.fail('it recorded one'),
      results: () => assert.fail('it has none')
    })
    void runScenario(session.scenario, engine.client, { mayDoNothing: true, measure: session.measure, onPhase: session.onPhase })
  })

  afterEach(() => session.close())

  it('should refuse a trace before it records anything', async () => {
    const reply = await session.answer({ ask: 'start', name: 'x', trace: true, gpuObjects: false })
    assert.deepEqual({ ok: reply.ok, text: reply.text }, { ok: false, text: "they can't be explained: no names" })
  })
})
