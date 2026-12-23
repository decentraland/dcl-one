// Takes a run's readings phase by phase: a poll of the engine every second, and what is too heavy
// for that once, as the phase ends. It adds nothing to the page.
import type { Measure, Reading } from '../driver/run-scenario.ts'
import { median } from './stats.ts'

export type Readings = Record<string, number | null>

/** Something to measure. A probe that can't read a value gives `null` for it, never 0. */
export interface Probe {
  begin?(): Promise<void>
  /** Read every second. */
  sample?(): Promise<Readings>
  /** Read once, as the phase ends. */
  end?(): Promise<Readings>
}

interface Sample {
  /** Whether the phase's action was over. */
  held: boolean
  readings: Readings
}

export class PhaseMeasure implements Measure {
  readonly #probes: readonly Probe[]
  readonly #everyMs: number
  #samples: Sample[] = []
  #held = false
  #wake: (() => void) | undefined
  #polling: Promise<void> | undefined
  #polls = false

  constructor(probes: readonly Probe[], everyMs = 1000) {
    this.#probes = probes
    this.#everyMs = everyMs
  }

  async begin(): Promise<void> {
    this.#samples = []
    this.#held = false
    // what failed the phase before is not this one's
    await this.stop().catch(() => {})
    for (const probe of this.#probes) await probe.begin?.()
    this.#polls = true
    this.#polling = this.#poll()
    // a failed poll fails the phase that ends it, not the process
    this.#polling.catch(() => {})
  }

  hold(): void {
    this.#held = true
  }

  async end(): Promise<Record<string, Reading>> {
    await this.stop()
    await this.#sample(this.#samples)
    const out = summarize(this.#samples)
    for (const probe of this.#probes) {
      for (const [name, value] of Object.entries((await probe.end?.()) ?? {})) out[name] = { value, peak: value }
    }
    return out
  }

  taken(): Record<string, Reading> {
    return summarize(this.#samples.map(({ readings }) => ({ held: false, readings })))
  }

  async stop(): Promise<void> {
    this.#polls = false
    this.#wake?.()
    const polling = this.#polling
    this.#polling = undefined
    await polling
  }

  async #poll(): Promise<void> {
    const samples = this.#samples
    while (this.#polls) {
      await this.#sample(samples)
      if (!this.#polls) return
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.#everyMs)
        this.#wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  }

  async #sample(samples: Sample[]): Promise<void> {
    const held = this.#held
    const readings: Readings = {}
    for (const probe of this.#probes) Object.assign(readings, await probe.sample?.())
    samples.push({ held, readings })
  }
}

/** A phase settles at the median of the second half of its hold, or at its last reading when it did
 *  not hold. */
export function summarize(samples: readonly Sample[]): Record<string, Reading> {
  const out: Record<string, Reading> = {}
  for (const name of new Set(samples.flatMap(({ readings }) => Object.keys(readings)))) {
    const read = (from: typeof samples): number[] => from.flatMap(({ readings }) => readings[name] ?? [])
    const all = read(samples)
    const held = read(samples.filter((one) => one.held))
    const settled = held.length > 1 ? held.slice(Math.floor(held.length / 2)) : all.slice(-1)
    out[name] = { value: settled.length > 0 ? median(settled) : null, peak: all.length > 0 ? Math.max(...all) : null }
  }
  return out
}
