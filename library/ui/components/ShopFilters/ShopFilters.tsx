import { createContext, useContext, useId, type ReactNode } from 'react'
import { GeneralDownArrow } from '../../foundations/icons/general'
import { Button } from '../Button/Button'
import { Modal, type ModalProps } from '../Modal/Modal'
import { Switch } from '../Switch/Switch'
import styles from './ShopFilters.module.css'

/** Set inside the filters sheet, whose dialog title is already a level-2 heading. */
const InSheet = createContext(false)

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
  /** Ends the section with the filter-section's divider (Transparencies/White 20). */
  divider?: boolean
  /** `label` writes the title in body/xs-caps and text/secondary: the name of the panel over its sections (My Items). */
  titleStyle?: 'section' | 'label'
  /** The header's test id. */
  testId?: string
  children: ReactNode
} & (
  | {
      open: boolean
      onToggle: () => void
      /** Fills the header while a choice inside filters the list, so a closed section still says so. */
      selected?: boolean
      onPick?: never
      picked?: never
    }
  | {
      /** No toggle: the section stays open and its header has no chevron, as the design's Shop All and My Items. */
      open?: never
      onToggle?: never
      selected?: never
      /** Makes that header a button that picks what it names (Shop All: every category), pressed while `picked`. */
      onPick?: () => void
      picked?: boolean
    }
)

/**
 * Figma's `filter-section`: a body/sm-strong header button (space/8 and space/12 insets, radius/sm, bg/hover under the
 * pointer) with a 16px chevron, down while closed and up while open, and its content space/8 under it. The title and
 * every section's content start space/12 in, on the line of the category rows' icons, so the whole
 * column reads from one left edge. The header names the content it controls (`aria-expanded`, `aria-controls`);
 * closed content is inert, so Tab skips it. With no `onToggle` the section is always open and its header has no
 * chevron: a title that is a heading over its rows (level 2, or 3 under the filters sheet's own title), or with `onPick` a
 * button that picks what the title names. The section itself stays unnamed, so it adds no region landmark per filter.
 */
export function FilterSection({
  title,
  open,
  onToggle,
  selected = false,
  onPick,
  picked = false,
  divider = false,
  titleStyle = 'section',
  testId,
  children
}: FilterSectionProps) {
  const id = useId()
  const Heading = useContext(InSheet) ? 'h3' : 'h2'
  const name = <span className={titleStyle === 'label' ? styles.label : styles.title}>{title}</span>
  return (
    <>
      <section className={styles.section}>
        {onToggle ? (
          <>
            <button
              type="button"
              className={styles.head}
              aria-expanded={open}
              aria-controls={id}
              data-selected={selected || undefined}
              onClick={onToggle}
              data-testid={testId}
            >
              {name}
              <GeneralDownArrow size={16} aria-hidden="true" className={styles.chevron} />
            </button>
            <div id={id} inert={!open || undefined} className={styles.collapse} data-open={open || undefined}>
              <div className={styles.inner}>{children}</div>
            </div>
          </>
        ) : (
          <>
            {onPick ? (
              <button type="button" className={styles.head} aria-pressed={picked} onClick={onPick} data-testid={testId}>
                {name}
              </button>
            ) : (
              <Heading className={styles.head} data-fixed data-testid={testId}>
                {name}
              </Heading>
            )}
            <div className={styles.inner}>{children}</div>
          </>
        )}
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
      className={className}
      layout="sheet"
      title={title}
      onClose={onClose}
      actions={
        <Button size="lg" viewport="mobile" className={styles.sheetAction} onClick={onAction ?? onClose}>
          {actionLabel}
        </Button>
      }
    >
      <InSheet value={true}>{children}</InSheet>
    </Modal>
  )
}
