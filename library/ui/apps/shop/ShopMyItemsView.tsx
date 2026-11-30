import type { ReactNode } from 'react'

import styles from './ShopMyItemsView.module.css'

type ShopMyItemsViewProps =
  | { signedIn: true; children: ReactNode }
  | { signedIn: false; signInArt: string; onSignIn?: () => void }

export function ShopMyItemsView(props: ShopMyItemsViewProps) {
  return (
    <section className={styles.root} data-testid="my-items">
      <h1 className="u-sr-only">My items</h1>
      {props.signedIn ? (
        props.children
      ) : (
        <div className={styles.centered}>
          <div className={styles.signInGate} data-testid="shop-signin-gate">
            <img className={styles.art} src={props.signInArt} alt="" aria-hidden />
            <div className={styles.text}>
              <p className={styles.title}>Sign In to view your items</p>
              <p className={styles.body}>Sign in to see the items you own and manage them.</p>
            </div>
            {props.onSignIn && (
              <button type="button" className={styles.cta} onClick={() => props.onSignIn?.()}>
                Sign in
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
