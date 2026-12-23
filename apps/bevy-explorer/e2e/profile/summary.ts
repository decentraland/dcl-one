// What a run's record says, in text.
import type { Phase } from '../driver/run-scenario.ts'
import { isCold, type RunRecord } from './record.ts'
import { growth, type Growth, WARMUP_VISITS } from './stats.ts'

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`
export const whole = (value: number | null | undefined): string => (value == null ? '-' : Math.round(value).toLocaleString('en-US'))
export const signed = (value: number): string => `${value < 0 ? '-' : '+'}${Math.abs(value).toFixed(1)}`

export function phaseLine({ name, durationMs, marks, error }: Phase): string {
  const moments = Object.entries(marks).map(([event, ms]) => `${event} ${seconds(ms)}`).join(', ')
  return `  ${name.padEnd(28)} ${seconds(durationMs).padStart(8)}${moments ? `   ${moments}` : ''}${error ? '   FAILED' : ''}`
}

const COLUMNS: { title: string; of(phase: Phase): string }[] = [
  { title: 'phase', of: ({ name, error }) => (error ? `${name} (failed)` : name) },
  { title: 'time', of: ({ durationMs }) => seconds(durationMs) },
  { title: 'engine MiB', of: ({ readings }) => whole(readings?.engineMiB?.value) },
  { title: 'peak', of: ({ readings }) => whole(readings?.engineMiB?.peak) },
  { title: 'page MiB', of: ({ readings }) => whole(readings?.rendererMiB?.value) },
  { title: 'GPU proc. MiB', of: ({ readings }) => whole(readings?.gpuProcessMiB?.value) },
  { title: 'entities', of: ({ readings }) => whole(readings?.entities?.value) },
  { title: 'players', of: ({ readings }) => whole(readings?.players?.value) },
  { title: 'frame p50/p95 ms', of: ({ readings }) => (readings?.frameP50Ms?.value == null ? '-' : `${readings.frameP50Ms.value.toFixed(1)} / ${readings.frameP95Ms?.value?.toFixed(1) ?? '-'}`) },
  { title: 'downloaded', of: ({ readings }) => whole(readings?.filesDownloaded?.value) }
]

function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)))
  return rows.map((row) => `  ${row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join('  ')}`.trimEnd())
}

/** The titles, then a row for each phase. */
export function phaseRows(phases: readonly Phase[]): string[][] {
  return [COLUMNS.map(({ title }) => title), ...phases.map((phase) => COLUMNS.map(({ of }) => of(phase)))]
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
  const grown = growthLines(phases)
  if (grown.length > 0) lines.push('', 'Memory from visit to visit:', ...grown)
  const sum = (key: string): number => phases.reduce((total, { readings }) => total + (readings?.[key]?.value ?? 0), 0)
  lines.push('')
  if (sum('sceneFiles') > 0) lines.push(`${sum('sceneFilesConverted')} of ${sum('sceneFiles')} scene files came converted.`)
  if (!phases.some(({ readings }) => readings?.frameP50Ms?.value != null)) lines.push('No frame times: they need a hold of 30 s or more.')
  for (const note of notes) lines.push(`Not read: ${note}.`)
  lines.push(`Drawn at ${settings.view.width}x${settings.view.height}, pixel ratio ${settings.view.pixelRatio}${settings.headless ? ', without a window' : ''}, by ${settings.gpu}.`)
  if (load.before !== null) lines.push(`System load for each core: ${load.before} at the start, ${load.after} at the end.`)
  if (isCold(record)) lines.push('FIRST VISIT: most files were downloaded, not cached. Run it again before you compare it.')
  for (const reason of invalid) lines.push(`NOT COMPARABLE: ${reason}.`)
  return lines
}
