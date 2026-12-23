// What a process holds in memory, as each system counts it itself: Chrome's own report leaves the
// page's main process out.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import type { BrowserProcess } from '../driver/web.ts'

const run = promisify(execFile)
const MIB = 1024 * 1024

/** `footprint --format bytes`: `name [pid]: 64-bit    Footprint: 2392064 B (...)` for each process. */
export function parseFootprint(output: string): Map<number, number> {
  const found = [...output.matchAll(/\[(\d+)\]:.*?Footprint:\s*(\d+)\s*B\b/g)]
  return new Map(found.map(([, pid, bytes]) => [Number(pid), Number(bytes) / MIB]))
}

/** `/proc/<pid>/smaps_rollup`: its share of the pages it uses, swapped ones included. */
export function parseSmaps(rollup: string): number {
  const kib = (field: string): number => Number(new RegExp(`^${field}:\\s+(\\d+) kB`, 'm').exec(rollup)?.[1] ?? 0)
  return (kib('Pss') + kib('SwapPss')) / 1024
}

/** One `<pid> <bytes>` a line. */
export function parsePairs(output: string): Map<number, number> {
  const found = [...output.matchAll(/^\s*(\d+)\s+(\d+)\s*$/gm)]
  return new Map(found.map(([, pid, bytes]) => [Number(pid), Number(bytes) / MIB]))
}

/** The memory of each process in MiB: its footprint on macOS, its proportional share on Linux, its
 *  private bytes on Windows. They are not comparable with each other. A process that is gone, or
 *  that can't be read, is left out. */
export async function processMemory(pids: readonly number[], platform = process.platform): Promise<Map<number, number>> {
  if (pids.length === 0) return new Map()
  if (platform === 'darwin') {
    const { stdout } = await run('/usr/bin/footprint', ['--format', 'bytes', ...pids.flatMap((pid) => ['-p', String(pid)])], { timeout: 20_000, maxBuffer: 16 * MIB })
    return parseFootprint(stdout)
  }
  if (platform === 'linux') {
    const read = pids.map(async (pid) => [pid, parseSmaps(await readFile(`/proc/${pid}/smaps_rollup`, 'utf8'))] as const)
    return new Map((await Promise.allSettled(read)).flatMap((result) => (result.status === 'fulfilled' ? [result.value] : [])))
  }
  if (platform === 'win32') {
    const script = `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.PrivateMemorySize64)" }`
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 20_000 })
    return parsePairs(stdout)
  }
  return new Map()
}

export interface BrowserMemory {
  /** The page's own process: the largest renderer. */
  rendererMiB: number | null
  gpuProcessMiB: number | null
  /** Every process of the browser together. */
  browserMiB: number | null
}

export async function browserMemory(processes: readonly BrowserProcess[], read = processMemory): Promise<BrowserMemory> {
  const memory = await read(processes.map(({ id }) => id))
  const largest = (type: string): number | null => {
    const found = processes.filter((one) => one.type === type).flatMap(({ id }) => memory.get(id) ?? [])
    return found.length > 0 ? Math.max(...found) : null
  }
  return {
    rendererMiB: largest('renderer'),
    gpuProcessMiB: largest('GPU'),
    browserMiB: memory.size > 0 ? [...memory.values()].reduce((sum, one) => sum + one, 0) : null
  }
}
