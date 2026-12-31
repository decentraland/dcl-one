// What a machine keeps between runs so a run need not start as a new visitor: a guest account and
// a browser profile, whose cache holds the engine and the scenes. Each slot has a loopback port of
// its own: the page's address, which its caches are kept by, and the slot's lock, which the system
// frees however the run ends. Runs at the same time each get their own slot.
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { newPrivateKey } from './identity.ts'

export const FIRST_SLOT_PORT = 18760
export const SLOTS = 8

/** The user's cache folder, shared by every checkout: a new one need not download it all again. */
export function slotsDir(platform = process.platform, env = process.env, home = homedir()): string {
  const caches = platform === 'darwin' ? path.join(home, 'Library', 'Caches') : platform === 'win32' ? env.LOCALAPPDATA : env.XDG_CACHE_HOME
  return path.join(caches || path.join(home, '.cache'), 'dcl-one-explorer')
}

export interface Slot {
  /** The port the run may serve on, held until `serve` takes it over or the slot is released. */
  readonly port: number
  /** The browser's profile folder. */
  readonly profile: string
  /** The guest account's key: never logged. */
  readonly guestKey: string
  /** Whether an earlier run already used it: a new guest is shown each place's tutorial. */
  readonly reused: boolean
  /** Hand the port over to a server that listens on it. */
  serve<T>(start: (port: number) => Promise<T>): Promise<T>
  release(): Promise<void>
}

/** The first free slot under `root`. */
export async function takeSlot(root: string, firstPort = FIRST_SLOT_PORT): Promise<Slot> {
  for (let index = 0; index < SLOTS; index++) {
    const port = firstPort + index
    const lock = await hold(port)
    if (!lock) continue
    try {
      const dir = path.join(root, `slot-${index + 1}`)
      await privateDir(dir)
      const keyFile = path.join(dir, 'guest.key')
      let guestKey = await readFile(keyFile, 'utf8').then((text) => text.trim(), () => '')
      const reused = /^0x[0-9a-f]{64}$/i.test(guestKey)
      if (!reused) {
        guestKey = newPrivateKey()
        await writeFile(keyFile, `${guestKey}\n`, { mode: 0o600 })
      }
      return slot(port, lock, path.join(dir, 'profile'), guestKey, reused, async () => {})
    } catch (error) {
      await close(lock)
      throw error
    }
  }
  throw new Error(`all ${SLOTS} slots are in use (ports ${firstPort} to ${firstPort + SLOTS - 1}): end another run, or pass --fresh`)
}

/** A new guest in a new profile, both gone once released. */
export async function freshSlot(): Promise<Slot> {
  const dir = await mkdtemp(path.join(tmpdir(), 'explorer-run-'))
  const lock = await hold(0)
  if (!lock) throw new Error('no free loopback port')
  const { port } = lock.address() as { port: number }
  return slot(port, lock, dir, newPrivateKey(), false, () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
}

function slot(port: number, lock: Server, profile: string, guestKey: string, reused: boolean, discard: () => Promise<void>): Slot {
  return {
    port,
    profile,
    guestKey,
    reused,
    async serve(start) {
      await close(lock)
      return start(port)
    },
    async release() {
      await close(lock)
      await discard()
    }
  }
}

/** `slot` for launches one after another. Each gets `each`, with one profile and guest, and hands
 *  the port back when it releases it, so no other run comes between. */
export function shareSlot(slot: Slot): { readonly each: Slot; release(): Promise<void> } {
  let lock: Server | undefined
  let serves = 0
  let serving = false
  const unlock = async (): Promise<void> => {
    if (lock) await close(lock)
    lock = undefined
  }
  return {
    each: {
      port: slot.port,
      profile: slot.profile,
      guestKey: slot.guestKey,
      get reused() {
        return slot.reused || serves > 1
      },
      async serve(start) {
        if (serves > 0 && !lock) throw new Error(`another run took port ${slot.port} between two launches`)
        await unlock()
        serves++
        serving = true
        return slot.serve(start)
      },
      async release() {
        if (serving) lock = await hold(slot.port)
        serving = false
      }
    },
    async release() {
      await unlock()
      await slot.release()
    }
  }
}

/** Make `dir`, for this user alone. */
export async function privateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  // one made before with wider permissions; Windows keeps its own
  if (process.platform !== 'win32' && ((await stat(dir)).mode & 0o077) !== 0) await chmod(dir, 0o700)
}

function hold(port: number): Promise<Server | undefined> {
  return new Promise((resolve, reject) => {
    const server = createServer((_, response) => response.writeHead(404).end())
    server.once('error', (error: NodeJS.ErrnoException) => (error.code === 'EADDRINUSE' ? resolve(undefined) : reject(error)))
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve()
    server.closeAllConnections()
    server.close(() => resolve())
  })
}
