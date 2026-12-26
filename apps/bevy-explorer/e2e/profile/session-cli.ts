// `perf`'s commands for a client that stays open: `open` starts it, and each of the others asks it
// for one thing.
import { type ChildProcess, spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { readBuild } from '../driver/dcl-dev.ts'
import { place } from '../driver/places.ts'
import { PACKAGE_ROOT } from '../driver/paths.ts'
import { message } from '../driver/run-scenario.ts'
import { slotsDir } from '../driver/slot.ts'
import { SIGNAL_EXIT } from '../scripts/drive.ts'
import { unexplainable } from './explain-run.ts'
import { type ClientOptions, resultsFolder, say, UsageError } from './launch.ts'
import type { HostOptions, HostWord } from './session-host.ts'
import type { Reply, Request } from './session.ts'
import { askSession, checkName, isOpen, killSession, NoSessionError, sessionsDir, SilentError, TAKEN } from './session-wire.ts'

const HOST = path.join(PACKAGE_ROOT, 'profile', 'session-host.ts')
const IDLE_MINUTES = 30

export interface OpenCommand extends ClientOptions {
  command: 'open'
  session: string
  idleMinutes: number
  out?: string
}

export interface AskCommand {
  command: 'ask'
  session: string
  json: boolean
  request: Request
}

export interface SessionValues {
  session?: string
  idle?: string
  timeout?: string
  last?: string
  trace?: boolean
  'gpu-objects'?: boolean
  json?: boolean
  out?: string
}

/** The options each command takes. */
export const SESSION_TAKES = {
  open: ['app', 'names', 'fresh', 'headless', 'window', 'session', 'idle', 'out'],
  go: ['session', 'json'],
  do: ['session', 'json', 'timeout'],
  look: ['session', 'json'],
  logs: ['session', 'json', 'last'],
  profile: ['session', 'json', 'trace', 'gpu-objects'],
  status: ['session', 'json'],
  save: ['session', 'json'],
  close: ['session', 'json']
} as const satisfies Record<string, readonly string[]>

export type SessionCommand = keyof typeof SESSION_TAKES

function between(name: string, text: string | undefined, usual: number, least: number, most: number): number {
  const value = text === undefined ? usual : Number(text)
  if (!(value >= least && value <= most)) throw new UsageError(`--${name} takes a number from ${least} to ${most}, not "${text}"`)
  return value
}

export function parseSession(command: SessionCommand, rest: string[], values: SessionValues, client: ClientOptions): OpenCommand | AskCommand {
  const session = values.session ?? 'default'
  try {
    checkName(session)
  } catch (error) {
    throw new UsageError(message(error))
  }
  const none = (): void => {
    if (rest.length > 0) throw new UsageError(`${command} takes no "${rest[0]}"`)
  }
  const one = (what: string): string => {
    if (rest.length !== 1 || !rest[0]!.trim()) throw new UsageError(`${command} takes ${what}`)
    return rest[0]!
  }
  const ask = (request: Request): AskCommand => ({ command: 'ask', session, json: values.json ?? false, request })
  switch (command) {
    case 'open':
      none()
      return { command, session, idleMinutes: between('idle', values.idle, IDLE_MINUTES, 1, 1440), out: values.out, ...client }
    case 'go': {
      const name = one('a place: genesis, a world, a parcel or a realm\'s address').trim()
      try {
        place(name)
      } catch (error) {
        throw new UsageError(message(error))
      }
      return ask({ ask: 'go', place: name })
    }
    case 'do':
      return ask({ ask: 'do', code: one('a console line, or a snippet in quotes; - reads it from the input'), ...(values.timeout === undefined ? {} : { timeoutSeconds: between('timeout', values.timeout, 0, 1, 3600) }) })
    case 'logs':
      if (rest.length > 1) throw new UsageError('logs takes one pattern')
      return ask({ ask: 'logs', pattern: rest[0], last: between('last', values.last, 40, 1, 100_000) })
    case 'profile': {
      const [what, name = 'profile', ...more] = rest
      if ((what !== 'start' && what !== 'stop') || more.length > 0) throw new UsageError('profile takes start, with a name if you like, or stop')
      if (what === 'stop' && (rest.length > 1 || values.trace || values['gpu-objects'])) throw new UsageError('profile stop takes nothing: say what to record when it starts')
      if (values.trace && values['gpu-objects']) throw new UsageError('profile start takes --trace or --gpu-objects, not both: counting would be in the trace')
      return ask(what === 'stop' ? { ask: 'stop' } : { ask: 'start', name, trace: values.trace ?? false, gpuObjects: values['gpu-objects'] ?? false })
    }
    case 'save':
      return ask({ ask: 'save', file: path.resolve(one('the file to write')) })
    default:
      none()
      return ask({ ask: command })
  }
}

export async function openSession({ session, idleMinutes, out: given, app: folder, names: file, ...client }: OpenCommand): Promise<number> {
  const dir = sessionsDir(slotsDir())
  if (await isOpen(dir, session)) throw new Error(TAKEN)
  const app = folder && path.resolve(folder)
  if (app) await readBuild(app)
  const names = file && path.resolve(file)
  const out = path.resolve(given ?? resultsFolder('session'))
  await mkdir(out, { recursive: true })
  const options: HostOptions = { ...client, app, names, name: session, out, idleMinutes, untraceable: await unexplainable({ app, names }) }
  say(`opening ${app ?? 'https://dcl.dev/play'}`)
  const log = openSync(path.join(out, 'session.log'), 'a', 0o600)
  // apart from this shell: what ends the command, or the terminal, leaves the client open
  const child = spawn(process.execPath, [HOST, JSON.stringify(options)], { cwd: PACKAGE_ROOT, detached: true, windowsHide: true, stdio: ['ignore', log, log, 'ipc'] })
  closeSync(log)
  const word = await lastWord(child)
  if ('failed' in word) throw new Error(word.failed)
  const other = session === 'default' ? '' : ` --session ${session}`
  say(`${word.open}\n  next: pnpm run perf go genesis${other}\n  it closes after ${idleMinutes} min without a command; results in ${out}`)
  return 0
}

/** What the host said last; an interrupt ends it too, since its opening was asked for here. */
async function lastWord(child: ChildProcess): Promise<{ open: string } | { failed: string }> {
  const interrupt = (): void => {
    child.once('exit', () => process.exit(SIGNAL_EXIT.SIGINT))
    child.kill('SIGTERM')
  }
  process.once('SIGINT', interrupt)
  try {
    return await new Promise((resolve) => {
      child.on('message', (word: HostWord) => {
        if ('said' in word) say(`  ${word.said}`)
        else resolve(word)
      })
      child.once('error', (error) => resolve({ failed: message(error) }))
      child.once('exit', (code, signal) => resolve({ failed: `the session's process ended (${signal ?? `code ${code}`}): see session.log in its results folder` }))
    })
  } finally {
    process.off('SIGINT', interrupt)
    if (child.connected) child.disconnect()
    child.unref()
  }
}

async function input(): Promise<string> {
  let text = ''
  for await (const part of process.stdin.setEncoding('utf8')) text += part as string
  if (!text.trim()) throw new UsageError('there was nothing to do in the input')
  return text
}

export function replyLines({ text, news }: Reply): string[] {
  return [text, ...news.map((line) => `! ${line}`)]
}

export async function ask({ session, json, request }: AskCommand, silentMs?: number): Promise<number> {
  const asked = request.ask === 'do' && request.code.trim() === '-' ? { ...request, code: await input() } : request
  const dir = sessionsDir(slotsDir())
  const reply = await askSession(dir, session, asked, silentMs).catch(async (error: unknown): Promise<Reply> => {
    // which answers what was asked
    if (request.ask === 'status' && error instanceof NoSessionError) return { ok: true, text: error.message, value: { open: false }, news: [] }
    if (request.ask === 'status' && error instanceof SilentError) return { ok: false, text: error.message, value: { open: true, answers: false }, news: [] }
    if (request.ask === 'close' && error instanceof SilentError) return { ok: false, text: `it did not answer, so its process was ended. What it had kept is in ${await killSession(dir, session)}`, news: [] }
    throw error
  })
  if (json) say(JSON.stringify(reply))
  else for (const line of replyLines(reply)) say(line)
  return reply.ok ? 0 : 1
}
