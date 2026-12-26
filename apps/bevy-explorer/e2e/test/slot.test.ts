// The guest account and browser profile a machine keeps between runs, on real loopback ports.
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { freshSlot, shareSlot, SLOTS, slotsDir, takeSlot, type Slot } from '../driver/slot.ts'

/** A port with free ones after it. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  await new Promise((resolve) => server.close(resolve))
  return port
}

describe('when a run takes a slot', () => {
  let root: string
  let port: number
  let taken: Slot[]
  const take = async (): Promise<Slot> => {
    const slot = await takeSlot(root, port)
    taken.push(slot)
    return slot
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'slot-test-'))
    port = await freePort()
    taken = []
  })

  afterEach(async () => {
    for (const slot of taken) await slot.release()
    await rm(root, { recursive: true, force: true })
  })

  describe('and it is the first on this machine', () => {
    let slot: Slot

    beforeEach(async () => {
      slot = await take()
    })

    it('should make a new guest', () => {
      assert.equal(slot.reused, false)
      assert.match(slot.guestKey, /^0x[0-9a-f]{64}$/)
    })

    it("should keep the guest's key where only the owner can read it", { skip: process.platform === 'win32' }, async () => {
      const mode = async (file: string): Promise<number> => (await stat(path.join(root, file))).mode & 0o777
      assert.equal(await mode('slot-1'), 0o700)
      assert.equal(await mode('slot-1/guest.key'), 0o600)
    })
  })

  describe('and every one is taken', () => {
    beforeEach(async () => {
      for (let index = 0; index < SLOTS; index++) await take()
    })

    it('should refuse, and not start a new visitor unasked', async () => {
      await assert.rejects(take(), /slots are in use .*end another run, or pass --fresh/)
    })
  })

  describe('and an earlier run has released it', () => {
    let first: Slot
    let second: Slot

    beforeEach(async () => {
      first = await take()
      await first.release()
      await chmod(path.join(root, 'slot-1'), 0o755)
      second = await take()
    })

    it('should give the same guest, profile and port', () => {
      assert.equal(second.reused, true)
      assert.deepEqual([second.guestKey, second.profile, second.port], [first.guestKey, first.profile, first.port])
    })

    it('should close a folder others could read', { skip: process.platform === 'win32' }, async () => {
      assert.equal((await stat(path.join(root, 'slot-1'))).mode & 0o777, 0o700)
    })
  })

  describe('and another run still has it', () => {
    let slots: [Slot, Slot]

    beforeEach(async () => {
      slots = [await take(), await take()]
    })

    it('should give another guest, profile and port', () => {
      const [first, second] = slots
      assert.notEqual(second.guestKey, first.guestKey)
      assert.notEqual(second.profile, first.profile)
      assert.notEqual(second.port, first.port)
    })
  })

  describe('and it serves a page on its port', () => {
    let server: Server
    let slot: Slot

    beforeEach(async () => {
      slot = await take()
      server = createServer()
      await slot.serve((at) => new Promise<void>((resolve, reject) => void server.once('error', reject).listen(at, '127.0.0.1', resolve)))
    })

    afterEach(async () => {
      await new Promise((resolve) => server.close(resolve))
    })

    it('should still keep other runs out of the slot', async () => {
      assert.notEqual((await take()).port, slot.port)
    })
  })
})

describe('when launches one after another share a slot', () => {
  let root: string
  let slot: Slot
  let shared: ReturnType<typeof shareSlot>
  /** Open a page in the slot and close it again, as a launch does. */
  const launch = async (): Promise<void> => {
    const server = createServer()
    await shared.each.serve((port) => new Promise<void>((resolve, reject) => void server.once('error', reject).listen(port, '127.0.0.1', resolve)))
    await new Promise((resolve) => server.close(resolve))
    await shared.each.release()
  }
  const taken = async (): Promise<boolean> => {
    const other = await takeSlot(root, slot.port)
    await other.release()
    return other.port !== slot.port
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'slot-test-'))
    slot = await takeSlot(root, await freePort())
    shared = shareSlot(slot)
    await launch()
  })

  afterEach(async () => {
    await shared.release()
    await rm(root, { recursive: true, force: true })
  })

  it('should keep other runs out between two launches', async () => {
    assert.equal(await taken(), true)
  })

  it('should let the next launch serve on the same port, with a guest that is no longer new', async () => {
    assert.equal(shared.each.reused, false)
    await launch()
    assert.equal(shared.each.reused, true)
  })

  it('should keep the slot when a launch ends before it served anything', async () => {
    await shared.each.release()
    assert.equal(await taken(), true)
    await launch()
  })

  it('should free it once all are done', async () => {
    await shared.release()
    assert.equal(await taken(), false)
  })
})

describe('when the folder for the slots is looked up', () => {
  it("should be in the user's cache folder on each system", () => {
    assert.equal(slotsDir('darwin', {}, '/home/ana'), path.join('/home/ana', 'Library', 'Caches', 'dcl-one-explorer'))
    assert.equal(slotsDir('linux', {}, '/home/ana'), path.join('/home/ana', '.cache', 'dcl-one-explorer'))
    assert.equal(slotsDir('linux', { XDG_CACHE_HOME: '/cache' }, '/home/ana'), path.join('/cache', 'dcl-one-explorer'))
    assert.equal(slotsDir('win32', { LOCALAPPDATA: '/local' }, '/home/ana'), path.join('/local', 'dcl-one-explorer'))
  })
})

describe('when a run asks for a new guest', () => {
  let slot: Slot

  beforeEach(async () => {
    slot = await freshSlot()
  })

  afterEach(async () => {
    await slot.release()
  })

  it('should leave nothing behind once released', async () => {
    assert.equal(slot.reused, false)
    await slot.release()
    await assert.rejects(readFile(slot.profile), { code: 'ENOENT' })
  })
})
