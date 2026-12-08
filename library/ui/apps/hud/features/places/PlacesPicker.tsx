
import { PlacesBrowser } from './PlacesBrowser'
import { placeTeleport, type DiscoverPlace } from '@explorer-core/features/places/placesApi'
import type { Destination } from '../session/useEngineSession'
import styles from './PlacesPicker.module.css'
import { Button } from '@dcl/one-ui'

export function PlacesPicker({ onPick, account }: { onPick: (dest: Destination) => void; account?: string | null }): React.JSX.Element {
  return (
    <div className={styles.root}>
      <div className={styles.scroll}>
        <div className={styles.inner}>
          <div className={styles.header}>
            <div>
              <p className={styles.kicker}>Welcome back</p>
              <h1 className={styles.title}>Where do you want to go?</h1>
            </div>
            <Button appearance="hud" variant="secondary" size="md" className={styles.skip} onClick={() => onPick(null)}>
              Skip to Home
            </Button>
          </div>
          <PlacesBrowser account={account} onPick={(place: DiscoverPlace) => onPick(placeTeleport(place))} />
        </div>
      </div>
    </div>
  )
}
