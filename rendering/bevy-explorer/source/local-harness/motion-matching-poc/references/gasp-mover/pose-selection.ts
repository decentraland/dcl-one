import {gaspSearch} from '../gasp-search.ts'
import {createPoseQuery, type PoseChannel, type PoseQueryFrame, type PoseVector} from './pose-query.ts'

type SearchIndex = Parameters<typeof gaspSearch>[0]
type SearchAsset = SearchIndex['assets'][number] & {
  sourceIndex: number
  loop: boolean
  realTimeFactor?: number
  blendParameters?: PoseVector
}

export type PoseBank = {
  index: SearchIndex & {
    database: string
    schema: string
    channels: PoseChannel[]
    searchMode?: string
    assets: SearchAsset[]
  }
  data: Float32Array
  pca?: Float32Array
}

export type ChooserPlayerSettings = {
  startTime: number
  rate: number
  blendTime: number
  blendOption: string
  forceLoop: boolean
  mirror: boolean
  inertial: boolean
  forceBlend: boolean
  phaseTolerance: number
  blendProfile?: string
  curves?: readonly {name: string, value: number}[]
  tags?: readonly string[]
}

export type SelectableRow = {
  bank: string
  sourceIndex: number
  row: number
  settings: ChooserPlayerSettings
}

export type PoseSelection = {
  bank: string
  row: number
  pose: number
  path: string
  phaseSeconds: number
  cost: number
  loop: boolean
  blendParameters: PoseVector
  settings: ChooserPlayerSettings
}

export type PoseSelectionRequest = {
  rows: readonly SelectableRow[]
  worldBone: PoseQueryFrame['worldBone']
  curveAt?: PoseQueryFrame['curveAt']
}

const ZERO: PoseVector = [0, 0, 0]

export function createPoseSelection(banks: readonly PoseBank[]) {
  const state = new Map(banks.map(bank => [bank.index.database, makeBank(bank)]))
  const groups = new Map<string, SelectableRow[]>()

  function choose({rows, worldBone, curveAt}: PoseSelectionRequest): PoseSelection | undefined {
    groups.clear()
    let best: PoseSelection | undefined
    for (const row of rows) {
      if (!state.has(row.bank)) throw new Error('Missing GASP Mover PoseSearch database ' + row.bank)
      let group = groups.get(row.bank)
      if (!group) groups.set(row.bank, group = [])
      group.push(row)
    }
    // The stock Blueprint supplies a pose history and eligible source assets on each state entry.
    // Its regular Blend Stack does not send its playing asset to the Chooser Pose Match column.
    for (const [path, eligible] of groups) {
      const bank = state.get(path)!
      const query = bank.query({worldBone, curveAt})
      const match = bank.searchEligible(query, eligible)
      if (!match || (best && match.cost >= best.cost)) continue
      const {pose, row, cost, asset} = match
      const phaseSeconds = bank.matcher.source(pose).time
      best = {bank: row.bank, row: row.row, pose, path: asset.path, phaseSeconds, cost,
        loop: row.settings.forceLoop || asset.loop, blendParameters: asset.blendParameters ?? ZERO,
        settings: {...row.settings, startTime: phaseSeconds / (asset.realTimeFactor ?? 1),
          mirror: asset.mirrored, forceBlend: true}}
    }
    return best
  }

  return {choose}
}

function makeBank({index, data}: PoseBank) {
  const {cardinality} = index
  if (index.searchMode && index.searchMode !== 'BruteForce')
    throw new Error('Unexpected non-brute-force index for GASP Mover ' + index.database)
  const stride = cardinality + 3
  const matcher = gaspSearch(index, data)
  const query = createPoseQuery(cardinality, index.channels)
  const bySource = new Map<number, SearchAsset[]>()
  for (const asset of index.assets) {
    let rows = bySource.get(asset.sourceIndex)
    if (!rows) bySource.set(asset.sourceIndex, rows = [])
    rows.push(asset)
  }

  function searchEligible(vector: ArrayLike<number>, rows: readonly SelectableRow[]) {
    let pose = -1, cost = Infinity
    let bestRow: SelectableRow | undefined, bestAsset: SearchAsset | undefined
    for (const row of rows) {
      for (const asset of bySource.get(row.sourceIndex) ?? []) {
        const end = asset.first + asset.count
        for (let candidate = asset.first; candidate < end; candidate++) {
          if (data[cardinality + candidate * stride + cardinality + 2]) continue
          const next = matcher.score(vector, candidate)
          if (next < cost || next === cost && candidate < pose) {
            pose = candidate
            cost = next
            bestRow = row
            bestAsset = asset
          }
        }
      }
    }
    if (bestRow && bestAsset) return {pose, cost, row: bestRow, asset: bestAsset}
  }

  return {matcher, query, searchEligible}
}
