// How a command reaches a session: who gets an answer, and what a session leaves behind.
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { Reply, Request } from '../../profile/session.ts'
import { askSession, isOpen, readSession, serveSession, type Wire } from '../../profile/session-wire.ts'

const windows = process.platform === 'win32'

/** Send a request as it is, and give what came back before the socket closed. */
function send(address: string, text: string): Promise<string> {
  return new Promise((resolve) => {
    let said = ''
    const socket = createConnection(address, () => socket.write(text))
    socket.setEncoding('utf8')
    socket.on('data', (part: string) => (said += part))
    socket.on('error', () => {})
    socket.once('close', () => resolve(said))
  })
}

describe('when a session takes requests', () => {
  let dir: string
  let wire: Wire
  let asked: Request[]
  let answer: (request: Request) => Promise<Reply>

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'wire-'))
    asked = []
    answer = async (request) => (asked.push(request), { ok: true, text: `did ${request.ask}`, news: [] })
    wire = await serveSession(dir, 'default', '/results', (request) => answer(request))
  })

  afterEach(async () => {
    await wire.close()
    wire.leave()
    await rm(dir, { recursive: true, force: true })
  })

  it('should answer a command, which need not know the key', async () => {
    assert.deepEqual(await askSession(dir, 'default', { ask: 'do', code: 'a\nb "c" é' }), { ok: true, text: 'did do', news: [] })
    assert.deepEqual(asked, [{ ask: 'do', code: 'a\nb "c" é' }])
  })

  it('should keep its key and its folder to the user', { skip: windows }, async () => {
    assert.equal((await stat(path.join(dir, 'default.json'))).mode & 0o777, 0o600)
    assert.equal((await stat(dir)).mode & 0o777, 0o700)
  })

  for (const [what, key] of [['no key', undefined], ['another key', 'f'.repeat(64)], ['a key of another length', 'f'], ['a key that is no text', 1]] as const) {
    it(`should not answer who has ${what}`, async () => {
      const { address } = (await readSession(dir, 'default'))!
      assert.equal(await send(address, `${JSON.stringify({ ask: 'status', key })}\n`), '')
      assert.deepEqual(asked, [])
    })
  }

  it('should not answer what is no request', async () => {
    assert.equal(await send((await readSession(dir, 'default'))!.address, 'GET / HTTP/1.1\r\n\r\n'), '')
  })

  it('should give the error of one that could not be answered', async () => {
    answer = async () => assert.fail('it broke')
    assert.deepEqual(await askSession(dir, 'default', { ask: 'status' }), { ok: false, text: 'it broke', news: [] })
  })

  it('should go on with a request whose asker is gone', async () => {
    const { address, key } = (await readSession(dir, 'default'))!
    const done = new Promise<void>((resolve) => {
      answer = async (request) => {
        await new Promise((later) => setTimeout(later, 20))
        asked.push(request)
        resolve()
        return { ok: true, text: '', news: [] }
      }
    })
    const socket = createConnection(address, () => socket.write(`${JSON.stringify({ ask: 'look', key })}\n`, () => socket.destroy()))
    await done
    assert.deepEqual(asked, [{ ask: 'look' }])
    assert.equal(await isOpen(dir, 'default'), true)
  })

  it('should close although somebody connected and never asked', async () => {
    const socket = createConnection((await readSession(dir, 'default'))!.address)
    socket.on('error', () => {})
    await new Promise((resolve) => socket.once('connect', resolve))
    await wire.close()
  })

  it('should send the replies that are due before it closes', async () => {
    let reply: ((reply: Reply) => void) | undefined
    const waits = new Promise<void>((resolve) => {
      answer = () => new Promise((later) => ((reply = later), resolve()))
    })
    const asking = askSession(dir, 'default', { ask: 'status' })
    await waits
    const closed = wire.close()
    reply!({ ok: true, text: 'late', news: [] })
    await closed
    assert.equal((await asking).text, 'late')
  })

  describe('and it is over', () => {
    beforeEach(() => wire.close())

    it('should leave nothing when it was closed', async () => {
      wire.leave()
      assert.deepEqual(await readdir(dir), [])
      await assert.rejects(askSession(dir, 'default', { ask: 'status' }), /no session is open: pnpm run perf open$/)
    })

    it('should say why it ended when nobody closed it', async () => {
      wire.leave('the page crashed')
      await assert.rejects(askSession(dir, 'default', { ask: 'status' }), /the session ended: the page crashed\. Its results are in \/results/)
    })

    it('should say that its process is gone when nothing was said', async () => {
      await assert.rejects(askSession(dir, 'default', { ask: 'status' }), /the session is gone: its process was ended from outside/)
      assert.equal(await isOpen(dir, 'default'), false)
    })

    it('should not touch what a session of the same name left since', async () => {
      const other = { state: 'open', address: 'x', key: 'other', out: '/other' }
      await writeFile(path.join(dir, 'default.json'), JSON.stringify(other))
      wire.leave()
      assert.deepEqual(await readSession(dir, 'default'), other)
    })
  })
})

describe('when a session is named', () => {
  it('should be asked by its name alone', async () => {
    await assert.rejects(askSession(tmpdir(), 'friend', { ask: 'status' }), /no session "friend" is open: pnpm run perf open --session friend/)
  })

  it('should refuse a name that is a path', async () => {
    await assert.rejects(askSession(tmpdir(), '../x', { ask: 'status' }), /a session's name takes up to 24/)
  })

  it('should refuse a folder too deep for a socket', { skip: windows }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'x'.repeat(100)))
    try {
      await assert.rejects(serveSession(dir, 'default', '/results', () => assert.fail()), /the path of the session's socket is too long/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
