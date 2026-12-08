// The design system's price-range (product=web), shared by the Shop's filters: Min and Max (input-semi-transparent)
// either side of "to", over the range slider and the range's two ends. The caller owns the values, the slider's
// scale and when they apply. Without fields it is the slider and its ends alone (LAND's distance from a plaza).

import type { InputHTMLAttributes, KeyboardEvent, ReactNode } from 'react'

import { InputWebCreatorTools } from '../../components/InputWebCreatorTools/InputWebCreatorTools'
import { RangeSlider, type RangeSliderProps } from '../../components/RangeSlider/RangeSlider'
import styles from './ShopPriceRange.module.css'

type FieldProps = {
  /** The visible label over the field ("Min", "Max"). */
  label: string
  'aria-label': string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  /** For a caller that applies a typed bound on blur or Enter (LAND's). */
  onBlur?: () => void
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void
}

export type ShopPriceRangeProps = {
  /** The typed bounds over the slider. Without both, the slider stands alone, with no space over it. */
  min?: FieldProps
  max?: FieldProps
  /** The word between the fields ("to"). */
  to?: string
  /** `number` (whole amounts, the catalogue's Credits) or `text` with a decimal keypad (MANA). */
  inputType?: 'number' | 'text'
  inputMode?: InputHTMLAttributes<HTMLInputElement>['inputMode']
  /** Marks both fields invalid, for bounds the caller refuses. */
  invalid?: boolean
  slider: RangeSliderProps
  /** The range's two ends under the slider, each a currency mark and an amount. */
  ends: readonly [ReactNode, ReactNode]
}

export function ShopPriceRange({ min, max, to, inputType = 'number', inputMode = 'numeric', invalid, slider, ends }: ShopPriceRangeProps) {
  const field = (f: FieldProps) => (
    <InputWebCreatorTools
      className={styles.field}
      label={f.label}
      type={inputType}
      min={inputType === 'number' ? '0' : undefined}
      inputMode={inputMode}
      aria-label={f['aria-label']}
      aria-invalid={invalid || undefined}
      placeholder={f.placeholder ?? '0'}
      value={f.value}
      onChange={(e) => f.onChange(e.target.value)}
      onBlur={f.onBlur}
      onKeyDown={f.onKeyDown}
    />
  )
  return (
    <div className={styles.range}>
      {min && max ? (
        <div className={styles.inputs}>
          {field(min)}
          <span className={styles.to}>{to}</span>
          {field(max)}
        </div>
      ) : null}
      <div className={styles.slider} data-alone={!(min && max) || undefined}>
        <RangeSlider {...slider} />
        <div className={styles.ends}>
          <span>{ends[0]}</span>
          <span>{ends[1]}</span>
        </div>
      </div>
    </div>
  )
}
