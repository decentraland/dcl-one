// The scenario runner on a fake engine: what each step records, and every way a run can end.
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { ClientGoneError } from '../driver/console.ts'
import { inRealm, RefusedError, runParams, runScenario, type Measure, type Phase, type RunResult, type ScenarioClient } from '../driver/run-scenario.ts'
import { defineScenario, type Scenario } from '../driver/scenario.ts'
import { FakeEngine, HOME, PLAZA } from './fake-engine.ts'

const names = (phases: Phase[]): string[] => phases.map((phase) => phase.name)
const why = (result: RunResult): string => (result.error instanceof Error ? result.error.message : String(result.error))

describe('when a scenario runs', () => {
  let engine: FakeEngine
  let result: RunResult

  beforeEach(() => {
    engine = new FakeEngine()
  })

  describe('and it goes to a place, does something there and goes to a world and back', () => {
    beforeEach(async () => {
      const scenario = defineScenario({
        name: 'tour',
        async run({ enter, travel, phase }) {
          await enter(PLAZA)
          await phase('stand', { holdSeconds: 60 }, async () => {})
          await travel({ name: 'flagtag', realm: 'FlagTag.dcl.eth' })
          await travel(PLAZA)
        }
      })
      result = await runScenario(scenario, engine.client, { hold: 'skip' })
    })

    it('should pass and record a phase for each step, in order', () => {
      assert.equal(result.error, undefined)
      assert.deepEqual(names(result.phases), ['enter plaza', 'stand', 'to flagtag', 'to plaza'])
    })

    it('should date the arrival and the readiness inside each trip', () => {
      assert.deepEqual(Object.keys(result.phases[0]!.marks), ['in world', 'arrived', 'ready'])
      assert.deepEqual(Object.keys(result.phases[2]!.marks), ['arrived', 'ready'])
    })

    it('should change realm for the world and again to come back', () => {
      assert.deepEqual(engine.console.sent('changerealm'), ['/changerealm https://dcl.dev/worlds-content-server/world/FlagTag.dcl.eth', '/changerealm https://dcl.dev'])
    })

    it('should close the client', () => {
      assert.equal(engine.console.closed, true)
    })
  })

  describe('and it holds a phase', () => {
    beforeEach(async () => {
      const scenario = defineScenario({ name: 'hold', run: async ({ phase }) => void (await phase('stand', { holdSeconds: 0.1 })) })
      result = await runScenario(scenario, engine.client)
    })

    it('should count the hold in the phase', () => {
      assert.ok(result.phases[0]!.durationMs >= 95, `${result.phases[0]!.durationMs} ms`)
    })
  })

  describe('and it travels inside a phase', () => {
    beforeEach(async () => {
      const scenario = defineScenario({
        name: 'away and back',
        async run({ enter, phase, travel }) {
          await enter(PLAZA)
          await phase('away and back', {}, async () => {
            await travel({ name: 'flagtag', realm: 'flagtag.dcl.eth' })
            await travel(PLAZA)
          })
        }
      })
      result = await runScenario(scenario, engine.client)
    })

    it('should make the trips part of that phase', () => {
      assert.equal(result.error, undefined)
      assert.deepEqual(names(result.phases), ['enter plaza', 'away and back'])
    })

    it('should date the moments of each trip in it', () => {
      assert.deepEqual(Object.keys(result.phases[1]!.marks), ['to flagtag: arrived', 'to flagtag: ready', 'to plaza: arrived', 'to plaza: ready'])
    })
  })

  describe('and a phase starts inside another', () => {
    beforeEach(async () => {
      const scenario = defineScenario({ name: 'nested', run: async ({ phase }) => void (await phase('outer', {}, () => phase('inner', {}))) })
      result = await runScenario(scenario, engine.client)
    })

    it('should fail, naming both', () => {
      assert.match(why(result), /the phase "inner" starts inside "outer"/)
    })
  })

  describe('and Jump In fails the first time', () => {
    let entered: boolean[]

    beforeEach(async () => {
      let clicks = 0
      const jumpIn = engine.replies.hud_click!
      engine.replies.hud_click = (line) => {
        if (++clicks === 1) throw new Error('the button moved')
        return typeof jumpIn === 'function' ? jumpIn(line) : jumpIn
      }
      entered = []
      const scenario = defineScenario({
        name: 'again',
        async run(context) {
          await context.enter(PLAZA).catch(() => {})
          entered.push(context.entered)
          await context.enter(PLAZA)
          entered.push(context.entered)
        }
      })
      result = await runScenario(scenario, engine.client)
    })

    it('should let it enter again', () => {
      assert.equal(result.error, undefined)
      assert.deepEqual(entered, [false, true])
    })
  })

  describe('and it samples a value and collects what the page says', () => {
    let seen: readonly string[]

    beforeEach(async () => {
      engine.say('before the run: loaded 1', 'log')
      const scenario = defineScenario({
        name: 'watch',
        async run({ lines, phase, sample }) {
          seen = lines(/loaded \d/g)
          let reads = 0
          sample('count', 5, async () => ++reads)
          await phase('wait', { holdSeconds: 0.05 })
          engine.say('loaded 2', 'log')
          engine.say('something else', 'log')
          engine.say('loaded 3', 'log')
        }
      })
      result = await runScenario(scenario, engine.client)
    })

    it('should keep the samples in a file, each with its time', () => {
      const rows = String(result.files['count.jsonl']).trim().split('\n').map((row) => JSON.parse(row) as { atMs: number; value: number })
      assert.ok(rows.length > 1)
      assert.deepEqual(rows.map((row) => row.value), rows.map((_, index) => index + 1))
    })

    it('should give every matching line, the ones said before it asked too', () => {
      assert.deepEqual(seen, ['before the run: loaded 1', 'loaded 2', 'loaded 3'])
    })
  })

  describe('and the place shows another scene', () => {
    beforeEach(async () => {
      const scenario = defineScenario({ name: 'lost', run: async ({ enter }) => void (await enter({ ...PLAZA, title: /the moon/ })) })
      result = await runScenario(scenario, engine.client)
    })

    it('should fail in that phase, naming both scenes', () => {
      assert.match(why(result), /the scene at plaza is "Genesis Plaza", not \/the moon\//)
      assert.equal(result.phases[0]!.error, why(result))
    })
  })

  for (const [missing, take] of [
    ["the scene's room", () => (engine.rooms = ['realm'])],
    ['Pulse', () => (engine.replies.pulse_state = JSON.stringify({ state: 'connecting', authenticated: false }))]
  ] as const) describe(`and it needs connections, and ${missing} never comes`, () => {
    let ended: boolean

    beforeEach(async () => {
      take()
      ended = false
      const scenario = defineScenario({ name: 'offline', client: { connections: 'required' }, timeoutMs: 1_500, run: async ({ enter }) => void (await enter(PLAZA), (ended = true)) })
      result = await runScenario(scenario, engine.client)
    })

    it('should not go on from the arrival', () => {
      assert.equal(ended, false)
      assert.match(why(result), /timed out after 1500 ms waiting for "offline" to finish/)
    })
  })

  describe('and it throws after a change it can undo', () => {
    let undone: string[]

    beforeEach(async () => {
      undone = []
      const scenario = defineScenario({
        name: 'throws',
        async run({ phase, restore }) {
          restore(async () => void undone.push('first'))
          restore(async () => void undone.push('second'))
          await phase('step', {}, async () => {
            throw new Error('the mall is closed')
          })
        }
      })
      result = await runScenario(scenario, engine.client)
    })

    it('should fail with its error', () => {
      assert.equal(why(result), 'the mall is closed')
    })

    it('should undo the changes, the last one first', () => {
      assert.deepEqual(undone, ['second', 'first'])
    })
  })

  describe('and it does nothing', () => {
    beforeEach(async () => {
      result = await runScenario(defineScenario({ name: 'empty', run: async () => {} }), engine.client)
    })

    it('should fail', () => {
      assert.match(why(result), /the scenario ran nothing/)
    })

    it('should pass when a run may do nothing', async () => {
      assert.equal((await runScenario(defineScenario({ name: 'idle', run: async () => {} }), engine.client, { mayDoNothing: true })).error, undefined)
    })
  })

  describe('and what it did not wait for fails as its client closes', () => {
    beforeEach(async () => {
      let tell!: (error: unknown) => void
      const { close } = engine.client
      engine.client.close = async () => {
        await close()
        tell(new Error('the client is closed'))
      }
      result = await runScenario(defineScenario({ name: 'left', run: async ({ phase }) => void (await phase('step', {})) }), engine.client, { strays: (told) => void (tell = told) })
    })

    it('should fail, since its check checked nothing', () => {
      assert.equal(why(result), 'the scenario left something behind that failed: the client is closed')
    })

    it('should leave the phases it ended as they were', () => {
      assert.deepEqual(result.phases.map(({ error }) => error), [undefined])
    })
  })

  describe('and a phase never ends', () => {
    let endless: Scenario

    beforeEach(() => {
      endless = { name: 'endless', timeoutMs: 60_000, run: async ({ phase }) => void (await phase('wait', {}, () => new Promise(() => {}))) }
    })

    it('should fail at its time limit, in that phase', async () => {
      result = await runScenario({ ...endless, timeoutMs: 50 }, engine.client)
      assert.match(why(result), /timed out after 50 ms/)
      assert.match(result.phases[0]!.error!, /timed out/)
    })

    it('should fail at once when the page crashes', async () => {
      const running = runScenario(endless, engine.client)
      engine.gone = true
      engine.say('the target crashed', 'crash')
      result = await running
      assert.ok(result.error instanceof ClientGoneError)
    })

    it('should fail at once when the content server refuses a file', async () => {
      const running = runScenario(endless, engine.client)
      engine.say('Encountered an I/O error while loading asset: [73] failed to retrieve `https://dcl.dev/content/contents/bafyfile`: server responded with status 429 Too Many Requests')
      result = await running
      assert.ok(result.error instanceof RefusedError)
      assert.equal(result.error.url, 'https://dcl.dev/content/contents/bafyfile')
    })

    it("should go on when a scene's own request is refused", async () => {
      const running = runScenario({ ...endless, timeoutMs: 50 }, engine.client)
      engine.say('failed to retrieve `https://scores.example/top`: server responded with status 429 Too Many Requests')
      result = await running
      assert.match(why(result), /timed out after 50 ms/)
    })

    it('should fail at once when the engine panics, in a worker too', async () => {
      const running = runScenario(endless, engine.client)
      engine.say('worker: panicked at src/loader.rs:1:1: no memory')
      result = await running
      assert.match(why(result), /the engine panicked: worker: panicked at src\/loader.rs/)
    })
  })

  describe('and it goes on after its time limit', () => {
    beforeEach(async () => {
      const scenario = defineScenario({
        name: 'stubborn',
        timeoutMs: 20,
        async run({ phase }) {
          await phase('wait', {}, () => new Promise((resolve) => setTimeout(resolve, 60)))
          await phase('more', {})
        }
      })
      result = await runScenario(scenario, engine.client)
    })

    it('should record nothing more', () => {
      assert.deepEqual(names(result.phases), ['wait'])
      assert.match(why(result), /^timed out after 20 ms/)
    })
  })

  describe('and only a frame of another site crashes', () => {
    beforeEach(async () => {
      const scenario = defineScenario({ name: 'video', run: async ({ phase }) => void (await phase('watch', {}, async () => engine.say('the target crashed', 'crash'))) })
      result = await runScenario(scenario, engine.client)
    })

    it('should go on', () => {
      assert.equal(result.error, undefined)
    })
  })

  describe('and it accepts panics', () => {
    beforeEach(async () => {
      const scenario = defineScenario({ name: 'survives', client: { panics: 'record' }, run: async ({ phase }) => void (await phase('break it', {}, async () => engine.say('panicked at src/x.rs:1:1'))) })
      result = await runScenario(scenario, engine.client)
    })

    it('should pass', () => {
      assert.equal(result.error, undefined)
    })
  })

  describe('and the client lacks a command it needs', () => {
    beforeEach(async () => {
      const scenario = defineScenario({ name: 'needs', needs: ['/teleport', '/fly'], run: async ({ phase }) => void (await phase('go', {})) })
      result = await runScenario(scenario, engine.client)
    })

    it('should fail before its first step, naming the command', () => {
      assert.equal(why(result), 'this client has no /fly')
      assert.deepEqual(result.phases, [])
    })
  })
})

describe('when a scenario opens another player', () => {
  const WORLD = { name: 'flagtag', realm: 'flagtag.dcl.eth' }
  let engine: FakeEngine
  let friend: FakeEngine
  let closed: string[]
  let result: RunResult
  /** What opens the friend; it is in its lobby at once. */
  let open: (name: string, signal: AbortSignal) => Promise<ScenarioClient>
  const run = (scenario: Omit<Scenario, 'name'>): Promise<RunResult> => runScenario(defineScenario({ name: 'meet', ...scenario }), engine.client, { hold: 'skip', open: (name, signal) => open(name, signal) })

  beforeEach(() => {
    engine = new FakeEngine()
    friend = new FakeEngine()
    closed = []
    engine.client.close = async () => void closed.push('player')
    friend.client.close = async () => void closed.push('friend')
    open = async () => friend.client
  })

  describe('and both go to a world', () => {
    beforeEach(async () => {
      result = await run({
        async run({ enter, open, phase }) {
          await enter(WORLD)
          const other = await open('friend')
          await phase('meet', {}, () => other.enter(WORLD).then(() => {}))
        }
      })
    })

    it("should take the friend there without a phase of the friend's own", () => {
      assert.equal(result.error, undefined)
      assert.deepEqual([names(result.phases), friend.realmName], [['enter flagtag', 'meet'], 'flagtag.dcl.eth'])
    })

    it('should close both', () => {
      assert.deepEqual(closed.sort(), ['friend', 'player'])
    })
  })

  describe('and the friend says something that is waited for', () => {
    let said: readonly string[]

    beforeEach(async () => {
      await run({
        async run({ enter, open }) {
          await enter(WORLD)
          said = (await open('friend')).lines(/hello/)
          engine.say('hello from the player')
          friend.say('hello from the friend')
        }
      })
    })

    it("should give the friend's lines alone", () => {
      assert.deepEqual(said, ['hello from the friend'])
    })
  })

  for (const [what, happen, why] of [
    ['crashes', () => ((friend.gone = true), friend.say('Inspector.targetCrashed', 'crash')), /^friend: .*the page crashed/],
    ['panics', () => friend.say("thread 'main' panicked at src/a.rs:1"), /^friend: the engine panicked/],
    ['is refused a file', () => friend.say('failed to retrieve `https://dcl.example/contents/a`: server responded with status 429'), /too many requests/]
  ] as const) {
    describe(`and the friend's client ${what} while the player only waits`, () => {
      beforeEach(async () => {
        result = await run({
          async run({ enter, open, phase }) {
            await enter(WORLD)
            await open('friend')
            setTimeout(happen, 5)
            await phase('wait', {}, () => new Promise(() => {}))
          }
        })
      })

      it('should fail at once, say whose it was and close both', () => {
        assert.match((result.error as Error).message, why)
        assert.deepEqual(closed.sort(), ['friend', 'player'])
      })
    })
  }

  describe('and the friend does not arrive', () => {
    beforeEach(async () => {
      Object.assign(engine.console, { evidence: async () => ({ console: ['the player'] }) })
      Object.assign(friend.console, { evidence: async () => ({ console: ['the friend'] }) })
      result = await run({
        async run({ enter, open }) {
          await enter(WORLD)
          await (await open('friend')).enter({ ...WORLD, title: /another scene/ })
        }
      })
    })

    it('should name the friend and the trip', () => {
      assert.match((result.error as Error).message, /^friend, enter flagtag: /)
    })

    it('should keep what both pages said', () => {
      assert.deepEqual(result.files, { 'console.txt': 'the player\n', 'friend-console.txt': 'the friend\n' })
    })
  })

  describe('and the run ends while the friend still opens', () => {
    let gaveUp: boolean

    beforeEach(async () => {
      gaveUp = false
      open = (_, signal) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => {
            gaveUp = true
            reject(new Error('given up'))
          })
        )
      result = await run({
        timeoutMs: 500,
        async run({ enter, open }) {
          await enter(WORLD)
          await open('friend')
        }
      })
    })

    it('should give the opening up', () => {
      assert.match((result.error as Error).message, /"meet" to finish/)
      assert.deepEqual([gaveUp, closed], [true, ['player']])
    })
  })

  describe('and it undoes a change of the friend', () => {
    let openThen: boolean

    beforeEach(async () => {
      await run({
        async run({ enter, open, restore }) {
          await enter(WORLD)
          await open('friend')
          restore(async () => void (openThen = !closed.includes('friend')))
        }
      })
    })

    it('should undo it before the friend leaves', () => {
      assert.equal(openThen, true)
    })
  })

  describe('and one could not be opened', () => {
    beforeEach(async () => {
      let tries = 0
      open = async () => {
        if (++tries === 1) throw new Error('the browser did not start')
        return friend.client
      }
      result = await run({
        async run({ enter, open }) {
          await enter(WORLD)
          await open('friend').catch(() => {})
          await (await open('friend')).enter(WORLD)
        }
      })
    })

    it('should let its name be used again', () => {
      assert.deepEqual([result.error, friend.realmName], [undefined, 'flagtag.dcl.eth'])
    })
  })

  describe('and there is one of that name', () => {
    beforeEach(async () => {
      result = await run({
        async run({ enter, open }) {
          await enter(WORLD)
          await open('friend')
          await open('friend')
        }
      })
    })

    it('should fail', () => {
      assert.match((result.error as Error).message, /there is a player "friend" already/)
    })
  })
})

describe('when the command line gives parameters', () => {
  let scenario: Scenario

  beforeEach(() => {
    scenario = { name: 'walk', params: { world: 'flagtag.dcl.eth', laps: '2' }, run: async () => {} }
  })

  it('should change the ones given and keep the other defaults', () => {
    assert.deepEqual(runParams(scenario, { laps: '5' }), { world: 'flagtag.dcl.eth', laps: '5' })
  })

  it('should refuse one the scenario does not have, naming those it has', () => {
    assert.throws(() => runParams(scenario, { lap: '5' }), /"walk" has no parameter lap; it takes world, laps/)
  })
})

describe('when a place is compared with where the player is', () => {
  const at = (realmName: string | null, realm = HOME.url) => ({ realm, realmName })

  it('should tell a world from the realm whose URL the client keeps while in it', () => {
    assert.equal(inRealm(at('flagtag.dcl.eth'), {}, { home: HOME }), false)
    assert.equal(inRealm(at('flagtag.dcl.eth'), { realm: 'flagtag.dcl.eth' }, { home: HOME }), true)
  })

  it('should match a world whatever its case and with or without its suffix', () => {
    assert.equal(inRealm(at('FlagTag'), { realm: 'flagtag.dcl.eth' }, { home: HOME }), true)
  })

  it("should match the target's realm despite a trailing slash", () => {
    assert.equal(inRealm(at(HOME.name, `${HOME.url}/`), {}, { home: HOME }), true)
  })
})

describe('when a run is measured', () => {
  let engine: FakeEngine
  let calls: string[]
  let measure: Measure
  let closed: boolean

  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  const stand = (action?: () => Promise<void>): Scenario =>
    defineScenario({
      name: 'stand',
      async run({ enter, phase }) {
        await enter(PLAZA)
        await phase('stand', { holdSeconds: 0.02 }, async () => {
          calls.push('action')
          await action?.()
        })
      }
    })

  beforeEach(() => {
    engine = new FakeEngine()
    calls = []
    closed = false
    const close = engine.client.close
    engine.client.close = async () => {
      closed = true
      await close()
    }
    measure = {
      begin: async () => {
        await wait(200)
        calls.push('begin')
      },
      hold: () => void calls.push('hold'),
      end: async () => {
        await wait(200)
        calls.push('end')
        return { memory: { value: 5, peak: 9 } }
      },
      taken: () => ({ memory: { value: 7, peak: 8 } }),
      stop: async () => void calls.push('stop')
    }
  })

  it('should measure each phase around its action and its hold', async () => {
    const { phases } = await runScenario(stand(), engine.client, { measure })
    assert.deepEqual(calls, ['begin', 'hold', 'end', 'begin', 'action', 'hold', 'end', 'stop'])
    assert.deepEqual(phases.map(({ readings }) => readings), [{ memory: { value: 5, peak: 9 } }, { memory: { value: 5, peak: 9 } }])
  })

  it('should keep the measuring out of a phase\'s time', async () => {
    const { phases } = await runScenario(stand(), engine.client, { measure })
    assert.ok(phases[1]!.durationMs < 180, `${phases[1]!.durationMs} ms`)
    assert.equal(phases[1]!.heldMs, 20)
  })

  it('should keep what it read of a phase that failed, and all of the ones before', async () => {
    const scenario = stand(async () => {
      throw new Error('the page crashed')
    })
    const { phases } = await runScenario(scenario, engine.client, { measure })
    assert.deepEqual(phases.map(({ readings }) => readings), [{ memory: { value: 5, peak: 9 } }, { memory: { value: 7, peak: 8 } }])
  })

  it('should keep the scene each arrival found', async () => {
    const { phases } = await runScenario(stand(), engine.client, { measure })
    assert.deepEqual(phases.map(({ scene }) => scene), ['bafyscene', undefined])
  })

  it('should still tell why a run failed, and close the client, when the reading fails with it', async () => {
    measure.stop = async () => {
      throw new Error('the reading failed')
    }
    const scenario = stand(async () => {
      throw new Error('the door is shut')
    })
    assert.equal(why(await runScenario(scenario, engine.client, { measure })), 'the door is shut')
    assert.ok(closed)
  })

  it('should end although a reading never does', async () => {
    measure.stop = () => new Promise(() => {})
    const { error } = await runScenario(stand(), engine.client, { measure })
    assert.equal(error, undefined)
    assert.ok(closed)
  })
})
