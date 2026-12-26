// Whether this machine can measure: what is missing, and what to do about it.
import { statfs } from 'node:fs/promises'
import path from 'node:path'
import { DCL_DEV, type DclDevClient, refusedUntil } from '../driver/dcl-dev.ts'
import type { Display } from '../driver/web.ts'
import { type BrowserMemory, browserMemory } from './process-memory.ts'

export interface Finding {
  state: 'ok' | 'warning' | 'problem'
  what: string
  /** What to do about it. */
  fix?: string
}

export const MIN_NODE = 24
/** A profile grows to about 2 GB. */
const MIN_FREE_GIB = 5
const BUSY_LOAD = 0.7

export interface Machine {
  node: string
  chrome: string | undefined
  freeGiB: number
  loadPerCore: number | null
}

export function machineFindings({ node, chrome, freeGiB, loadPerCore }: Machine): Finding[] {
  const major = Number(/^v(\d+)/.exec(node)?.[1])
  return [
    major >= MIN_NODE ? { state: 'ok', what: `Node ${node}` } : { state: 'problem', what: `Node ${node}`, fix: `install Node ${MIN_NODE} or later` },
    chrome ? { state: 'ok', what: 'Chrome is installed' } : { state: 'problem', what: 'there is no Chrome', fix: 'install it, or name it in CHROME_PATH' },
    freeGiB >= MIN_FREE_GIB
      ? { state: 'ok', what: `${Math.floor(freeGiB)} GiB of disk are free` }
      : { state: 'warning', what: `only ${freeGiB.toFixed(1)} GiB of disk are free`, fix: `a browser profile takes up to 2 GB: free ${MIN_FREE_GIB} GiB` },
    loadPerCore === null || loadPerCore < BUSY_LOAD
      ? { state: 'ok', what: loadPerCore === null ? 'this system tells no load: close what keeps it busy' : `the computer is quiet: load ${loadPerCore} for each core` }
      : { state: 'warning', what: `the computer is busy: load ${loadPerCore} for each core`, fix: 'close what keeps it busy, or the frame times are not the client\'s' }
  ]
}

export interface Lobby {
  facts: Pick<DclDevClient['facts'], 'version' | 'browser' | 'guest' | 'optimized'>
  display: Display
  memory: BrowserMemory
  notes: readonly string[]
}

export function clientFindings({ facts, display, memory, notes }: Lobby): Finding[] {
  const software = /swiftshader|llvmpipe|basic render|software/i.test(display.gpu)
  const read = memory.rendererMiB !== null && memory.gpuProcessMiB !== null
  return [
    { state: 'ok', what: `${facts.version} opens in ${facts.browser}` },
    ...(facts.optimized === false ? [{ state: 'warning', what: 'this build is not optimized', fix: 'measure the CI build: its memory and frames are the players\'' } as const] : []),
    software
      ? { state: 'problem', what: `Chrome draws without a GPU: ${display.gpu}`, fix: 'turn on graphics acceleration in Chrome, or update the GPU driver' }
      : { state: 'ok', what: `it draws at ${display.width}x${display.height}, pixel ratio ${display.pixelRatio}, with ${display.gpu}` },
    read
      ? { state: 'ok', what: `the system tells the browser's memory: page ${Math.round(memory.rendererMiB!)} MiB, GPU process ${Math.round(memory.gpuProcessMiB!)} MiB` }
      : { state: 'warning', what: notes[0] ?? "the system does not tell the browser's memory", fix: 'runs still read the engine\'s memory; the other columns stay empty' },
    facts.guest === 'reused'
      ? { state: 'ok', what: 'the browser profile was used before, so scenes may be cached' }
      : { state: 'warning', what: 'the browser profile is new', fix: 'the first run downloads about 1,000 files: throw it away and run again' }
  ]
}

/** Whether dcl.dev refuses this network scene files now, as far as six requests for one file's headers tell. */
export async function contentFinding(): Promise<Finding> {
  try {
    const response = await fetch(`${DCL_DEV}/content/entities/active`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pointers: ['0,0'] }),
      signal: AbortSignal.timeout(10_000)
    })
    const [scene] = (await response.json()) as { content: { hash: string }[] }[]
    const until = await refusedUntil(`${DCL_DEV}/content/contents/${scene!.content[0]!.hash}`)
    return until ? { state: 'problem', what: 'dcl.dev refuses this network more scene files', fix: until } : { state: 'ok', what: 'dcl.dev does not refuse this network scene files' }
  } catch {
    return { state: 'problem', what: 'dcl.dev does not answer', fix: 'check the network' }
  }
}

/** The free space where `folder` is, or will be. */
export async function freeGiB(folder: string): Promise<number> {
  try {
    const { bavail, bsize } = await statfs(folder)
    return (bavail * bsize) / 1024 ** 3
  } catch (error) {
    const parent = path.dirname(folder)
    if (parent === folder) throw error
    return freeGiB(parent)
  }
}

/** What the client in the lobby says: it enters no place, so it loads no scene. */
export async function lobby(client: DclDevClient): Promise<Lobby> {
  const notes: string[] = []
  const memory = await browserMemory(await client.processes(), (problem) => notes.push(problem))
  return { facts: client.facts, display: await client.display(), memory, notes }
}

export function findingLine({ state, what, fix }: Finding): string {
  return `  ${state.padEnd(8)} ${what}${fix ? `\n           → ${fix}` : ''}`
}
