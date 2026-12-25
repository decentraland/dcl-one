import { createRoot } from 'react-dom/client'
import { AvatarBody } from '@dcl/one-ui'
import '../../foundations/foundations.css'

const loading = new URLSearchParams(location.search).has('loading')
const snapshot =
  'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="100" height="200"><rect width="100" height="200" fill="orange"/></svg>'

createRoot(document.getElementById('root')!).render(
  <main style={{ minHeight: '160vh' }}>
    <AvatarBody
      name="Resident"
      imageUrl={loading ? snapshot : undefined}
      preview={{
        ready: !loading,
        // The avatar renderers apply this style to their canvases.
        content: <canvas style={{ width: '100%', height: '100%', touchAction: 'pan-y' }} />
      }}
    />
  </main>
)
