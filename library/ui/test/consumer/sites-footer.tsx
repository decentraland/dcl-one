import '@fontsource-variable/inter'
import '../../foundations/foundations.css'
import { createRoot } from 'react-dom/client'
import SitesFooter from '../../apps/sites/chrome/SitesFooter'

createRoot(document.getElementById('root')!).render(
  <SitesFooter docsUrl={() => '/docs'} onSubscribe={async () => {}} />
)
