import { createRoot } from 'react-dom/client'
import { Tooltip } from '@dcl/one-ui'
import '@dcl/one-ui/foundations.css'

const LABEL = 'A dark tooltip long enough to be shifted inside the viewport'

createRoot(document.getElementById('root')!).render(
  <main style={{ position: 'relative', height: 400 }}>
    <span style={{ position: 'absolute', left: 4, top: 200 }}>
      <Tooltip label={LABEL} side="top" surface="dark-bold" keepInViewport maxWidth={240}>
        <button id="start">Start</button>
      </Tooltip>
    </span>
    <span style={{ position: 'absolute', right: 4, top: 200 }}>
      <Tooltip label={LABEL} side="bottom" surface="dark-bold" keepInViewport maxWidth={240}>
        <button id="end">End</button>
      </Tooltip>
    </span>
    <span style={{ position: 'absolute', left: 160, top: 300 }}>
      <Tooltip label="Copied" side="top" surface="dark-bold" keepInViewport>
        <button id="center">Center</button>
      </Tooltip>
    </span>
    <span style={{ position: 'absolute', left: 160, top: 40 }}>
      <Tooltip label="" side="top" surface="dark-bold" keepInViewport>
        <button id="empty">Empty</button>
      </Tooltip>
    </span>
  </main>
)
