import type { CSSProperties, ReactNode } from 'react'
import { cx } from '@/data/lib/creators/cx'
import creditsGlyph from '../../assets/icons/credits.svg'
import manaGlyph from '../../assets/icons/mana-matic.svg'
import styles from './CurrencyAmount.module.css'

export type Currency = 'credits' | 'mana'

const GLYPHS: Record<Currency, string> = { credits: creditsGlyph, mana: manaGlyph }

type Props = {
  currency: Currency
  children: ReactNode
  /** Styles the glyph, such as its size and margins. */
  markClassName?: string
}

/** An amount prefixed with its currency glyph — "Ⓒ 300" / "◈ 500". */
export function CurrencyAmount({ currency, children, markClassName }: Props) {
  return (
    <>
      <span
        className={cx(styles.mark, markClassName)}
        aria-hidden
        style={{ '--icon-url': `url("${GLYPHS[currency]}")` } as CSSProperties}
      />
      {children}
    </>
  )
}
