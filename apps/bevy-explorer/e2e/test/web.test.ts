// The web transport against a stub app page under the real web driver and the installed Chrome:
// a command's reply, a failure, and a real click reaching the page. Without Chrome the cases skip,
// unless DCL_E2E_REQUIRE_CHROME=1.
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { ClientGoneError, ConsoleError } from '../driver/console.ts'
import { Explorer } from '../driver/explorer.ts'
import { PACKAGE_ROOT } from '../driver/paths.ts'
import { serveWebApp, type StaticServer } from '../driver/serve.ts'
import { DocumentGoneError, WebConsole, findChrome } from '../driver/web.ts'

const chrome = await findChrome()
const required = process.env.DCL_E2E_REQUIRE_CHROME === '1'
if (!chrome && required) throw new Error('DCL_E2E_REQUIRE_CHROME=1 but no Chrome was found')

describe('WebConsole', { skip: chrome ? false : 'no Chrome installed' }, () => {
  let server: StaticServer
  let web: WebConsole

  before(async () => {
    server = await serveWebApp(path.join(PACKAGE_ROOT, 'test', 'fixtures', 'stub-app'), 0)
    web = await WebConsole.launch({ url: server.url, chrome, headless: true, readyTimeoutMs: 60_000, commandTimeoutMs: 20_000 })
  })

  after(async () => {
    await web?.close()
    await server?.close()
  })

  test('runs a command in the app frame and returns its reply', async () => {
    assert.equal(await web.run('player_position'), '(1, 2, 3)')
    const explorer = new Explorer(web)
    assert.deepEqual(await explorer.position(), { x: 1, y: 2, z: 3 })
    assert.equal((await explorer.worldState()).worldHeld, true)
  })

  test('a failed command is a ConsoleError with the page text', async () => {
    await assert.rejects(web.run('/fail'), (error: unknown) => {
      assert.ok(error instanceof ConsoleError)
      assert.equal(error.output, 'failed to set location')
      return true
    })
    await assert.rejects(web.run('/nope'), /Command not recognized/)
  })

  test('a command whose page loads again is a DocumentGoneError at once, and the next runs in the new page', async () => {
    const started = Date.now()
    await assert.rejects(web.run('/reload'), (error: unknown) => {
      assert.ok(error instanceof DocumentGoneError)
      return true
    })
    assert.ok(Date.now() - started < 10_000, `it waited ${Date.now() - started} ms`)
    assert.equal(await web.run('player_position'), '(1, 2, 3)')
  })

  test('a command to a browser that is gone is a ClientGoneError', async () => {
    const gone = await WebConsole.launch({ url: server.url, chrome, headless: true, readyTimeoutMs: 60_000 })
    await gone.close()
    await assert.rejects(gone.run('/player_position'), ClientGoneError)
    const started = Date.now()
    await assert.rejects(new Explorer(gone).waitInWorld(60_000), ClientGoneError)
    assert.ok(Date.now() - started < 10_000, `it waited ${Date.now() - started} ms`)
  })

  test('a launch hears the page, keeps the profile it is given and runs its start screen first', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'web-profile-'))
    const steps: string[] = []
    const kept = await WebConsole.launch({
      url: server.url,
      chrome,
      headless: true,
      profile,
      readyTimeoutMs: 60_000,
      onMessage: (message) => steps.push(message.text),
      onStartScreen: async (page) => void steps.push(await page.run('player_position'))
    })
    try {
      steps.push('launched')
      assert.deepEqual(steps.filter((step) => step === '(1, 2, 3)' || step === 'launched'), ['(1, 2, 3)', 'launched'])
      assert.match(kept.product, /Chrome\/\d+/)
    } finally {
      await kept.close()
    }
    assert.ok((await readdir(profile)).length > 0)
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  test('a HUD click is real input and changes the world state', async () => {
    const explorer = new Explorer(web)
    const result = await explorer.hud.click('Jump In')
    assert.equal(result.input, 'trusted')
    assert.equal((await explorer.worldState()).inWorld, true)
  })
})
