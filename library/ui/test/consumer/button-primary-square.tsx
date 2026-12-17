import { createRoot } from 'react-dom/client'
import { Button } from '@dcl/one-ui'
import '../../foundations/foundations.css'

/** An inline SVG drawn at 30px, so the square's own icon size shows. */
function Glyph() {
  return (
    <svg width={30} height={30} viewBox="0 0 24 24" aria-hidden="true" data-glyph>
      <path fill="currentColor" d="M4 4h16v16H4z" />
    </svg>
  )
}

const square = (name: string, extra: object = {}) => (
  <Button
    key={name}
    data-case={name}
    variant="primary"
    iconOnly
    square="md"
    aria-label={`Add to cart (${name})`}
    {...extra}
  >
    <Glyph />
  </Button>
)

/** Paints a token as a background, to read its colour as the browser computes it. */
const probe = (token: string) => (
  <span
    key={token}
    data-token={token}
    style={{ background: `var(${token})`, width: 1, height: 1 }}
  />
)

function Fixture() {
  return (
    <main
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 16,
        padding: 16,
        alignItems: 'flex-start',
        background: 'var(--dcl-neutrals-shadow)'
      }}
    >
      <div style={{ display: 'flex', gap: 16 }}>
        {square('rest')}
        {square('hover', { forceState: 'hover' })}
        {square('pressed', { forceState: 'pressed' })}
        {square('focus', { forceState: 'focus' })}
        {square('disabled', { disabled: true })}
        {square('pointer')}
        <Button data-case="labelled" size="md">
          Add to cart
        </Button>
      </div>
      {/* A card's actions row, as wide as a card: its own action across, the square at the end. */}
      <div data-row style={{ display: 'flex', gap: 8, width: 236 }}>
        <Button
          variant="secondary"
          size="md"
          contentLayout="center"
          style={{ flex: 1, minWidth: 0 }}
        >
          Remove from this list
        </Button>
        {square('row')}
      </div>
      <div style={{ display: 'flex' }}>
        {[
          '--dcl-primary-primary',
          '--dcl-primary-primary-light-1',
          '--dcl-primary-primary-dark-2',
          '--dcl-neutrals-white'
        ].map(probe)}
      </div>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<Fixture />)
