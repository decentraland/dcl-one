import { createRoot } from 'react-dom/client'
import {
  CardActionButton,
  CardActionLink
} from '../../components/CardActionButton/CardActionButton'
import '../../foundations/foundations.css'

const sizes = ['xl', 'lg', 'md', 'sm'] as const
const viewports = ['desktop', 'mobile', 'responsive'] as const

/** A square glyph, so the measured icon box is the one the button forces. */
function Glyph() {
  return (
    <svg width={30} height={30} viewBox="0 0 24 24" aria-hidden="true" data-glyph>
      <path fill="currentColor" d="M4 4h16v16H4z" />
    </svg>
  )
}

function Fixture() {
  return (
    <main
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: 8,
        padding: 16,
        background: 'var(--dcl-neutrals-shadow)'
      }}
    >
      {viewports.flatMap((viewport) =>
        sizes.map((size) => (
          <CardActionButton
            key={`${viewport}-${size}`}
            data-case={`${viewport} ${size}`}
            appearance="toggle"
            size={size}
            viewport={viewport}
            aria-label={`Like ${viewport} ${size}`}
            icon={<Glyph />}
          />
        ))
      )}
      <CardActionButton
        data-state="off"
        appearance="toggle"
        container={false}
        aria-pressed={false}
        aria-label="Off"
        icon={<Glyph />}
      />
      <CardActionButton
        data-state="on"
        appearance="toggle"
        container={false}
        aria-pressed
        aria-label="On"
        icon={<Glyph />}
      />
      <CardActionButton
        data-state="disabled"
        appearance="toggle"
        container={false}
        aria-pressed
        disabled
        aria-label="Disabled"
        icon={<Glyph />}
      />
      <CardActionButton data-state="legacy" aria-label="Legacy" icon={<Glyph />} />
      <CardActionLink
        data-state="calendar"
        appearance="toggle"
        size="md"
        viewport="responsive"
        href="https://calendar.example.com/add"
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Add to calendar"
        icon={<Glyph />}
      />
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<Fixture />)
