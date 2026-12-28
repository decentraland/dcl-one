import type { ComponentType, MouseEvent, ReactNode } from 'react'
import { textClasses } from '../../text-styles'
import styles from './FriendEntry.module.css'

type Identity = {
  avatar: ReactNode
  name: ReactNode
  description?: string
}

type ProfileLink = ComponentType<{
  to: string
  className?: string
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void
  children?: ReactNode
}>

export type FriendEntryProps = Identity &
  (
    | {
        appearance: 'web'
        href: string
        linkComponent: ProfileLink
        onOpen?: (event: MouseEvent<HTMLAnchorElement>) => void
        /**
         * Drawn at the row's end while the row is hovered or its link focused (always with a pointer that cannot
         * hover), such as Figma's VIEW PROFILE. The row's link takes its press, so it is hidden from assistive
         * technology and takes no focus: pass a look, not a second control.
         */
        cta?: ReactNode
      }
    | {
        appearance: 'hud'
        onOpen: () => void
        onAvatarMenu: (event: MouseEvent<HTMLButtonElement>) => void
        actions: ReactNode
        aside?: ReactNode
        menuOpen?: boolean
        className?: string
      }
  )

/** One social list row. The caller supplies the portrait, identity and surface-specific actions. */
export function FriendEntry(props: FriendEntryProps) {
  const identity = (
    <span className={styles.identity}>
      <span
        className={
          props.appearance === 'web' ? `${styles.name} ${textClasses.bodySmStrong}` : styles.name
        }
      >
        {props.name}
      </span>
      {props.description ? <span className={styles.description}> {props.description}</span> : null}
    </span>
  )

  if (props.appearance === 'web') {
    const Link = props.linkComponent
    return (
      <div className={styles.webRow}>
        <Link to={props.href} className={styles.web} onClick={props.onOpen}>
          {props.avatar}
          {identity}
        </Link>
        {props.cta != null ? (
          <div className={styles.cta} aria-hidden="true" inert>
            {props.cta}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div
      className={[styles.hud, props.className].filter(Boolean).join(' ')}
      data-menu-open={props.menuOpen || undefined}
    >
      <button type="button" className={styles.open} onClick={props.onOpen}>
        {identity}
      </button>
      <button
        type="button"
        className={styles.avatar}
        aria-label="Open menu"
        data-ui-sound="menu"
        onClick={props.onAvatarMenu}
      >
        {props.avatar}
      </button>
      {props.aside ? <div className={styles.aside}>{props.aside}</div> : null}
      <div className={styles.actions}>{props.actions}</div>
    </div>
  )
}
