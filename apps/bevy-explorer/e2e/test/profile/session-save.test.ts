// A session's steps as a scenario file: that it says the same, and that it can be loaded and run.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { PACKAGE_ROOT } from '../../driver/paths.ts'
import { type Phase, runScenario } from '../../driver/run-scenario.ts'
import { loadScenario } from '../../profile/cli.ts'
import { saveScenario, scenarioOf, type Step } from '../../profile/session-save.ts'
import { FakeEngine } from '../fake-engine.ts'

/** One that the client was given, so that it knows it. */
const SECRET = `eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(40)}.${'b'.repeat(43)}`

const redact = (text: string): string => text.replaceAll(SECRET, '<redacted>')

describe("when a session's steps are written", () => {
  let steps: Step[]
  let text: string

  beforeEach(() => {
    steps = [
      { kind: 'go', place: 'genesis', first: true },
      { kind: 'line', line: `/chat nearby "it's"` },
      { kind: 'code', code: 'explorer.position()', expression: true },
      { kind: 'code', code: "await explorer.emote('wave')", expression: true },
      { kind: 'code', code: 'explorer.position() // where', expression: true },
      { kind: 'code', code: 'const at = await explorer.position()\nvars.at = at', expression: false },
      { kind: 'profile', name: 'away', holdSeconds: 12, steps: [{ kind: 'go', place: 'x.dcl.eth', first: false }] },
      { kind: 'profile', name: 'stand', holdSeconds: 0, steps: [] }
    ]
    text = scenarioOf(steps, path.join(PACKAGE_ROOT, 'profile', 'scenarios', 'my-case.ts'), redact)
  })

  it('should say what was done, in the order it was done', () => {
    assert.equal(
      text,
      `import { place } from '../../driver/places.ts'
import { defineScenario } from '../../driver/scenario.ts'

export default defineScenario({
  name: 'my case',
  async run({ explorer, enter, travel, phase }) {
    const vars: Record<string, any> = {}
    await enter(place('genesis'))
    await explorer.run('/chat nearby "it\\'s"')
    await (explorer.position())
    await explorer.emote('wave')
    await (explorer.position() // where
    )
    {
      const at = await explorer.position()
      vars.at = at
    }
    await phase('away', { holdSeconds: 12 }, async () => {
      await travel(place('x.dcl.eth'))
    })
    await phase('stand', {})
  }
})
`
    )
  })

  it('should ask for the names a step uses, also those it spreads', () => {
    const text = scenarioOf([{ kind: 'code', code: "[...lines(/x/)].length + Object.keys(params).length", expression: true }, { kind: 'code', code: "cdp('Page.reload')", expression: true }], '/x/a.ts', redact)
    assert.match(text, /async run\(\{ params, lines, cdp \}\)/)
  })

  it('should let a return end only its own step', () => {
    assert.match(scenarioOf([{ kind: 'code', code: 'if (vars.done) return\nvars.done = true', expression: false }], '/x/a.ts', redact), /\n    await \(async \(\) => \{\n      if \(vars\.done\) return\n      vars\.done = true\n    \}\)\(\)\n/)
  })

  it('should leave the lines of text in backquotes as they are', () => {
    assert.match(scenarioOf([{ kind: 'code', code: 'vars.a = `one\ntwo`; vars.b = 1', expression: false }], '/x/a.ts', redact), /\nvars\.a = `one\ntwo`; vars\.b = 1\n/)
  })

  it('should bring what a step waits with', () => {
    assert.match(scenarioOf([{ kind: 'code', code: 'sleep(5)', expression: true }], path.join(PACKAGE_ROOT, 'a.ts'), redact), /import \{ sleep \} from '\.\/driver\/wait\.ts'/)
  })

  for (const [what, step] of [
    ['a console line', { kind: 'line', line: `/login_identity ${SECRET}` }],
    ['a snippet', { kind: 'code', code: `explorer.run('/x ${SECRET}')`, expression: true }]
  ] as [string, Step][]) {
    it(`should leave out ${what} with a credential, and say so`, () => {
      const written = scenarioOf([step], '/x/a.ts', redact)
      assert.equal(written.includes(SECRET), false)
      assert.match(written, /\/\/ left out: a (line|step) with a credential/)
    })
  }
})

describe('when a saved scenario is run', () => {
  let dir: string
  let engine: FakeEngine
  let file: string
  let phases: Phase[]

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'saved-')))
    engine = new FakeEngine()
    engine.replies.chat = 'sent'
    // to a deeper folder, as /tmp is a link to /private/tmp on macOS
    await mkdir(path.join(dir, 'a', 'b'), { recursive: true })
    await symlink(path.join(dir, 'a', 'b'), path.join(dir, 'link'), 'junction')
    file = path.join(dir, 'link', 'cases', 'saved.ts')
    const steps: Step[] = [
      { kind: 'go', place: '0,-1', first: true },
      { kind: 'code', code: 'vars.said = await explorer.run("/chat nearby hi")', expression: true },
      { kind: 'profile', name: 'away', holdSeconds: 5, steps: [{ kind: 'go', place: 'flagtag.dcl.eth', first: false }, { kind: 'code', code: 'if (vars.said !== "sent") throw new Error("vars were lost")\nreturn 1', expression: false }] }
    ]
    await saveScenario(steps, file, redact)
    const { error, phases: ran } = await runScenario(await loadScenario(file), engine.client, { hold: 'skip' })
    assert.equal(error, undefined)
    phases = ran
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('should do the same again', () => {
    assert.deepEqual(phases.map(({ name }) => name), ['enter 0,-1', 'away'])
    assert.deepEqual(engine.console.sent('changerealm').length, 1)
    assert.deepEqual(engine.console.sent('chat'), ['/chat nearby hi'])
  })

  it('should not be written over', async () => {
    const before = await readFile(file, 'utf8')
    await assert.rejects(saveScenario([], file, redact), /saved\.ts is there already: give another name/)
    assert.equal(await readFile(file, 'utf8'), before)
  })
})
