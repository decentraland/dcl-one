// The Shop's contract link in running text, in boxes of every width, for contract-link.browser.build.test.ts.
import { createRoot } from 'react-dom/client'
import { ShopContractLink } from '@dcl/one-ui'
import '../../foundations/foundations.css'

createRoot(document.getElementById('root')!).render(
  <p id="line">
    You can turn it off in the{' '}
    <ShopContractLink name="Shop settings" href="https://example.com/settings" />.
  </p>
)
