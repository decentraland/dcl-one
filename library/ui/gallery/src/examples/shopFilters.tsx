import { useContext, useId, useState } from 'react'
import {
  Button,
  CheckboxLabel,
  FilterSection,
  FilterSwitchRow,
  RadioLabel,
  ShopFilters,
  ShopFiltersSheet
} from '@dcl/one-ui'
import { EmbeddedCanvas } from '../embedded'
import type { GalleryEntry } from '../registry'
import styles from './layout.module.css'

const STATUSES = [
  ['all', 'All'],
  ['on_sale', 'On Sale'],
  ['not_for_sale', 'Not for Sale']
] as const
const TYPES = ['Wearables', 'Emotes'] as const

function FiltersExample({
  allClosed = false,
  fill = false
}: {
  allClosed?: boolean
  fill?: boolean
}) {
  const name = useId()
  const [open, setOpen] = useState({ type: !allClosed, status: !allClosed })
  const [status, setStatus] = useState<string>('on_sale')
  const [types, setTypes] = useState<readonly string[]>(['Wearables'])
  const [onSale, setOnSale] = useState(true)
  const [smart, setSmart] = useState(false)
  const statusLabel = STATUSES.find(([value]) => value === status)?.[1] ?? ''
  return (
    <div style={{ width: fill ? '100%' : 291 }}>
      <ShopFilters>
        <FilterSection
          title="Type"
          open={open.type}
          onToggle={() => setOpen((o) => ({ ...o, type: !o.type }))}
          summary={types.join(', ')}
          divider
        >
          <div role="group" aria-label="Type" className={styles.stack}>
            {TYPES.map((type) => (
              <CheckboxLabel
                key={type}
                label={type}
                checked={types.includes(type)}
                onChange={() =>
                  setTypes((t) => (t.includes(type) ? t.filter((x) => x !== type) : [...t, type]))
                }
              />
            ))}
          </div>
        </FilterSection>
        <FilterSection
          title="Status"
          open={open.status}
          onToggle={() => setOpen((o) => ({ ...o, status: !o.status }))}
          summary={status === 'all' ? '' : statusLabel}
          divider
        >
          <div role="radiogroup" aria-label="Status" className={styles.stack}>
            {STATUSES.map(([value, label]) => (
              <RadioLabel
                key={value}
                name={name}
                value={value}
                label={label}
                checked={status === value}
                onChange={() => setStatus(value)}
              />
            ))}
          </div>
        </FilterSection>
        <FilterSwitchRow label="On Sale" checked={onSale} onChange={setOnSale} />
        <FilterSwitchRow label="Smart" upper checked={smart} onChange={setSmart} />
      </ShopFilters>
    </div>
  )
}

// Opens on load like the Modal page's first example, except inside the Showcase, where it would take the focus.
function SheetExample() {
  const embedded = useContext(EmbeddedCanvas)
  const [open, setOpen] = useState(!embedded)
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        Open filters sheet
      </Button>
      {open ? (
        <ShopFiltersSheet
          title="Filters"
          closeLabel="Close filters"
          actionLabel="Show items"
          onClose={() => setOpen(false)}
        >
          <FiltersExample fill />
        </ShopFiltersSheet>
      ) : null}
    </>
  )
}

export const shopFiltersEntry: GalleryEntry = {
  name: 'ShopFilters',
  group: 'Forms',
  summary:
    'The Shop filters column: collapsible filter sections, each closed by its divider, then the on/off rows with a switch. On a phone it sits in a bottom sheet with one full-width action.',
  components: ['ShopFilters', 'FilterSection', 'FilterSwitchRow', 'ShopFiltersSheet'],
  minHeight: 720,
  examples: [
    { id: 'panel', title: 'Panel: sections open', render: () => <FiltersExample /> },
    {
      id: 'closed',
      title: 'Panel: every section closed, with its summary',
      render: () => <FiltersExample allClosed />
    },
    { id: 'sheet', title: 'Sheet: the filters on a phone', render: () => <SheetExample /> }
  ]
}
