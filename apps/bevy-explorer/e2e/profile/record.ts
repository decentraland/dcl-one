// One launch, as a file: what ran, where, and what was read. It names no person, address or path.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { arch, cpus, loadavg, platform, release, totalmem } from 'node:os'
import path from 'node:path'
import type { ClientFacts } from '../driver/dcl-dev.ts'
import { message, type Phase } from '../driver/run-scenario.ts'

export const RECORD_SCHEMA = 1

export interface RunRecord {
  schema: typeof RECORD_SCHEMA
  /** A `check` measures nothing and does not hold. */
  kind: 'check' | 'measure'
  scenario: string
  params: Record<string, string>
  startedAt: string
  /** What changes the readings of one client on one machine. */
  settings: {
    gpu: string
    /** The page's size and the screen's pixel ratio. */
    view: { width: number; height: number; pixelRatio: number }
    headless: boolean
    /** How long every phase held; null for as long as the scenario says. */
    holdSeconds: number | null
  }
  client: ClientFacts & {
    /** A digest of the folder's engine files: two builds of one revision can differ. */
    engine?: string
  }
  machine: { os: string; arch: string; cpu: string; cores: number; memoryGiB: number; node: string }
  /** The system's load for each core, as the run began and ended; none on Windows. */
  load: { before: number | null; after: number | null }
  phases: Phase[]
  /** Why this run's readings can't be set beside another's. */
  invalid: string[]
  /** What could not be read, and why. */
  notes: string[]
  error?: string
}

export function machine(): RunRecord['machine'] {
  const [cpu] = cpus()
  return { os: `${platform()} ${release()}`, arch: arch(), cpu: cpu?.model.trim() ?? 'unknown', cores: cpus().length, memoryGiB: Math.round(totalmem() / 1024 ** 3), node: process.version }
}

export function loadPerCore(): number | null {
  return platform() === 'win32' ? null : Math.round((loadavg()[0]! / cpus().length) * 100) / 100
}

/** The engine a folder holds, in 16 hex digits. */
export async function engineDigest(folder: string): Promise<string> {
  const hash = createHash('sha256')
  for (const file of ['engine/engine.js', 'engine/pkg/webgpu_build.js', 'engine/pkg/webgpu_build_bg.wasm']) {
    for await (const chunk of createReadStream(path.join(folder, file))) hash.update(chunk as Buffer)
  }
  return hash.digest('hex').slice(0, 16)
}

/** What makes a run's readings no measure of the client: the world changed under it. */
export function invalidity(phases: readonly Phase[]): string[] {
  const found: string[] = []
  const scenes = new Map<string, string>()
  for (const { name, scene } of phases) {
    if (!scene) continue
    const place = name.replace(/^(enter|to) /, '')
    const before = scenes.get(place)
    if (before !== undefined && before !== scene) found.push(`the scene at ${place} was deployed again during the run`)
    scenes.set(place, scene)
  }
  const lost = phases.filter(({ readings }) => (readings?.disconnectedReads?.value ?? 0) > 0).map(({ name }) => name)
  if (lost.length > 0) found.push(`the connection was lost in: ${[...new Set(lost)].join(', ')}`)
  const failed = phases.reduce((sum, { readings }) => sum + (readings?.filesFailed?.value ?? 0), 0)
  const asked = phases.reduce((sum, { readings }) => sum + (readings?.filesDownloaded?.value ?? 0) + (readings?.filesCached?.value ?? 0), 0)
  if (failed > 0 && failed > asked * 0.05) found.push(`${failed} files could not be loaded`)
  return found
}

export function makeRecord(run: Omit<RunRecord, 'schema' | 'invalid' | 'error'> & { error?: unknown }): RunRecord {
  const { error, ...rest } = run
  return { schema: RECORD_SCHEMA, ...rest, invalid: invalidity(run.phases), ...(error === undefined ? {} : { error: message(error) }) }
}
