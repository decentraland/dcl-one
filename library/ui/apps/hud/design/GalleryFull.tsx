// The Gallery's "full" notices (Figma gallery-full-card and gallery-full-message): the card opens from the storage
// warning in the Gallery's header, the message takes the Shoot button's place in camera mode. A player who can still
// claim a NAME is offered the extra photos a NAME unlocks; one who holds a NAME is only told to clear space.

import galleryFullArt from '../assets/camera-reel/gallery-full.png'
import { GetNameButton } from './GetNameButton'
import styles from './GalleryFull.module.css'

export interface GalleryFullOffer {
  /** The photos a NAME adds to the Gallery. */
  extra: number
  onGetName: () => void
}

export interface GalleryFullProps {
  /** The NAME pitch: the photos a NAME adds and the press that opens the page where one is claimed. Unset for a player
   *  who can't claim one (holds a NAME already, or is a guest). */
  offer?: GalleryFullOffer
}

const CLEAR_SPACE = 'Clear space from your Gallery to keep capturing moments.'

/** The card beside the storage warning, its arrow pointing left at it. */
export function GalleryFullCard({
  offer,
  id,
  className,
  ref
}: GalleryFullProps & { id?: string; className?: string; ref?: React.Ref<HTMLDivElement> }): React.JSX.Element {
  return (
    <div ref={ref} tabIndex={-1} id={id} className={className ? `${styles.card} ${className}` : styles.card} role="note" aria-labelledby={id != null ? `${id}-title` : undefined}>
      <img className={styles.art} src={galleryFullArt} alt="" width={228} height={140} />
      <div className={styles.content}>
        <p className={styles.cardTitle} id={id != null ? `${id}-title` : undefined}>
          Your Gallery is full
        </p>
        <p className={styles.cardText}>
          {offer != null ? (
            <>
              <span className={styles.brand}>GET A NAME</span> to <strong className={styles.strong}>unlock {offer.extra}</strong> extra photos or clear space
              from your Gallery to keep capturing moments.
            </>
          ) : (
            CLEAR_SPACE
          )}
        </p>
        {offer != null && <GetNameButton onClick={offer.onGetName} />}
      </div>
    </div>
  )
}

/** The centred lines in Shoot's place while the Gallery is full. */
export function GalleryFullMessage({
  offer,
  className,
  role = 'status'
}: GalleryFullProps & { className?: string; /** `alert` where it appears in answer to a photo the player just took. */ role?: 'status' | 'alert' }): React.JSX.Element {
  return (
    <div className={className ? `${styles.message} ${className}` : styles.message} role={role}>
      <p className={styles.messageTitle}>Your Gallery is full</p>
      <p className={styles.messageText}>
        {offer != null ? (
          <>
            <button type="button" className={styles.link} onClick={offer.onGetName}>
              GET A NAME
            </button>{' '}
            to <strong className={styles.light}>unlock {offer.extra}</strong> extra photos or clear space from your Gallery to keep capturing moments.
          </>
        ) : (
          CLEAR_SPACE
        )}
      </p>
    </div>
  )
}
