import {createPoseSelection, type ChooserPlayerSettings, type PoseBank, type PoseSelection,
  type PoseSelectionRequest, type SelectableRow} from './pose-selection.ts'
import type {PoseVector} from './pose-query.ts'

export type ChooserValue = string | number | boolean
export type ChooserContext = Readonly<Record<string, ChooserValue>>
export type ChooserFilter = {
  key: string
  traceKey: string
  type: 'enum' | 'bits' | 'name'
  cells: ({value: string | number, comparison: 'MatchEqual' | 'MatchNotEqual' | 'MatchAny'})[]
} | {
  key: string
  traceKey: string
  type: 'boolean'
  cells: ('MatchFalse' | 'MatchTrue' | 'MatchAny')[]
} | {
  key: string
  traceKey: string
  type: 'range'
  cells: {min: number | null, max: number | null}[]
  wrap?: [number, number]
}

export type ChooserRow = {
  disabled?: boolean
  path?: string
  nested?: string
  bank?: string
  sourceIndex?: number
  settings?: Partial<ChooserPlayerSettings>
}

export type ChooserTable = {
  path: string
  filters: readonly ChooserFilter[]
  rows: readonly ChooserRow[]
  fallback?: ChooserRow
  weightedRandom?: readonly number[]
}

export type GaspMoverChooserData = {
  root: string
  tables: ChooserTable[]
}

type ChooserRequest = Omit<PoseSelectionRequest, 'rows'> & {
  context: ChooserContext
  random?: () => number
}

export type ChooserSelection = Omit<PoseSelection, 'bank' | 'pose' | 'cost'> & {
  table: string
  bank?: string
  pose?: number
  cost?: number
}

const DEFAULTS: ChooserPlayerSettings = {
  startTime: 0, rate: 1, blendTime: .3, blendOption: 'QuadraticInOut',
  forceLoop: false, mirror: false, inertial: false, forceBlend: false, phaseTolerance: .1
}
const ZERO: PoseVector = [0, 0, 0]

export function eligibleChooserRows(table: ChooserTable, context: ChooserContext) {
  const rows: number[] = []
  for (const [index, row] of table.rows.entries()) {
    if (row.disabled || (!row.path && !row.nested)) continue
    if (table.filters.every(filter => passesFilter(filter, index, context[filter.key]))) rows.push(index)
  }
  return rows
}

function passesFilter(filter: ChooserFilter, row: number, value: ChooserValue | undefined) {
  // Unreal treats an unavailable binding as pass-through.
  if (value === undefined) return true
  if (filter.type === 'boolean') {
    const cell = filter.cells[row]
    return cell === 'MatchAny' || (cell !== undefined && (cell === 'MatchTrue') === value)
  }
  if (filter.type === 'range') {
    const cell = filter.cells[row]
    if (!cell || typeof value !== 'number') return false
    let sample = value
    if (filter.wrap) {
      const [min, max] = filter.wrap
      const range = max - min
      if (sample < min) sample += range * Math.ceil((min - sample) / range)
      else if (sample > max) sample -= range * Math.ceil((sample - max) / range)
    }
    const afterMin = cell.min === null || sample >= cell.min
    const beforeMax = cell.max === null || sample <= cell.max
    return filter.wrap && cell.min !== null && cell.max !== null && cell.min > cell.max
      ? afterMin || beforeMax : afterMin && beforeMax
  }
  const cell = filter.cells[row]
  if (!cell) return false
  if (filter.type === 'bits') return cell.value === 0 || (Number(cell.value) & (1 << Number(value))) !== 0
  return cell.comparison === 'MatchAny' ||
    (cell.comparison === 'MatchNotEqual') !== (filter.type === 'name'
      ? String(value).toLowerCase() === String(cell.value).toLowerCase() : value === cell.value)
}

export function createGaspMoverChooser(data: GaspMoverChooserData, banks: readonly PoseBank[]) {
  const selection = createPoseSelection(banks)
  const tables = new Map(data.tables.map(table => [table.path, table]))
  const assets = new Map<string, {loop: boolean}>()
  for (const {index} of banks) {
    for (const asset of index.assets) if (!assets.has(asset.path)) assets.set(asset.path, asset)
  }

  function choose(args: ChooserRequest, root = data.root): ChooserSelection | undefined {
    function evaluate(path: string): ChooserSelection | undefined {
      const table = tables.get(path)
      if (!table) throw new Error('Missing GASP Mover Chooser table ' + path)
      const eligible = eligibleChooserRows(table, args.context)
      if (table.weightedRandom && eligible.length > 1 && args.random) {
        const total = eligible.reduce((sum, index) => sum + (table.weightedRandom![index] ?? 0), 0)
        let weight = args.random() * total
        const choice = eligible.findIndex(index => (weight -= table.weightedRandom![index] ?? 0) <= 0)
        if (choice > 0) eligible.unshift(...eligible.splice(choice, 1))
      }

      const searchRows: SelectableRow[] = []
      for (const row of eligible) {
        const cell = table.rows[row]
        if (cell.bank && cell.sourceIndex !== undefined)
          searchRows.push({bank: cell.bank, sourceIndex: cell.sourceIndex, row, settings: {...DEFAULTS, ...cell.settings}})
      }
      const selected = searchRows.length ? selectRows(table, searchRows) : undefined
      if (selected) return selected

      for (const row of eligible) {
        const cell = table.rows[row]
        if (cell.bank) continue
        const result = evaluateCell(table, cell, row)
        if (result) return result
      }
      return table.fallback && evaluateCell(table, table.fallback, -2)
    }

    function evaluateCell(table: ChooserTable, cell: ChooserRow, row: number): ChooserSelection | undefined {
      if (cell.nested) return evaluate(cell.nested)
      if (!cell.path) return
      const settings = {...DEFAULTS, ...cell.settings}
      if (cell.bank && cell.sourceIndex !== undefined) {
        return selectRows(table, [{bank: cell.bank, sourceIndex: cell.sourceIndex, row, settings}])
      }
      return {table: table.path, row, path: cell.path, phaseSeconds: settings.startTime,
        loop: settings.forceLoop || (assets.get(cell.path)?.loop ?? false),
        blendParameters: ZERO, settings}
    }
    function selectRows(table: ChooserTable, rows: SelectableRow[]) {
      const result = selection.choose({...args, rows})
      return result && {...result, table: table.path}
    }
    return evaluate(root)
  }

  return {choose}
}
