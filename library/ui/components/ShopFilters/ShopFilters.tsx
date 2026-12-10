import { useId, type ReactNode } from 'react'
import { GeneralDownArrow } from '../../foundations/icons/general'
import { Button } from '../Button/Button'
import { Modal, type ModalProps } from '../Modal/Modal'
import { Switch } from '../Switch/Switch'
import styles from './ShopFilters.module.css'

export type ShopFiltersProps = {
  /** The sections, top to bottom: FilterSections, then FilterSwitchRows. */
  children?: ReactNode
  className?: string
  'data-testid'?: string
}

/**
 * Figma's `shop-filters` (Design System | Web): the Shop's filters column. Its sections slot stacks FilterSections
 * with no gap, each closed by its divider, and the menu-item rows with a switch (FilterSwitchRow) after them.
 */
export function ShopFilters({ children, className, 'data-testid': testId }: ShopFiltersProps) {
  return (
    <div className={[styles.panel, className].filter(Boolean).join(' ')} data-testid={testId}>
      {children}
    </div>
  )
}

export type FilterSectionProps = {
  title: string
  open: boolean
  onToggle: () => void
  /** Shown under the closed header: what the section has picked. Nothing while it picks nothing. */
  summary?: string
  /** Ends the section with the filter-section's divider (Transparencies/White 20). */
  divider?: boolean
  /**
   * Starts the title, and the closed summary, at the content's edge instead of space/12 in, as Figma's filter-price
   * sets its title over the price range's fields. The chevron keeps its space/12 from the right.
   */
  flush?: boolean
  /** The header button's test id. */
  testId?: string
  children: ReactNode
}

/**
 * Figma's `filter-section`: a body/sm-strong header button (space/8 by space/12 insets at radius/sm, bg/hover under
 * the pointer) with a 16px chevron, down while closed and up while open, and its content space/8 under it. The
 * header names the content it controls (`aria-expanded`, `aria-controls`); closed content is inert, so Tab skips it.
 */
export function FilterSection({
  title,
  open,
  onToggle,
  summary,
  divider = false,
  flush = false,
  testId,
  children
}: FilterSectionProps) {
  const id = useId()
  return (
    <>
      <section className={styles.section} data-flush={flush || undefined}>
        <button
          type="button"
          className={styles.head}
          aria-expanded={open}
          aria-controls={id}
          onClick={onToggle}
          data-testid={testId}
        >
          <span className={styles.title}>{title}</span>
          <GeneralDownArrow size={16} aria-hidden="true" className={styles.chevron} />
        </button>
        {!open && summary ? <p className={styles.summary}>{summary}</p> : null}
        <div id={id} inert={!open || undefined} className={styles.collapse} data-open={open || undefined}>
          <div className={styles.inner}>{children}</div>
        </div>
      </section>
      {divider ? <hr className={styles.divider} /> : null}
    </>
  )
}

export type FilterSwitchRowProps = {
  icon?: ReactNode
  /** The row's text, and the switch's accessible name unless `switchLabel` gives one. */
  label: string
  /** The switch's accessible name when it says more than the row's text ("Only NAMEs on sale" on an On Sale row). */
  switchLabel?: string
  /** Shows the label in capitals, as the design writes SMART; its accessible name keeps the label as given. */
  upper?: boolean
  checked: boolean
  onChange: (checked: boolean) => void
  testId?: string
}

/** A bold/menu-item row with a trailing sm switch (28x18): an on/off filter such as On Sale or SMART. */
export function FilterSwitchRow({ icon, label, switchLabel, upper = false, checked, onChange, testId }: FilterSwitchRowProps) {
  return (
    <div className={styles.switchRow}>
      {icon}
      <span className={styles.switchLabel} data-upper={upper || undefined}>
        {label}
      </span>
      <Switch
        appearance="hud"
        className={styles.switch}
        label={switchLabel ?? label}
        labelHidden
        checked={checked}
        onCheckedChange={onChange}
        data-testid={testId}
      />
    </div>
  )
}

/** The Modal props a filters sheet takes: whether it is open, its close, and the dialog's own attributes. */
export type ShopFiltersSheetProps = Pick<ModalProps, 'open' | 'onClose' | 'closeLabel' | 'className' | 'id'> & {
  /** Attributes for the dialog, such as `data-testid` or `data-open`. */
  [attribute: `data-${string}`]: string | boolean | undefined
  title: string
  /** The full-width button under the filters, "Show items" in the design. */
  actionLabel: string
  /** Called by the action. Defaults to `onClose`: the filters apply as they change, so the action only closes. */
  onAction?: () => void
  children: ReactNode
}

/**
 * Figma's `shop-filters-sheet`: the filters on a phone, in the shared Modal's bottom sheet (bg/surface-brand,
 * radius/lg top corners, its title and close button) with one full-width action under them. The title and the
 * action stay in place while the filters between them scroll.
 */
export function ShopFiltersSheet({ title, actionLabel, onAction, onClose, children, className, ...modal }: ShopFiltersSheetProps) {
  return (
    <Modal
      {...modal}
      className={[styles.sheet, className].filter(Boolean).join(' ')}
      layout="sheet"
      title={title}
      onClose={onClose}
      actions={
        <Button size="lg" viewport="mobile" className={styles.sheetAction} onClick={onAction ?? onClose}>
          {actionLabel}
        </Button>
      }
    >
      {children}
    </Modal>
  )
}
