import { createRoot } from 'react-dom/client'
import { DateRangeDropdown } from '@dcl/one-ui'
import '../../foundations/foundations.css'

// A DateRangeDropdown with presets in a page as wide as the viewport; `?align=start|center|end` puts its inline trigger
// at that edge of the row. `?months=text|select` bounds the picker by `min` (2026-09-01 or `?min=`) and names the first
// month by text or by its month and year selects: without presets unless `?presets=1`, with two months at every width if
// `?compact=0`, in the language of `?locale=`, in the Shop's look with `?variant=shop`, and with the
// trigger's text in `?label=`, inside a flex row `?row=` pixels wide.
const query = new URLSearchParams(location.search)
const align = query.get('align') ?? 'start'
const months = query.get('months')
const presets = [
  { id: 'week', label: 'Last 7 days', range: { start: '2026-10-20', end: '2026-10-26' } },
  { id: 'month', label: 'Last 30 days', range: { start: '2026-09-27', end: '2026-10-26' } }
]
const range = {
  triggerLabel: query.get('label') ?? 'Last 7 days',
  locale: query.get('locale') ?? 'en-US',
  value: { start: '2026-10-20', end: '2026-10-26' },
  max: '2026-10-26',
  onApply: () => undefined,
  onCancel: () => undefined
}

createRoot(document.getElementById('root')!).render(
  <main
    style={{
      padding: 16,
      textAlign: align as 'start' | 'center' | 'end',
      ...(query.has('row') ? { display: 'flex', width: Number(query.get('row')) } : {})
    }}
  >
    {months ? (
      <DateRangeDropdown
        {...range}
        variant={query.get('variant') === 'shop' ? 'shop' : undefined}
        monthSelect={months === 'select'}
        min={query.get('min') ?? '2026-09-01'}
        presets={query.has('presets') ? presets : undefined}
        compact={query.get('compact') === '0' ? false : undefined}
      />
    ) : (
      <DateRangeDropdown {...range} presets={presets} />
    )}
  </main>
)
