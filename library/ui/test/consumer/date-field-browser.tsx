import { createRoot } from 'react-dom/client'
import { InputWebCreatorTools } from '@dcl/one-ui'
import '../../foundations/foundations.css'
function App() {
  return (
    <div style={{ width: 320, padding: 16, background: '#2b0b3f' }}>
      <div id="date">
        <InputWebCreatorTools label="Expiration date" type="date" defaultValue="2026-12-31" />
      </div>
      <div id="suffixed">
        <InputWebCreatorTools label="End date" type="date" suffix="UTC" defaultValue="2026-12-31" />
      </div>
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
