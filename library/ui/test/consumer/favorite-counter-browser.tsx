import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { FavoriteCounter, type FavoriteCounterSize, type FavoriteCounterTheme } from '@dcl/one-ui'
import '@dcl/one-ui/foundations.css'

// Each row keeps the heart's state in a data attribute, so the test can tell whether a press reached it.
function Row({
  id,
  theme,
  size
}: {
  id: string
  theme: FavoriteCounterTheme
  size: FavoriteCounterSize
}) {
  const [selected, setSelected] = useState(false)
  return (
    <div id={id} data-selected={selected} style={{ padding: 16 }}>
      <FavoriteCounter
        theme={theme}
        size={size}
        selected={selected}
        aria-label={selected ? 'Unfavorite' : 'Favorite'}
        onToggle={() => setSelected((value) => !value)}
        count={{ text: '12' }}
      />
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <main style={{ background: '#43404a' }}>
    <Row id="dark-md" theme="dark" size="md" />
    <Row id="dark-sm" theme="dark" size="sm" />
    <Row id="light-md" theme="light" size="md" />
    <Row id="light-sm" theme="light" size="sm" />
  </main>
)
