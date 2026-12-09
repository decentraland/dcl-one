// The Buy Credits panel, drawn over the app by the host that can order a pack (the Sites /play web shell): the
// buyer picks a pack, the host opens the payment page in another tab, and the panel waits for the payment there.
// Its steps: loading, the packs (or that they couldn't be read), the payment page being asked for, waiting for the
// payment, a payment not seen in the watch's time, the Credits granted, and failed (RETRY where it can help).

import { Button, ShopCredits, Spinner, Tag } from '@dcl/one-ui'
import { Modal, ModalActions, ModalTitle, useArmed } from '../../design'
import { ShopModal } from '../../../shop/ui/ShopModal'
import coin from '../../assets/sidebar-shop/credits.svg?no-inline'
import packCoins from '../../assets/credits/pack-coins.webp'
import packStack1 from '../../assets/credits/pack-stack1.webp'
import packStack3 from '../../assets/credits/pack-stack3.webp'
import packChest from '../../assets/credits/pack-chest.webp'
import { wholeCredits } from './useCredits'
import { packPrice, type CreditsTopUpHandlers, type CreditsTopUpView, type TopUpPack } from './topUpTypes'
import styles from './CreditsTopUpPanel.module.css'

const TITLE = 'Choose your Credits Pack'
/** The packs' pictures, smallest pack first (Figma credits-pack-image: 40, 100, 260 and 540). */
const PACK_ART = [packCoins, packStack1, packStack3, packChest]

/**
 * Each pack's picture: the catalogue's own, else the one for its place among the packs by size, counted from the largest,
 * which always gets the chest (with fewer packs than pictures, the smallest ones are left out; with more, the largest
 * share the chest).
 */
function packArt(packs: readonly TopUpPack[]): Map<string, string> {
  const bySize = [...packs].sort((a, b) => a.credits - b.credits)
  const shift = Math.max(0, PACK_ART.length - packs.length)
  return new Map(packs.map((p) => [p.id, p.artUrl ?? PACK_ART[Math.min(bySize.indexOf(p) + shift, PACK_ART.length - 1)]!]))
}

function Balance({ credits, className = styles.balance }: { credits: number | null; className?: string }): React.JSX.Element | null {
  if (credits == null) return null
  return (
    <p className={className}>
      My Credits Balance:
      <img className={styles.coin} src={coin} alt="" draggable={false} />
      <span className={styles.balanceValue}>{wholeCredits(credits)}</span>
    </p>
  )
}

/**
 * A pack (Figma credits-card, explorer, md): its Credits, its picture and its price on the button that buys it. A press
 * anywhere on the card buys it, as on the web Shop's Buy Credits page; the button stays the keyboard's way in, and its
 * click reaches the card. The packs replace the loading step under the pointer, so the card answers only once it has
 * been up a moment: a second click of the press that opened it must not buy.
 */
function Pack({ pack, art, onBuy }: { pack: TopUpPack; art: string; onBuy?: (packId: string) => void }): React.JSX.Element {
  const armed = useArmed()
  return (
    <li className={styles.pack} onClick={armed ? () => onBuy?.(pack.id) : undefined}>
      {pack.bestValue && (
        <Tag variant="featured" className={styles.recommended}>
          Recommended
        </Tag>
      )}
      <span className={styles.amount}>
        <span className={styles.credits}>
          <ShopCredits className={styles.mark} size={20} aria-hidden="true" focusable="false" />
          {wholeCredits(pack.credits)}
        </span>
        <span className={styles.unit}>CREDITS</span>
      </span>
      <img className={styles.art} src={art} alt="" draggable={false} />
      <Button appearance="hud" variant="secondary" radius="md" className={styles.buy} aria-label={`Buy ${wholeCredits(pack.credits)} Credits for ${packPrice(pack.usd)}`} aria-disabled={armed ? undefined : true}>
        {packPrice(pack.usd)}
      </Button>
    </li>
  )
}

function Close({ onClose, label = 'CLOSE' }: { onClose: () => void; label?: string }): React.JSX.Element {
  return (
    <ModalActions>
      <Button appearance="hud" variant="secondary" onClick={onClose}>
        {label}
      </Button>
    </ModalActions>
  )
}

export function CreditsTopUpPanel({ view, handlers }: { view: CreditsTopUpView; handlers: CreditsTopUpHandlers }): React.JSX.Element {
  switch (view.step) {
    case 'loading':
      return (
        <Modal ariaLabel={TITLE} width={480}>
          <ModalTitle title={TITLE} onClose={handlers.onClose} />
          <div className={styles.loading}>
            <Spinner variant="thin" />
          </div>
        </Modal>
      )
    case 'packs': {
      // Figma "Choose your Credits Pack · DCL-ONE": the wide Explorer modal, its title and the balance centred over the
      // packs, and the close-button at its corner.
      const art = packArt(view.packs)
      return (
        <ShopModal label={TITLE} size="wide" onClose={handlers.onClose}>
          <div className={styles.header}>
            <h2 className={styles.heading}>{TITLE}</h2>
            <Balance credits={view.balance} className={styles.headerBalance} />
          </div>
          <ul className={styles.packs}>
            {view.packs.map((pack) => (
              <Pack key={pack.id} pack={pack} art={art.get(pack.id)!} onBuy={handlers.onBuy} />
            ))}
          </ul>
        </ShopModal>
      )
    }
    case 'packsFailed':
      return (
        <Modal ariaLabel={TITLE} width={480}>
          <ModalTitle title={TITLE} onClose={handlers.onClose} />
          <p className={styles.message}>The Credits packs couldn&apos;t be loaded. Please try again.</p>
          <ModalActions>
            <Button appearance="hud" variant="secondary" onClick={handlers.onClose}>
              CLOSE
            </Button>
            <Button appearance="hud" onClick={handlers.onRetry}>
              RETRY
            </Button>
          </ModalActions>
        </Modal>
      )
    case 'creating':
    case 'waiting':
      return (
        <Modal ariaLabel="Complete your transaction in the browser window" width={480}>
          <div className={styles.status} role="status">
            <span className={styles.title}>COMPLETE YOUR TRANSACTION IN THE BROWSER WINDOW</span>
            <Spinner variant="thin" />
            <span className={styles.note}>
              {view.step === 'creating' ? 'Opening the payment page...' : 'Continue the purchase in your browser. Your Credits are added here once the payment completes.'}
            </span>
            {view.step === 'waiting' && view.url && (
              <a className={styles.link} href={view.url} target="_blank" rel="noopener noreferrer">
                Open the payment page
              </a>
            )}
          </div>
          {/* Closing stops nothing: a payment made in the other tab is still granted. */}
          <Close onClose={handlers.onClose} />
        </Modal>
      )
    case 'unsettled':
      return (
        <Modal ariaLabel="We haven't seen your payment yet" width={480}>
          <div className={styles.status} role="status">
            <span className={styles.title}>We haven&apos;t seen your payment yet</span>
            <span className={styles.note}>If you completed it, your {wholeCredits(view.pack.credits)} Credits are added to your balance as soon as it is confirmed. You can close this window.</span>
          </div>
          <Close onClose={handlers.onClose} />
        </Modal>
      )
    case 'credited':
      return (
        <Modal ariaLabel="You're stocked up!" width={480}>
          <div className={styles.status} role="status">
            <img className={styles.granted} src={view.artUrl ?? coin} alt="" draggable={false} />
            <span className={styles.title}>You&apos;re stocked up!</span>
            <span className={styles.grantedCredits}>+{wholeCredits(view.credits)} Credits</span>
            <Balance credits={view.balance} />
          </div>
          <ModalActions>
            <Button appearance="hud" onClick={handlers.onClose}>
              DONE
            </Button>
          </ModalActions>
        </Modal>
      )
    case 'failed':
      return (
        <Modal ariaLabel="Something Went Wrong" width={420} role="alertdialog">
          <ModalTitle title="Something Went Wrong" onClose={handlers.onClose} />
          <p className={styles.message}>{view.message}</p>
          <ModalActions>
            <Button appearance="hud" variant="secondary" onClick={handlers.onClose}>
              CLOSE
            </Button>
            {view.retry && (
              <Button appearance="hud" onClick={handlers.onRetry}>
                RETRY
              </Button>
            )}
          </ModalActions>
        </Modal>
      )
  }
}
