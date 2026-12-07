import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { PaginationDots, type PaginationDotsProps } from '@dcl/one-ui'
import '@dcl/one-ui/foundations.css'

function Row({
  id,
  appearance,
  spacing,
  tone
}: { id: string } & Pick<PaginationDotsProps, 'appearance' | 'spacing' | 'tone'>) {
  const [page, setPage] = useState(1)
  return (
    <div id={id} style={{ padding: 24 }}>
      <PaginationDots
        appearance={appearance}
        spacing={spacing}
        tone={tone}
        count={4}
        current={page}
        onSelect={setPage}
        label={id}
      />
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <main style={{ background: '#161518' }}>
    <Row id="default" appearance="default" />
    <Row id="lobby" appearance="lobby" />
    <Row id="yellow" appearance="lobby" tone="yellow" />
    <Row id="plain" appearance="plain" />
    <Row id="wide" appearance="plain" spacing="wide" />
  </main>
)
