import { createRoot } from 'react-dom/client'
import { ShopSendOffer } from '../../apps/shop/ShopSendOffer'
import { Alert } from '../../components/Alert/Alert'
import '../../foundations/foundations.css'

const none = () => {}

// The offer dialog with no amount typed yet: nothing goes between its fields and its button. With #failed, an offer that
// was sent and failed, whose reason takes three lines on a phone.
const failed = location.hash === '#failed'
createRoot(document.getElementById('root')!).render(
  <ShopSendOffer
    item={{ name: 'Dance Bug', price: '12' }}
    balance="100"
    onClose={none}
    step={{
      kind: 'form',
      network: 'polygon',
      price: failed ? '10' : '',
      onPrice: none,
      expiresAt: '2026-12-31',
      minExpiresAt: '2026-12-15',
      onExpiresAt: none,
      canSend: failed,
      onSend: none,
      ...(failed
        ? {
            amount: '10',
            failed,
            status: (
              <Alert tone="error" role="alert">
                Your open offers or your MANA authorization changed, so the offer wasn&apos;t sent.
                Check the amounts and send the offer again.
              </Alert>
            )
          }
        : {})
    }}
  />
)
