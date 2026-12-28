import { createRoot } from 'react-dom/client'
import { ShopSendOffer } from '../../apps/shop/ShopSendOffer'
import '../../foundations/foundations.css'

const none = () => {}

// The offer dialog with no amount typed yet: nothing goes between its fields and its button.
createRoot(document.getElementById('root')!).render(
  <ShopSendOffer
    item={{ name: 'Dance Bug' }}
    onClose={none}
    step={{
      kind: 'form',
      network: 'polygon',
      price: '',
      onPrice: none,
      expiresAt: '2026-12-31',
      minExpiresAt: '2026-12-15',
      onExpiresAt: none,
      canSend: false,
      onSend: none
    }}
  />
)
