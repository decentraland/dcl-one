// One launch, as a file: what ran, where, and what was read. It names no person, address or path.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { arch, cpus, loadavg, platform, release, totalmem } from 'node:os'
import path from 'node:path'
import { type ClientFacts, ENGINE_WASM } from '../driver/dcl-dev.ts'
import { message, type Phase } from '../driver/run-scenario.ts'

export const RECORD_SCHEMA = 1

export interface RunRecord {
  schema: typeof RECORD_SCHEMA
  /** A `check` measures nothing and does not hold. An `explain` slows the client down, so its times
   *  are no measure of it. */
  kind: 'check' | 'measure' | 'explain'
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
  for (const file of ['engine/engine.js', 'engine/pkg/webgpu_build.js', ENGINE_WASM]) {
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

/** Too many of the run's files were downloaded, not cached: loading and memory are a first visit's. */
export function isCold({ phases }: Pick<RunRecord, 'phases'>): boolean {
  const first = phases.find(({ readings }) => (readings?.filesDownloaded?.value ?? 0) + (readings?.filesCached?.value ?? 0) > 0)?.readings
  const downloaded = first?.filesDownloaded?.value ?? 0
  return downloaded > 0.2 * (downloaded + (first?.filesCached?.value ?? 0))
}

/** What differs between runs, beside the build, and changes what they read. */
export function differences(records: readonly RunRecord[]): string[] {
  const read: Record<string, (record: RunRecord) => unknown> = {
    scenario: ({ scenario }) => scenario,
    parameters: ({ params }) => Object.entries(params).map(([name, value]) => `${name}=${value}`).join(' '),
    'seconds held': ({ settings }) => settings.holdSeconds ?? "the scenario's",
    'page size': ({ settings: { view } }) => `${view.width}x${view.height} at ${view.pixelRatio}`,
    window: ({ settings }) => (settings.headless ? 'none' : 'yes'),
    GPU: ({ settings }) => settings.gpu,
    // a folder that doesn't say is compared as it is
    optimized: ({ client }) => (client.optimized === null ? undefined : client.optimized ? 'yes' : 'no'),
    browser: ({ client }) => client.browser,
    system: ({ machine }) => `${machine.os} ${machine.cpu}`,
    'GPU objects counted': ({ phases }) => (phases.some(({ readings }) => readings && 'gpuBuffers' in readings) ? 'yes' : 'no'),
    'first visit': (record) => (isCold(record) ? 'yes' : 'no')
  }
  return Object.entries(read).flatMap(([name, of]) => {
    const values = [...new Set(records.map(of).filter((value) => value !== undefined).map(String))]
    return values.length > 1 ? [`${name}: ${values.join(' / ')}`] : []
  })
}

/** The record a measured run left in its results folder. */
export async function readRecord(folder: string): Promise<RunRecord> {
  let record: Partial<RunRecord>
  try {
    record = JSON.parse(await readFile(path.join(folder, 'run.json'), 'utf8')) as Partial<RunRecord>
  } catch (error) {
    throw new Error(`${folder} holds no results of a run: ${message(error)}`)
  }
  if (record.schema !== RECORD_SCHEMA) throw new Error(`${folder} was written by another version of this tool (schema ${record.schema ?? 'none'}, not ${RECORD_SCHEMA})`)
  if (record.kind === 'explain') throw new Error(`${folder} explains slow frames, and recording them slowed the client down: use perf run`)
  if (record.kind !== 'measure') throw new Error(`${folder} is a check, which measures nothing: use perf run`)
  return record as RunRecord
}

export function makeRecord(run: Omit<RunRecord, 'schema' | 'invalid' | 'error'> & { error?: unknown }): RunRecord {
  const { error, ...rest } = run
  return { schema: RECORD_SCHEMA, ...rest, invalid: invalidity(run.phases), ...(error === undefined ? {} : { error: message(error) }) }
}
