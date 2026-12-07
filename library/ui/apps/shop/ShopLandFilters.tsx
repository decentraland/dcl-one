// Figma `shop-filters` on the LAND browse (Land list · aviso MANA): filter-land-type, filter-status, filter-price,
// filter-estate-size and filter-location, each a filter-section, stacked as on the Collectibles page.

import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactNode } from 'react'

import {
  LAND_PRICE_SLIDER_MAX,
  LAND_PRICE_SLIDER_STEPS,
  landPriceToSliderPos,
  landSliderPosToPrice
} from '../../../shop/land/priceSlider'

import { CheckboxLabel } from '../../components/CheckboxLabel/CheckboxLabel'
import { InputWebCreatorTools } from '../../components/InputWebCreatorTools/InputWebCreatorTools'
import { RangeSlider } from '../../components/RangeSlider/RangeSlider'
import { Switch } from '../../components/Switch/Switch'
import { GeneralMana, GeneralMapPin } from '../../foundations/icons/general'
import { ShopFilterSection } from './ShopCategoryFilter'
import styles from './ShopCatalogueFilters.module.css'
import landStyles from './ShopLandFilters.module.css'

/** What LAND to list by its orders: `unlisted` is LAND with no open sale order. */
export type ShopLandStatus = 'all' | 'sale' | 'rent' | 'unlisted'
/** `land` is parcels and estates alike. */
export type ShopLandCategory = 'land' | 'parcel' | 'estate'

/** The filters this panel edits; the page's own filter state may carry more (sort, search, page). */
export type ShopLandFilterValues = {
  status: ShopLandStatus
  category: ShopLandCategory
  /** MANA, as typed. */
  minPrice: string
  maxPrice: string
  minEstateSize: string
  maxEstateSize: string
  adjacentToRoad: boolean
  minDistanceToPlaza: string
  maxDistanceToPlaza: string
  rentalDays: number[]
}

export const LAND_STATUS_LABEL: Record<ShopLandStatus, string> = {
  all: 'All',
  sale: 'On Sale',
  rent: 'For Rent',
  unlisted: 'Not for Sale'
}

const STATUSES: readonly ShopLandStatus[] = ['all', 'sale', 'rent', 'unlisted']

/** The plaza distances the Near a plaza slider spans, in parcels (upstream LocationFilter's 1 to 10). */
export const PLAZA_DISTANCE_MIN = 1
export const PLAZA_DISTANCE_MAX = 10

type RangeKey = 'minPrice' | 'maxPrice' | 'minEstateSize' | 'maxEstateSize'

export type ShopLandFiltersProps = {
  filters: ShopLandFilterValues
  /** A change to commit: the page writes it to the URL and reads the list again. */
  onChange: (patch: Partial<ShopLandFilterValues>) => void
  /** The rental periods to offer while For Rent is picked, as days and their label. */
  rentalPeriods: readonly { days: number; label: string }[]
}

/** The amounts the LAND URL keeps: a MANA price (`12`, `0.5`, `.5`) and an estate size (`12`, `12.5`). */
const MANA_AMOUNT = /^(\d+(\.\d*)?|\.\d+)$/
const WHOLE_OR_DECIMAL = /^\d+(\.\d+)?$/

/** How long the handles rest before a slider commits: a run of arrow presses reads the list (and adds history) once. */
export const SLIDER_SETTLE_MS = 400

/** A slider's pending commit: `schedule` runs the latest after `SLIDER_SETTLE_MS`, `cancel` drops it (the handle
 * moves again), `flush` runs it now (another filter changes first). Nothing runs after unmount. */
type Settle = { schedule: (run: () => void) => void; cancel: () => void; flush: () => void }

function useSettle(): Settle {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<(() => void) | null>(null)
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    []
  )
  return useMemo(() => {
    const stop = () => {
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
    }
    const run = () => {
      stop()
      const commit = pending.current
      pending.current = null
      commit?.()
    }
    return {
      schedule(commit) {
        stop()
        pending.current = commit
        timer.current = setTimeout(run, SLIDER_SETTLE_MS)
      },
      cancel() {
        stop()
        pending.current = null
      },
      flush: run
    }
  }, [])
}

/** A non-negative decimal as an integer of 10^-18 units, so two amounts compare at the query's precision. */
function scaled(v: string): bigint | null {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(v.trim())
  if (!m || (!m[1] && !m[2])) return null
  return BigInt(m[1] || '0') * 10n ** 18n + BigInt(((m[2] ?? '') + '0'.repeat(18)).slice(0, 18))
}

const amount = (v: string) => {
  const n = Number(v)
  return v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : null
}

export function ShopLandFilters({ filters, onChange: commitNow, rentalPeriods }: ShopLandFiltersProps) {
  const priceSettle = useSettle()
  const plazaSettle = useSettle()
  // Any other change lands after a slider's pending commit, so the later action wins and nothing is undone.
  const onChange = (patch: Partial<ShopLandFilterValues>) => {
    priceSettle.flush()
    plazaSettle.flush()
    commitNow(patch)
  }
  const [open, setOpen] = useState({ type: true, status: true, price: true, period: true, size: true, location: true })
  const toggle = (key: keyof typeof open) => () => setOpen((o) => ({ ...o, [key]: !o[key] }))

  // A typed bound waits for Enter or for the field to lose focus, so each keystroke does not read the list again.
  const [draft, setDraft] = useState(filters)
  const key = JSON.stringify([filters.minPrice, filters.maxPrice, filters.minEstateSize, filters.maxEstateSize])
  // Only a new committed bound (a URL change, a cleared chip) replaces what is being typed.
  useEffect(() => setDraft(filters), [key])
  // A bound the URL would drop (a negative or malformed amount), or one past the other bound, is not sent: the field
  // shows the committed one again. The fields are text, so a malformed amount reaches this check as typed.
  const commitField = (name: RangeKey) => {
    const typed = draft[name].trim()
    if (typed === filters[name]) return
    const price = name === 'minPrice' || name === 'maxPrice'
    const other = { minPrice: 'maxPrice', maxPrice: 'minPrice', minEstateSize: 'maxEstateSize', maxEstateSize: 'minEstateSize' }[name] as RangeKey
    const lowSide = name === 'minPrice' || name === 'minEstateSize'
    const bound = scaled(filters[other])
    const mine = typed === '' ? null : scaled(typed)
    const inverted = mine !== null && bound !== null && (lowSide ? mine > bound : mine < bound)
    if ((typed !== '' && !(price ? MANA_AMOUNT : WHOLE_OR_DECIMAL).test(typed)) || inverted) {
      setDraft((d) => ({ ...d, [name]: filters[name] }))
      return
    }
    onChange({ [name]: typed })
  }
  const field = (name: RangeKey) => ({
    value: draft[name],
    onChange: (e: ChangeEvent<HTMLInputElement>) => setDraft((d) => ({ ...d, [name]: e.target.value })),
    onBlur: () => commitField(name),
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => e.key === 'Enter' && commitField(name)
  })

  const pickType = (type: Exclude<ShopLandCategory, 'land'>, on: boolean) => onChange({ category: on ? type : 'land' })
  const rent = filters.status === 'rent'
  const nearPlaza = !!(filters.minDistanceToPlaza || filters.maxDistanceToPlaza)

  return (
    <div className={styles.filters} data-testid="land-filters">
      <ShopFilterSection title="Land Type" open={open.type} onToggle={toggle('type')} testId="land-filter-type">
        {/* Upstream's Land / Parcels / Estates: at most one ticked, none means both. */}
        <div className={landStyles.options}>
          <CheckboxLabel label="Parcels" checked={filters.category === 'parcel'} onCheckedChange={(on) => pickType('parcel', on)} />
          <CheckboxLabel label="Estates" checked={filters.category === 'estate'} onCheckedChange={(on) => pickType('estate', on)} />
        </div>
      </ShopFilterSection>
      <hr className={styles.filter_divider} />

      <ShopFilterSection title="Status" open={open.status} onToggle={toggle('status')} testId="land-filter-status">
        <StatusRadios value={filters.status} onChange={(status) => onChange({ status })} />
      </ShopFilterSection>
      <hr className={styles.filter_divider} />

      {filters.status === 'unlisted' ? null : (
        <>
          <ShopFilterSection title={rent ? 'Price per day' : 'Price'} open={open.price} onToggle={toggle('price')} testId="land-filter-price">
            <PriceRange
              min={filters.minPrice}
              max={filters.maxPrice}
              inputs={
                <div className={styles.filter_prices}>
                  <InputWebCreatorTools className={styles.filter_price_field} label="Min" type="text" inputMode="decimal" aria-label="Min price in MANA" placeholder="0" {...field('minPrice')} />
                  <span className={styles.filter_to}>to</span>
                  <InputWebCreatorTools className={styles.filter_price_field} label="Max" type="text" inputMode="decimal" aria-label="Max price in MANA" placeholder={LAND_PRICE_SLIDER_MAX.toLocaleString('en-US')} {...field('maxPrice')} />
                </div>
              }
              settle={priceSettle}
              onCommit={commitNow}
            />
          </ShopFilterSection>
          <hr className={styles.filter_divider} />
        </>
      )}

      {rent ? (
        <>
          <ShopFilterSection title="Rental period" open={open.period} onToggle={toggle('period')} testId="land-filter-period">
            <div className={landStyles.options}>
              {rentalPeriods.map(({ days, label }) => {
                const on = filters.rentalDays.includes(days)
                return (
                  <CheckboxLabel
                    key={days}
                    label={label}
                    checked={on}
                    onCheckedChange={() => onChange({ rentalDays: on ? filters.rentalDays.filter((d) => d !== days) : [...filters.rentalDays, days].sort((a, b) => a - b) })}
                  />
                )
              })}
            </div>
          </ShopFilterSection>
          <hr className={styles.filter_divider} />
        </>
      ) : null}

      {filters.category === 'parcel' ? null : (
        <>
          <ShopFilterSection title="Estate size" open={open.size} onToggle={toggle('size')} testId="land-filter-size">
            <div className={landStyles.sizes}>
              <InputWebCreatorTools className={styles.filter_price_field} label="Min (parcels)" type="text" inputMode="decimal" aria-label="Min estate size in parcels" placeholder="0" {...field('minEstateSize')} />
              <InputWebCreatorTools className={styles.filter_price_field} label="Max (parcels)" type="text" inputMode="decimal" aria-label="Max estate size in parcels" placeholder="1000" {...field('maxEstateSize')} />
            </div>
          </ShopFilterSection>
          <hr className={styles.filter_divider} />
        </>
      )}

      <ShopFilterSection title="Location" open={open.location} onToggle={toggle('location')} testId="land-filter-location">
        <div className={landStyles.location}>
          <Switch className={landStyles.switch} label="Adjacent to road" checked={filters.adjacentToRoad} onCheckedChange={(adjacentToRoad) => onChange({ adjacentToRoad })} />
          <Switch
            className={landStyles.switch}
            label="Near a plaza"
            checked={nearPlaza}
            onCheckedChange={(on) =>
              onChange(on ? { minDistanceToPlaza: String(PLAZA_DISTANCE_MIN), maxDistanceToPlaza: String(PLAZA_DISTANCE_MAX) } : { minDistanceToPlaza: '', maxDistanceToPlaza: '' })
            }
          />
          {nearPlaza ? <PlazaDistance min={filters.minDistanceToPlaza} max={filters.maxDistanceToPlaza} settle={plazaSettle} onCommit={commitNow} /> : null}
        </div>
      </ShopFilterSection>
    </div>
  )
}

function StatusRadios({ value, onChange }: { value: ShopLandStatus; onChange: (status: ShopLandStatus) => void }) {
  const name = useId()
  return (
    <div role="radiogroup" aria-label="Status">
      {STATUSES.map((s) => (
        <label key={s} className={styles.filter_radio}>
          <input type="radio" name={name} checked={value === s} onChange={() => onChange(s)} />
          <span>{LAND_STATUS_LABEL[s]}</span>
        </label>
      ))}
    </div>
  )
}

/**
 * Figma's price-range: the typed bounds over a 0 to 4,000,000 MANA slider, which commits on release. A move keeps
 * the handle's position, and the release sends only the bound that moved: the other keeps its exact typed amount.
 * A handle at an end is no bound.
 */
function PriceRange({
  min,
  max,
  inputs,
  settle,
  onCommit
}: {
  min: string
  max: string
  inputs: ReactNode
  settle: Settle
  onCommit: (patch: { minPrice?: string; maxPrice?: string }) => void
}) {
  const committedLow = landPriceToSliderPos(amount(min) ?? 0)
  const committedHigh = landPriceToSliderPos(amount(max) ?? LAND_PRICE_SLIDER_MAX)
  const [drag, setDrag] = useState<{ low?: number; high?: number }>({})
  const lowPos = drag.low ?? committedLow
  const highPos = drag.high ?? committedHigh
  // A bound nobody moved shows its own amount, which may sit between two steps of the ladder.
  let low = drag.low !== undefined ? landSliderPosToPrice(drag.low) : (amount(min) ?? 0)
  let high = drag.high !== undefined ? landSliderPosToPrice(drag.high) : (amount(max) ?? LAND_PRICE_SLIDER_MAX)
  // What a release sends: a moved handle's step, or a bound's own text (a decimal `Number` would round).
  let lowText = drag.low !== undefined ? String(low) : min.trim()
  let highText = drag.high !== undefined ? String(high) : max.trim()
  // Handles that meet share one step, which stands for both amounts: the one that moved takes the other's exact
  // amount, its typed text included, so a 2,400.5 maximum and a minimum dragged onto it never send 2,500 to 2,400.5.
  if (lowPos >= highPos) {
    if (drag.high !== undefined && drag.low === undefined) {
      high = low
      highText = lowText || String(low)
    } else if (drag.low !== undefined) {
      low = high
      lowText = highText || String(high)
    }
  }
  const commit = () => {
    if (drag.low === undefined && drag.high === undefined) return
    const patch: { minPrice?: string; maxPrice?: string } = {}
    if (drag.low !== undefined) patch.minPrice = low > 0 ? lowText : ''
    if (drag.high !== undefined) patch.maxPrice = high < LAND_PRICE_SLIDER_MAX ? highText : ''
    settle.schedule(() => {
      setDrag({})
      onCommit(patch)
    })
  }
  return (
    <>
      {inputs}
      <div className={styles.filter_slider}>
        <RangeSlider
          low={lowPos}
          high={highPos}
          max={LAND_PRICE_SLIDER_STEPS}
          lowLabel="Minimum price"
          highLabel="Maximum price"
          lowValueText={`${low.toLocaleString('en-US')} MANA`}
          highValueText={`${high.toLocaleString('en-US')} MANA`}
          // A handle moving again drops the pending commit: the next release sends everything moved since.
          onChange={(handle, position) => {
            settle.cancel()
            setDrag((d) => (handle === 'low' ? { ...d, low: position } : { ...d, high: position }))
          }}
          onCommit={commit}
        />
        <div className={styles.filter_range}>
          <span>
            <GeneralMana size={16} aria-hidden="true" />
            {low.toLocaleString('en-US')}
          </span>
          <span>
            <GeneralMana size={16} aria-hidden="true" />
            {high.toLocaleString('en-US')}
          </span>
        </div>
      </div>
    </>
  )
}

/** Figma filter-location's "Distance from a plaza (in parcels)": a slider over the plaza distances, committing on release. */
function PlazaDistance({
  min,
  max,
  settle,
  onCommit
}: {
  min: string
  max: string
  settle: Settle
  onCommit: (patch: { minDistanceToPlaza?: string; maxDistanceToPlaza?: string }) => void
}) {
  const committedMin = amount(min) ?? PLAZA_DISTANCE_MIN
  const committedMax = amount(max) ?? PLAZA_DISTANCE_MAX
  const [drag, setDrag] = useState<{ min?: number; max?: number }>({})
  const low = drag.min ?? committedMin
  const high = drag.max ?? committedMax
  const labelId = useId()
  return (
    <div className={landStyles.distance} role="group" aria-labelledby={labelId}>
      <span id={labelId} className={landStyles.distanceLabel}>
        Distance from a plaza (in parcels)
      </span>
      <div className={styles.filter_slider}>
        <RangeSlider
          low={low}
          high={high}
          min={PLAZA_DISTANCE_MIN}
          max={PLAZA_DISTANCE_MAX}
          lowLabel="Minimum distance from a plaza"
          highLabel="Maximum distance from a plaza"
          lowValueText={`${low} parcels`}
          highValueText={`${high} parcels`}
          onChange={(handle, value) => {
            settle.cancel()
            setDrag((d) => (handle === 'low' ? { ...d, min: value } : { ...d, max: value }))
          }}
          // Only the bound that moved: a link with just a maximum gains no minimum.
          onCommit={() => {
            if (drag.min === undefined && drag.max === undefined) return
            const patch = {
              ...(drag.min !== undefined ? { minDistanceToPlaza: String(drag.min) } : {}),
              ...(drag.max !== undefined ? { maxDistanceToPlaza: String(drag.max) } : {})
            }
            settle.schedule(() => {
              setDrag({})
              onCommit(patch)
            })
          }}
        />
        <div className={styles.filter_range}>
          <span>
            <GeneralMapPin size={16} aria-hidden="true" />
            {low}
          </span>
          <span>
            <GeneralMapPin size={16} aria-hidden="true" />
            {high}
          </span>
        </div>
      </div>
    </div>
  )
}
