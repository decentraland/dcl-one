// How a command reaches an open session: a socket in the user's own folder, and a file beside it that
// says where it is and holds its key. `do` runs code in the session, so a port that anyone on the
// computer could reach would not do.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import path from 'node:path'
import { privateDir } from '../driver/slot.ts'
import type { Reply, Request } from './session.ts'

export interface SessionFile {
  state: 'opening' | 'open' | 'ended'
  /** Why it ended, when nobody closed it. */
  reason?: string
  address: string
  key: string
  /** Its results folder. */
  out: string
}

export class NoSessionError extends Error {}

/** The longest request: a snippet that somebody wrote. */
const MOST_BYTES = 1024 * 1024
/** What the system takes for a socket's path. */
const LONGEST_PATH = 103

export const sessionsDir = (slots: string): string => path.join(slots, 'sessions')

const fileOf = (dir: string, name: string): string => path.join(dir, `${name}.json`)

export function checkName(name: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(name)) throw new Error(`a session's name takes up to 24 small letters, digits and hyphens, not "${name}"`)
}

export async function readSession(dir: string, name: string): Promise<SessionFile | undefined> {
  return readFile(fileOf(dir, name), 'utf8').then((text) => JSON.parse(text) as SessionFile, () => undefined)
}

export interface Wire {
  /** Say that requests can now do something. */
  opened(): void
  /** Take no more requests, once those under way have their replies. */
  close(): Promise<void>
  /** Leave word of why the session ended, or no trace of it. It works while the process exits. */
  leave(reason?: string): void
}

/** Take requests for the session `name`, one reply each. */
export async function serveSession(dir: string, name: string, out: string, answer: (request: Request) => Promise<Reply>, platform = process.platform): Promise<Wire> {
  checkName(name)
  await privateDir(dir)
  const address = platform === 'win32' ? `\\\\.\\pipe\\dcl-one-explorer-${randomUUID()}` : path.join(dir, `${name}-${process.pid}.sock`)
  if (Buffer.byteLength(address) > LONGEST_PATH && platform !== 'win32') throw new Error(`the path of the session's socket is too long for this system: ${address}`)
  const file: SessionFile = { state: 'opening', address, key: randomBytes(32).toString('hex'), out }
  const write = (): void => writeFileSync(fileOf(dir, name), `${JSON.stringify(file)}\n`, { mode: 0o600 })
  const waiting = new Set<Socket>()
  // a request is one line, and so is its reply
  const server = createServer((socket) => {
    waiting.add(socket)
    let text = ''
    // who asked may be gone before the reply: what it asked for goes on
    socket.on('error', () => {})
    socket.once('close', () => waiting.delete(socket))
    socket.setEncoding('utf8')
    socket.on('data', (part: string) => {
      if (!waiting.has(socket)) return
      text += part
      if (text.length > MOST_BYTES) socket.destroy()
      if (!part.includes('\n')) return
      waiting.delete(socket)
      const reply = (said: Reply): void => void socket.end(`${JSON.stringify(said)}\n`)
      const refuse = (error: unknown): void => reply({ ok: false, text: error instanceof Error ? error.message : String(error), news: [] })
      try {
        const { key, ...request } = JSON.parse(text) as Request & { key?: string }
        if (!sameKey(key, file.key)) return void socket.destroy()
        answer(request as Request).then(reply, refuse)
      } catch {
        socket.destroy()
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(address, resolve)
  })
  const before = await readSession(dir, name)
  // the socket of one that was killed
  if (before && platform !== 'win32' && before.address !== address && path.dirname(before.address) === dir) await rm(before.address, { force: true })
  write()
  return {
    opened() {
      file.state = 'open'
      write()
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        for (const socket of waiting) socket.destroy()
      }),
    leave(reason) {
      if (platform !== 'win32') rmSync(address, { force: true })
      try {
        // another session may have taken the name since
        const now = JSON.parse(readFileSync(fileOf(dir, name), 'utf8')) as SessionFile
        if (now.key !== file.key) return
        if (reason === undefined) return rmSync(fileOf(dir, name), { force: true })
        Object.assign(file, { state: 'ended', reason })
        write()
      } catch {
        // the file is gone: there is nobody to tell
      }
    }
  }
}

function sameKey(given: string | undefined, key: string): boolean {
  return typeof given === 'string' && given.length === key.length && timingSafeEqual(Buffer.from(given), Buffer.from(key))
}

/** Ask the session `name` for something and wait for its reply, however long it takes. */
export async function askSession(dir: string, name: string, request: Request): Promise<Reply> {
  checkName(name)
  const found = await readSession(dir, name)
  const other = name === 'default' ? '' : ` "${name}"`
  if (!found) throw new NoSessionError(`no session${other} is open: pnpm run perf open${name === 'default' ? '' : ` --session ${name}`}`)
  const ended = ({ reason, out }: SessionFile): NoSessionError => new NoSessionError(`the session${other} ended: ${reason}. Its results are in ${out}`)
  if (found.state === 'ended') throw ended(found)
  const text = await new Promise<string>((resolve) => {
    let said = ''
    const socket = createConnection(found.address, () => socket.write(`${JSON.stringify({ ...request, key: found.key })}\n`))
    socket.setEncoding('utf8')
    socket.on('data', (part: string) => (said += part))
    // a session that is gone closes the socket, or never opened it: both leave no reply
    socket.on('error', () => {})
    socket.once('close', () => resolve(said))
  })
  if (text.endsWith('\n')) return JSON.parse(text) as Reply
  const now = await readSession(dir, name)
  if (now?.state === 'ended') throw ended(now)
  if (!now) throw new NoSessionError(`the session${other} was closed`)
  throw new NoSessionError(`the session${other} is gone: its process was ended from outside. What it had kept is in ${found.out}`)
}

/** Whether a session of that name still answers. */
export async function isOpen(dir: string, name: string): Promise<boolean> {
  return askSession(dir, name, { ask: 'status' }).then(() => true, () => false)
}
