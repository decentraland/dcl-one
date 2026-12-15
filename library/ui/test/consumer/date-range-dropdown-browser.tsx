import { createRoot } from 'react-dom/client'
import { DateRangeDropdown } from '@dcl/one-ui'
import '../../foundations/foundations.css'

// A DateRangeDropdown with presets in a page as wide as the viewport; `?align=start|center|end` puts its inline trigger
// at that edge of the row. `?months=text|select` bounds the picker by `min` (2026-09-01 or `?min=`) and drops the presets,
// with the first month named by text or by its month and year selects.
const query = new URLSearchParams(location.search)
const align = query.get('align') ?? 'start'
const months = query.get('months')
const range = {
  triggerLabel: 'Last 7 days',
  locale: 'en-US',
  value: { start: '2026-10-20', end: '2026-10-26' },
  max: '2026-10-26',
  onApply: () => undefined,
  onCancel: () => undefined
}

createRoot(document.getElementById('root')!).render(
  <main style={{ padding: 16, textAlign: align as 'start' | 'center' | 'end' }}>
    {months ? (
      <DateRangeDropdown
        {...range}
        monthSelect={months === 'select'}
        min={query.get('min') ?? '2026-09-01'}
      />
    ) : (
      <DateRangeDropdown
        {...range}
        presets={[
          { id: 'week', label: 'Last 7 days', range: { start: '2026-10-20', end: '2026-10-26' } },
          { id: 'month', label: 'Last 30 days', range: { start: '2026-09-27', end: '2026-10-26' } }
        ]}
      />
    )}
  </main>
)
