// Two builds compared in pairs of launches. A launch gives one number, because its visits share
// caches. The order in a pair alternates, so what drifts over an hour falls on both.
import { message, RefusedError } from '../driver/run-scenario.ts'
import { differences, isCold, type RunRecord } from './record.ts'
import { median, medianInterval, type Interval } from './stats.ts'
import { signed, table, visitsOf } from './summary.ts'

export type Side = 'base' | 'change'
const ORDER: Record<Side, readonly Side[]> = { base: ['base', 'change'], change: ['change', 'base'] }

export interface Metric {
  /** What a launch's number is, in MiB. */
  what: string
  /** What a scenario must do to give one. */
  needs: string
  of(record: Pick<RunRecord, 'phases'>): number | undefined
}

const engineVisits = ({ phases }: Pick<RunRecord, 'phases'>): ReturnType<typeof visitsOf> => visitsOf(phases).filter(({ measure }) => measure === 'engine')

export const METRICS: Record<string, Metric> = {
  engineGrowth: {
    what: "the engine's memory gained a visit, once its caches are full",
    needs: 'five stays or more in every place: a tour with visits=5',
    of(record) {
      const grown = engineVisits(record).map(({ growth }) => growth?.perVisit)
      if (grown.length === 0 || !grown.every((value) => value !== undefined)) return undefined
      return grown.reduce((sum, value) => sum + value, 0) / grown.length
    }
  },
  engineLeft: {
    what: "the engine's memory left after the first trip away from a place and back",
    needs: 'two stays in one place with a trip between them: a tour with visits=1',
    of(record) {
      const [first, back] = engineVisits(record)[0]?.values ?? []
      return first == null || back == null ? undefined : back - first
    }
  }
}

export interface Launched {
  /** None when the client did not open. */
  record?: RunRecord
  /** Why the client did not open, or its scenario failed. */
  error?: unknown
}

export interface Pair {
  first: Side
  /** Each side's number; a launch that was not made has none. */
  values: Partial<Record<Side, number>>
  /** Why it does not count. */
  dropped: string[]
}

/** How many launches of a build were made, and how many of them failed by themselves. */
export type Launches = Record<Side, { made: number; failed: number }>

export interface Compared {
  metric: string
  pairs: Pair[]
  launches: Launches
  /** The change's number less the base's, over the pairs that count. */
  median?: number
  interval?: Interval
  verdict: 'more' | 'less' | 'none'
  /** Why it ended before it had its pairs. */
  ended?: string
}

/** A pair is replaced when it does not count, this often for each pair asked for. */
const REPLACED = 0.5

/** Run `count` pairs that count. `run` makes one launch, and gives undefined when the user ended it. */
export async function comparePairs(name: string, count: number, run: (side: Side, pair: number) => Promise<Launched | undefined>, onPair: (pair: Pair, index: number) => void = () => {}): Promise<Compared | undefined> {
  const metric = METRICS[name]!
  const pairs: Pair[] = []
  const builds: Partial<Record<Side, string>> = {}
  const launches: Launches = { base: { made: 0, failed: 0 }, change: { made: 0, failed: 0 } }
  let ended: string | undefined
  const counted = (): Pair[] => pairs.filter(({ dropped }) => dropped.length === 0)
  while (ended === undefined && counted().length < count) {
    if (pairs.length >= count + Math.ceil(count * REPLACED)) {
      ended = `${pairs.length - counted().length} pairs did not count`
      break
    }
    const first: Side = counted().length % 2 === 0 ? 'base' : 'change'
    const pair: Pair = { first, values: {}, dropped: [] }
    const records: Partial<Record<Side, RunRecord>> = {}
    for (const side of ORDER[first]) {
      const launched = await run(side, pairs.length + 1)
      if (!launched) return undefined
      const { record, error } = launched
      launches[side].made++
      if (error instanceof RefusedError) ended = 'dcl.dev refused a file'
      else if (error !== undefined) launches[side].failed++
      if (record) {
        records[side] = record
        const build = `${record.client.version} ${record.client.engine}`
        builds[side] ??= build
        if (builds[side] !== build) throw new Error(`the ${side}'s folder got another build while it was compared`)
      }
      pair.dropped.push(...(record ? unusable(record) : [`it did not open: ${message(error)}`]).map((why) => `${side}: ${why}`))
      const value = record && metric.of(record)
      if (value !== undefined) pair.values[side] = value
      else if (pair.dropped.length === 0) {
        // every other launch would lack it too
        if (pairs.length === 0) throw new Error(`the ${side}'s first launch gave no ${name}. The scenario needs ${metric.needs}`)
        pair.dropped.push(`${side}: it gave no ${name}`)
      }
      // the other launch could not make it count
      if (pair.dropped.length > 0) break
    }
    if (records.base && records.change) pair.dropped.push(...mismatches(records.base, records.change))
    pairs.push(pair)
    onPair(pair, pairs.length)
  }
  return judge(name, pairs, launches, ended)
}

/** Why a launch can't be set beside another, whatever its number. */
function unusable(record: RunRecord): string[] {
  return [...(record.error === undefined ? [] : [`it failed: ${record.error}`]), ...record.invalid, ...(isCold(record) ? ['a fifth of its files or more were downloaded, not cached'] : [])]
}

/** What differs between the two launches of a pair, beside the build. */
function mismatches(base: RunRecord, change: RunRecord): string[] {
  const scenes = new Map(base.phases.flatMap(({ name, scene }) => (scene ? [[name, scene] as const] : [])))
  const moved = change.phases.filter(({ name, scene }) => scene && scenes.has(name) && scenes.get(name) !== scene).map(({ name }) => name.replace(/^(enter|to) /, ''))
  return [...differences([base, change]), ...[...new Set(moved)].map((place) => `the scene at ${place} was deployed again between the two`)]
}

export function judge(metric: string, pairs: Pair[], launches: Launches, ended?: string): Compared {
  const found = pairs.flatMap(({ values, dropped }) => (dropped.length === 0 ? [values.change! - values.base!] : []))
  const interval = medianInterval(found)
  return {
    metric,
    pairs,
    launches,
    ...(found.length > 0 ? { median: median(found) } : {}),
    ...(interval ? { interval } : {}),
    verdict: !interval || (interval.low <= 0 && interval.high >= 0) ? 'none' : interval.low > 0 ? 'more' : 'less',
    ...(ended === undefined ? {} : { ended })
  }
}

export function pairLine({ values, first, dropped }: Pair, index: number): string {
  const { base, change } = values
  const row = `  pair ${index}: base ${base === undefined ? '-' : base.toFixed(1)}, change ${change === undefined ? '-' : change.toFixed(1)}`
  return dropped.length > 0 ? `${row}, does not count: ${dropped.join('; ')}` : `${row}, difference ${signed(change! - base!)} (${first} first)`
}

export function comparedLines({ metric, pairs, launches: { base, change }, median: middle, interval, verdict, ended }: Compared): string[] {
  const counted = pairs.filter(({ dropped }) => dropped.length === 0)
  const cell = (value: number | undefined, text: (value: number) => string): string => (value === undefined ? '-' : text(value))
  const fixed = (value: number): string => value.toFixed(1)
  const lines = [
    `${metric}: ${METRICS[metric]!.what}, in MiB`,
    ...table(
      [
        ['pair', 'base', 'change', 'difference', 'first'],
        ...pairs.map(({ first, values: { base, change }, dropped }, index) => [String(index + 1), cell(base, fixed), cell(change, fixed), dropped.length > 0 ? 'not counted' : signed(change! - base!), first])
      ],
      5
    ),
    ''
  ]
  // the launches that failed gave no number, so the verdict knows nothing of them
  if (change.failed > base.failed) lines.push(`THE CHANGE FAILS MORE: ${change.failed} of its ${change.made} launches failed, and ${base.failed} of the base's ${base.made}. Find out why before you read the rest.`)
  const range = interval && `${signed(interval.low)} to ${signed(interval.high)} MiB (${(interval.confidence * 100).toFixed(0)} % interval)`
  if (verdict !== 'none') lines.push(`${verdict.toUpperCase()} with the change: ${signed(middle!)} MiB, ${range}.`)
  else if (interval) lines.push(`NO VERDICT: ${signed(middle!)} MiB, ${range}. It includes zero, so the pairs can't tell the builds apart. A difference of that size can still be there.`)
  else lines.push(`NO VERDICT: a verdict takes six pairs that count, and there ${counted.length === 1 ? 'is' : 'are'} ${counted.length}.`)
  if (ended !== undefined) lines.push(`It ended early: ${ended}.`)
  const dropped = pairs.length - counted.length
  if (dropped > 0) lines.push(`${dropped} of ${pairs.length} pairs did not count:`, ...pairs.flatMap((pair, index) => pair.dropped.map((why) => `  pair ${index + 1}, ${why}`)))
  return lines
}
