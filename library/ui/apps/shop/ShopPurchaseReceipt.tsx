// from: shop@2d3bf62:app/src/pages/Success.tsx (+ Success.styles.ts, components/Confetti); marketplace@3bf3662f:webapp/src/components/SuccessPage/SuccessPage.tsx
//       (item, token and NAME successes). Marketplace UI: Apache-2.0, Copyright 2020 Metaverse Holdings Ltd.
//       Supersedes v2 ui3/src/marketplace/pages/MkSuccessPage.tsx.
import type { ComponentType, ReactNode } from 'react'
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { JumpInCTA } from '../../components/JumpInCTA/JumpInCTA'
import { Spinner } from '../../components/Spinner/Spinner'
import checkCircle from './assets/check-circle.svg'
import { ShopCreditsAdded } from './credits/ShopCreditsAdded'
import { ShopConfetti } from './ShopCelebration'
import styles from './ShopPurchaseReceipt.module.css'

function Receipts({ links }: { links: readonly string[] }) {
  if (links.length === 0) return null
  return (
    <div className={styles.links}>
      {links.map((url, i) => (
        <a
          key={url}
          className={styles.receipt}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
        >
          {links.length > 1 ? `Receipt ${i + 1} of ${links.length} ↗` : 'View receipt ↗'}
        </a>
      ))}
    </div>
  )
}

function itemCount(n: number): string {
  return `${n} ${n === 1 ? 'item' : 'items'}`
}

export type ShopPurchaseReceiptProps = {
  settlement: 'pending' | 'indexing' | 'confirmed' | 'failed' | 'timed-out'
  /** What was bought. The states before the confirmation name it. */
  items: readonly { name: string }[]
  /** Each item's card in its list item, once the purchase is confirmed. */
  children: ReactNode
  creditsAdded?: number
  /** The picture of the pack that grants `creditsAdded`. */
  creditsImage?: string
  receiptLinks: readonly string[]
  iap: boolean
  /** Everything bought is in My Items already. */
  arrived?: boolean
  onDone: () => void
  launchHref: string
  Link: ComponentType<{ to: string; children: ReactNode; className?: string }>
}

/** The page a cart's purchase ends on. Confirmed, it is Figma "Purchase completed": the notice, a card for each thing, and what to do next. */
export function ShopPurchaseReceipt({
  settlement,
  items,
  children,
  creditsAdded,
  creditsImage,
  receiptLinks,
  iap,
  arrived = false,
  onDone,
  launchHref,
  Link
}: ShopPurchaseReceiptProps) {
  const subject = items.length === 1 ? <strong>{items[0]!.name}</strong> : itemCount(items.length)

  if (settlement !== 'confirmed') {
    return (
      <main className={styles.root} aria-labelledby="shop-success-title">
        {settlement === 'pending' || settlement === 'indexing' ? (
          <section
            className={styles.status}
            role="status"
            aria-live="polite"
            data-testid={settlement === 'indexing' ? 'success-indexing' : 'success-pending'}
          >
            <Spinner variant="light" size={40} aria-hidden />
            <h1 id="shop-success-title" className={styles.title}>
              {settlement === 'indexing'
                ? 'Finalizing your purchase…'
                : 'Processing your purchase…'}
            </h1>
            <p className={styles.sub}>
              {settlement === 'indexing' ? (
                <>Payment confirmed — adding {subject} to your wardrobe. Almost there.</>
              ) : (
                <>Confirming {subject} — this usually takes a few seconds. Keep this tab open.</>
              )}
            </p>
            <Receipts links={receiptLinks} />
          </section>
        ) : settlement === 'timed-out' ? (
          <section className={styles.status} role="status" data-testid="success-timed-out">
            <h1 id="shop-success-title" className={styles.title}>
              Still processing…
            </h1>
            <p className={styles.sub}>
              This is taking longer than usual to confirm. Your purchase may still complete — check{' '}
              <Link to="/shop/activity">Activity</Link> in a few minutes to see the final status. No
              need to buy again.
            </p>
            <Receipts links={receiptLinks} />
            <div className={styles.actions}>
              <Link className={styles.btn} data-variant="purple" to="/shop/activity">
                View your activity
              </Link>
              <Link className={styles.btn} data-variant="ghost" to="/shop/items">
                Keep shopping
              </Link>
            </div>
          </section>
        ) : (
          <section className={styles.status} role="alert" data-testid="success-failed">
            <h1 id="shop-success-title" className={styles.title}>
              Your purchase didn’t go through
            </h1>
            <p className={styles.sub}>
              The purchase couldn’t be completed, so nothing was delivered. Your Credits weren’t
              spent (any hold is released shortly) — you can try again.
            </p>
            <Receipts links={receiptLinks} />
            <div className={styles.actions}>
              <Link className={styles.btn} data-variant="purple" to="/shop/items">
                Back to shop
              </Link>
            </div>
          </section>
        )}
      </main>
    )
  }

  return (
    <main className={styles.root} aria-labelledby="shop-success-title">
      <ShopConfetti className={styles.confetti} />
      <section className={styles.done} data-testid="success-done">
        {/* Where it is may be known later: only that is read out then, not the whole message again. */}
        <Alert tone="success" size="lg" aria-atomic="false" icon={<img src={checkCircle} alt="" width={44} height={44} />}>
          <strong id="shop-success-title">Your purchase was successful!</strong>{' '}
          {iap
            ? 'You can find your items in your backpack.'
            : arrived
              ? 'You can find your item in the My Items tab.'
              : null}
        </Alert>

        <ul className={styles.list}>
          {creditsAdded ? (
            <li>
              <ShopCreditsAdded credits={creditsAdded} image={creditsImage} data-testid="success-credits" />
            </li>
          ) : null}
          {children}
        </ul>

        <div className={styles.ctas}>
          <Button size="lg" variant="secondaryLight" className={styles.cta} onClick={onDone}>
            {iap ? 'Done' : 'My Items'}
          </Button>
          {iap ? (
            <Button size="lg" className={styles.cta} href={launchHref}>
              Go to backpack
            </Button>
          ) : (
            <JumpInCTA size="lg" className={styles.cta} label="Try in world" href={launchHref} target="_blank" rel="noreferrer" />
          )}
        </div>

        <Receipts links={receiptLinks} />
      </section>
    </main>
  )
}
