// How a run is pointed at dcl.dev, and what it may reach besides.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { ConsoleError, FakeConsole } from '../driver/console.ts'
import { acceptOwnLink, appUrl, hostRules, openDclDev, parseLiveSettings, readBuild, readFacts, refusedUntil } from '../driver/dcl-dev.ts'
import { Explorer } from '../driver/explorer.ts'
import type { Slot } from '../driver/slot.ts'

const LIVE = { pulseServer: 'pulse.example.zone', abgenCdn: 'https://abgen-cdn.decentraland.org/dcl-dev' }
const page = (settings: object): string => `<script>window.__DCL_PUBLIC__=${JSON.stringify(settings)};window.other="x"</script>`

describe("when the live page's settings are read", () => {
  it('should take the Pulse server and where converted assets are, and nothing else', () => {
    assert.deepEqual(parseLiveSettings(page({ ...LIVE, somethingElse: 'x' })), LIVE)
  })

  it('should fail without either, rather than fall back to production', () => {
    assert.throws(() => parseLiveSettings(page({ abgenCdn: LIVE.abgenCdn })), /does not say where its Pulse server is/)
    assert.throws(() => parseLiveSettings(page({ pulseServer: LIVE.pulseServer })), /does not say where its converted assets are/)
    assert.throws(() => parseLiveSettings('<html></html>'), /does not say/)
  })

  it('should fail when converted assets moved to a host a run may not reach', () => {
    assert.throws(() => parseLiveSettings(page({ ...LIVE, abgenCdn: 'https://other.decentraland.org/x' })), /moved to other\.decentraland\.org/)
  })
})

describe('when a build is opened from this machine', () => {
  let link: URL

  beforeEach(() => {
    link = new URL(appUrl('http://localhost:18760/', LIVE))
  })

  it("should name dcl.dev, its Pulse server and the live page's converted assets", () => {
    assert.equal(link.searchParams.get('gateway'), 'https://dcl.dev')
    assert.equal(link.searchParams.get('pulseServer'), LIVE.pulseServer)
    assert.equal(link.searchParams.get('abgenCdn'), LIVE.abgenCdn)
  })

  it('should name no destination, which would keep the engine from starting before the sign-in', () => {
    assert.equal(link.searchParams.has('realm') || link.searchParams.has('position'), false)
  })
})

describe('when the start screen warns about a link', () => {
  let page: FakeConsole
  let refusals: number

  beforeEach(() => {
    refusals = 0
    page = new FakeConsole({
      hud_wait: JSON.stringify({ found: true }),
      hud_click: (line) => {
        if (line.includes('Continue anyway') && refusals-- > 0) throw new ConsoleError(line, "the control can't be clicked: still moving")
        return JSON.stringify({ input: 'trusted' })
      }
    })
  })

  it('should continue past it', async () => {
    await acceptOwnLink(page)
    assert.deepEqual(page.sent('hud_click').map((line) => /"name":"([^"]+)"/.exec(line)![1]), ['Advanced', 'Continue anyway'])
  })

  describe('and a click is refused because the button is still moving', () => {
    beforeEach(() => {
      refusals = 2
    })

    it('should click it again', async () => {
      await acceptOwnLink(page)
      assert.equal(page.sent('hud_click').filter((line) => line.includes('Continue anyway')).length, 3)
    })
  })
})

describe('when the browser resolves a host', () => {
  it('should refuse decentraland.org except converted assets and feature flags', () => {
    assert.equal(hostRules(), '--host-resolver-rules=MAP *.org ~NOTFOUND, EXCLUDE abgen-cdn.decentraland.org, EXCLUDE feature-flags.decentraland.org')
  })
})

describe('when the content server has refused a file', () => {
  let server: Server
  let url: string
  let answer: { status: number; headers: Record<string, string> }

  beforeEach(async () => {
    server = createServer((_, response) => void response.writeHead(answer.status, answer.headers).end())
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/contents/bafyfile`
  })

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  it('should say when it gives files again, and which limit was reached', async () => {
    answer = { status: 429, headers: { 'retry-after': '2047', 'ratelimit-limit': '3000' } }
    assert.equal(await refusedUntil(url, new URL(url).origin), 'the server gives this network files again in 35 min (the limit it reached is 3000)')
  })

  it('should ask again when another of its servers answers', async () => {
    let asked = 0
    server.prependListener('request', () => (answer = ++asked < 3 ? { status: 200, headers: {} } : { status: 429, headers: { 'retry-after': '60' } }))
    assert.match(await refusedUntil(url, new URL(url).origin), /files again in 1 min/)
  })

  it('should say nothing once it gives them again', async () => {
    answer = { status: 200, headers: {} }
    assert.equal(await refusedUntil(url, new URL(url).origin), '')
  })

  it('should ask no other server, whatever the page says', async () => {
    let asked = 0
    server.on('request', () => asked++)
    for (const named of [url, 'not an address', `https://dcl.dev.example.com/contents/a`]) assert.equal(await refusedUntil(named), '')
    assert.equal(asked, 0)
  })

  it('should not follow it to another server', async () => {
    let followed = 0
    server.on('request', (request) => void (request.url === '/elsewhere' && followed++))
    answer = { status: 302, headers: { location: '/elsewhere' } }
    assert.equal(await refusedUntil(url, new URL(url).origin), '')
    assert.equal(followed, 0)
  })
})

describe('when a client has opened', () => {
  const COMMIT = 'a'.repeat(40)
  let replies: Record<string, object>
  const facts = (build?: Parameters<typeof readFacts>[2]): ReturnType<typeof readFacts> =>
    readFacts(new Explorer(new FakeConsole(Object.fromEntries(Object.entries(replies).map(([name, reply]) => [name, JSON.stringify(reply)])))), LIVE, build)

  beforeEach(() => {
    replies = { performance_state: { version: `bevy-web-${COMMIT}` }, feature_flags: { source: 'service' }, bevy_variants: { base: LIVE.abgenCdn } }
  })

  it('should take the build that the folder names', async () => {
    const { versionChecked, optimized } = await facts({ revision: 'b'.repeat(40), engine: { revision: COMMIT, optimized: true } })
    assert.deepEqual([versionChecked, optimized], [true, true])
  })

  it('should refuse another one', async () => {
    await assert.rejects(facts({ revision: 'b'.repeat(40) }), /the page runs bevy-web-a{40}, and the folder says that it holds b{40}/)
  })

  it('should take a build made by hand, which names no commit, and say that it did not compare it', async () => {
    assert.equal((await facts({ revision: 'local' })).versionChecked, false)
  })

  it('should refuse a client without its feature flags', async () => {
    replies.feature_flags = { source: 'failed' }
    await assert.rejects(facts(), /the feature flags are failed/)
  })

  it('should refuse converted assets from anywhere else', async () => {
    replies.bevy_variants = { base: 'https://other.example/x' }
    await assert.rejects(facts(), /converted assets come from https:\/\/other\.example\/x, not from https:\/\/abgen-cdn/)
  })
})

describe('when a client cannot be opened', () => {
  let released: boolean
  let slot: Slot

  beforeEach(() => {
    released = false
    slot = { port: 1, profile: '', guestKey: '', reused: false, serve: (start) => start(1), release: async () => void (released = true) }
  })

  it('should give its slot back', async () => {
    await assert.rejects(openDclDev({ app: path.join(tmpdir(), 'no-such-build'), slot }), /is not a web build/)
    assert.equal(released, true)
  })
})

describe('when a build folder is given', () => {
  let folder: string

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'build-test-'))
    await mkdir(path.join(folder, 'engine'))
    for (const file of ['index.html', 'app.html', 'engine/engine.js']) await writeFile(path.join(folder, file), '')
  })

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true })
  })

  it('should read which build it is', async () => {
    const info = { revision: 'abc', engine: { revision: 'def', optimized: true } }
    await writeFile(path.join(folder, 'build-info.json'), JSON.stringify(info))
    assert.deepEqual(await readBuild(folder), info)
  })

  it('should take a build that does not say which it is', async () => {
    assert.equal(await readBuild(folder), undefined)
  })

  it('should refuse a folder with no engine, naming what is missing', async () => {
    await rm(path.join(folder, 'engine'), { recursive: true })
    await assert.rejects(readBuild(folder), /is not a web build: it has no engine\/engine\.js/)
  })
})
