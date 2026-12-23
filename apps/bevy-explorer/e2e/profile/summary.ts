// What a run's record says, in text.
import type { Phase } from '../driver/run-scenario.ts'
import { SLOW_FRAME_MS, type Cause, type Explained, type ExplainedPhase } from './explain.ts'
import { isCold, type RunRecord } from './record.ts'
import { shortName } from './function-name.ts'
import { growth, type Growth, WARMUP_VISITS } from './stats.ts'

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`
export const whole = (value: number | null | undefined): string => (value == null ? '-' : Math.round(value).toLocaleString('en-US'))
export const signed = (value: number): string => `${value < 0 ? '-' : '+'}${Math.abs(value).toFixed(1)}`

export function phaseLine({ name, durationMs, marks, error }: Phase): string {
  const moments = Object.entries(marks).map(([event, ms]) => `${event} ${seconds(ms)}`).join(', ')
  return `  ${name.padEnd(28)} ${seconds(durationMs).padStart(8)}${moments ? `   ${moments}` : ''}${error ? '   FAILED' : ''}`
}

interface Column {
  title: string
  of(phase: Phase): string
}

const COLUMNS: Column[] = [
  { title: 'phase', of: ({ name, error }) => (error ? `${name} (failed)` : name) },
  { title: 'time', of: ({ durationMs }) => seconds(durationMs) },
  { title: 'engine MiB', of: ({ readings }) => whole(readings?.engineMiB?.value) },
  { title: 'peak', of: ({ readings }) => whole(readings?.engineMiB?.peak) },
  { title: 'page MiB', of: ({ readings }) => whole(readings?.rendererMiB?.value) },
  { title: 'GPU proc. MiB', of: ({ readings }) => whole(readings?.gpuProcessMiB?.value) },
  { title: 'entities', of: ({ readings }) => whole(readings?.entities?.value) },
  { title: 'players', of: ({ readings }) => whole(readings?.players?.value) },
  { title: 'frame p50/p95 ms', of: ({ readings }) => (readings?.frameP50Ms?.value == null ? '-' : `${readings.frameP50Ms.value.toFixed(1)} / ${readings.frameP95Ms?.value?.toFixed(1) ?? '-'}`) },
  { title: 'worst ms', of: ({ readings }) => whole(readings?.frameMaxMs?.value) },
  { title: 'hiccups', of: ({ readings }) => (readings?.hiccups?.value == null ? '-' : `${whole(readings.hiccups.value)} in ${whole(readings.frameSeconds?.value)} s`) },
  { title: 'downloaded', of: ({ readings }) => whole(readings?.filesDownloaded?.value) }
]

/** Of a run that counted them. */
const GPU_COLUMNS: Column[] = [
  COLUMNS[0]!,
  { title: 'buffers', of: ({ readings }) => whole(readings?.gpuBuffers?.value) },
  { title: 'MiB', of: ({ readings }) => whole(readings?.gpuBufferMiB?.value) },
  { title: 'textures', of: ({ readings }) => whole(readings?.gpuTextures?.value) },
  { title: 'MiB', of: ({ readings }) => whole(readings?.gpuTextureMiB?.value) },
  { title: 'bind groups', of: ({ readings }) => whole(readings?.gpuBindGroups?.value) },
  { title: 'pipelines', of: ({ readings }) => whole(readings?.gpuPipelines?.value) }
]

/** Numbers end their column; the first one is text, and so is every one from `text` on. */
export function table(rows: string[][], text = Infinity): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)))
  return rows.map((row) => `  ${row.map((cell, column) => (column === 0 || column >= text - 1 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join('  ')}`.trimEnd())
}

/** The titles, then a row for each phase. */
export function phaseRows(phases: readonly Phase[], columns: readonly Column[] = COLUMNS): string[][] {
  return [columns.map(({ title }) => title), ...phases.map((phase) => columns.map(({ of }) => of(phase)))]
}

export interface Visits {
  place: string
  measure: 'engine' | 'page'
  /** MiB at each visit. */
  values: (number | null)[]
  growth: Growth | undefined
}

/** The memory of each phase the run held in more than once, from visit to visit. */
export function visitsOf(phases: readonly Phase[]): Visits[] {
  const found: Visits[] = []
  for (const name of new Set(phases.filter(({ heldMs, error }) => heldMs && !error).map((phase) => phase.name))) {
    const visits = phases.filter((phase) => phase.name === name && !phase.error)
    if (visits.length < 2) continue
    for (const [key, measure] of [['engineMiB', 'engine'], ['rendererMiB', 'page']] as const) {
      const values = visits.map(({ readings }) => readings?.[key]?.value ?? null)
      found.push({ place: name, measure, values, growth: growth(values) })
    }
  }
  return found
}

export function growthLines(phases: readonly Phase[]): string[] {
  return visitsOf(phases).flatMap(({ place, measure, values, growth: grown }) =>
    grown ? [`  ${place}, ${measure}: ${values.map(whole).join(' → ')} MiB; after ${WARMUP_VISITS} visits ${signed(grown.total)} over ${grown.visits}, ${signed(grown.perVisit)} a visit`] : []
  )
}

export function summary(record: RunRecord): string[] {
  const { phases, settings, load, invalid, notes } = record
  const lines = table(phaseRows(phases))
  if (phases.some(({ readings }) => readings && 'gpuBuffers' in readings)) lines.push('', 'Held on the GPU as each phase ended:', ...table(phaseRows(phases, GPU_COLUMNS)))
  const grown = growthLines(phases)
  if (grown.length > 0) lines.push('', 'Memory from visit to visit:', ...grown)
  const sum = (key: string): number => phases.reduce((total, { readings }) => total + (readings?.[key]?.value ?? 0), 0)
  lines.push('')
  if (sum('sceneFiles') > 0) lines.push(`${sum('sceneFilesConverted')} of ${sum('sceneFiles')} scene files came converted.`)
  const hiccup = phases.map(({ readings }) => readings?.hiccupMs?.value).find((ms) => ms != null)
  if (hiccup != null) lines.push(`A hiccup is a frame that took ${hiccup} ms or more.`)
  if (!phases.some(({ readings }) => readings?.frameP50Ms?.value != null)) lines.push('No frame times: they need a phase of 30 s or more.')
  for (const note of notes) lines.push(`Not read: ${note}.`)
  lines.push(`Drawn at ${settings.view.width}x${settings.view.height}, pixel ratio ${settings.view.pixelRatio}${settings.headless ? ', without a window' : ''}, by ${settings.gpu}.`)
  if (load.before !== null) lines.push(`System load for each core: ${load.before} at the start, ${load.after} at the end.`)
  if (isCold(record)) lines.push('FIRST VISIT: a fifth of the files or more were downloaded, not cached. Run it again before you compare it.')
  for (const reason of invalid) lines.push(`NOT COMPARABLE: ${reason}.`)
  return lines
}

const percent = (share: number): string => `${Math.round(share * 100)} %`
/** Where the work ran, for one who has not read the engine. */
const WHERE: Record<Cause['place'], string> = { engine: 'engine', renderer: 'renderer', 'task pool': 'task pool', scene: 'scene', page: 'page', 'GPU process': 'GPU process', nobody: '-' }
/** With fewer slow frames than this in a phase, another run may have none. */
const FEW_SLOW = 3
/** Causes below this share are added up. */
const LEAST_SHARE = 0.02

const named = ({ what, waiting }: Pick<Cause, 'what' | 'waiting'>): string => `${shortName(what)}${waiting ? ' (waiting)' : ''}`

/** The cause, then the last functions inside it that hold most of its time. */
function causeText(cause: Cause): string {
  const { inside } = cause
  return [named(cause), ...(inside.length > 2 ? ['…'] : []), ...inside.slice(-2).map(shortName)].join(' > ')
}

function explainedPhaseLines({ name, frames, longestMs, slow, slowMs, causes, worst }: ExplainedPhase): string[] {
  if (frames === 0) return [`${name}: no frame was drawn`]
  if (slow === 0) return [`${name}: none of ${whole(frames)} frames took over ${SLOW_FRAME_MS} ms; the longest took ${whole(longestMs)}`]
  const shown = causes.filter(({ share }) => share >= LEAST_SHARE)
  const rest = causes.length - shown.length
  const left = causes.slice(shown.length).reduce((sum, { share }) => sum + share, 0)
  return [
    `${name}: ${whole(slow)} of ${whole(frames)} frames took over ${SLOW_FRAME_MS} ms, ${seconds(slowMs)} together`,
    ...table([
      ['  share', 'frames', 'where', 'what'],
      ...shown.map((cause) => [`  ${percent(cause.share)}`, whole(cause.frames), WHERE[cause.place], causeText(cause)]),
      ...(rest > 0 ? [[`  ${percent(left)}`, '', '', `${rest} smaller ones`]] : [])
    ], 3),
    '  The slowest:',
    ...worst.slice(0, 5).map(({ atMs, ms, causes: [first, second] }) => {
      const also = second && second.share >= 0.2 ? `, ${percent(second.share)} ${named(second)}` : ''
      return `    ${whole(ms)} ms, ${seconds(atMs)} in: ${percent(first!.share)} ${named(first!)}${also}`
    })
  ]
}

export function explainedLines({ phases, missing }: Explained, { client }: Pick<RunRecord, 'client'>): string[] {
  const lines = phases.flatMap((phase) => [...explainedPhaseLines(phase), ''])
  lines.push('Shares are of the slow frames together. Recording slows the client down, so its times say nothing about another run.')
  if (phases.some(({ frames, slow }) => frames > 0 && slow === 0)) lines.push('Where none was slow: a stall that comes only the first time needs a client that has not done it yet.')
  if (phases.some(({ slow }) => slow > 0 && slow < FEW_SLOW)) lines.push(`Fewer than ${FEW_SLOW} slow frames may not come again: repeat it before you conclude.`)
  if (client.optimized === false) lines.push('Players get an optimized build and this one is not: what is small here can be smaller there.')
  for (const part of missing) lines.push(`NOT RECORDED: ${part}. Hold for less time, or explain a shorter scenario.`)
  return lines
}
