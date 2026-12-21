// ConfirmationDialog — a question with two answers, drawn as the design system's Explorer modal (the shared
// ModalCard's `explorer` look): what it is about, the question, a line under it and the two buttons. It is
// presentational: showConfirmation (popups) opens it on the popup layer.

import type { ReactNode } from 'react'
import { Button, ModalCard } from '@dcl/one-ui'
import { Avatar } from './Avatar'
import leaveBadge from '../assets/confirmation/leave-badge.png'
import dialog from './ExplorerDialog.module.css'
import styles from './ConfirmationDialog.module.css'

export interface ConfirmationUser {
  name: string
  picture?: string
  color?: string
}

export interface ConfirmationDialogProps {
  text: string
  subText?: ReactNode
  /** The left button: it leaves things as they are. */
  cancelLabel: string
  /** The right button: the action asked about. */
  confirmLabel: string
  /** The illustration above the question; with `user`, the mark on their picture. */
  image?: string
  /** `image` is a community's picture: smaller, with round corners and a white rim. */
  imageRim?: boolean
  quitBadge?: boolean
  imageFit?: 'cover' | 'contain'
  user?: ConfirmationUser
  /** Drawn before `user`, and only with it. */
  fromUser?: ConfirmationUser
  link?: { label: ReactNode; onClick: () => void }
  onCancel: () => void
  onConfirm: () => void
}

function Face({ user }: { user: ConfirmationUser }): React.JSX.Element {
  const disc = user.color != null ? ({ '--confirmation-face': user.color } as React.CSSProperties) : undefined
  return (
    <span className={styles.disc} style={disc}>
      <Avatar src={user.picture} name={user.name} alt="" color={user.color} size={60} framed />
    </span>
  )
}

export function ConfirmationDialog({
  text,
  subText,
  cancelLabel,
  confirmLabel,
  image,
  imageRim = false,
  quitBadge = false,
  imageFit = 'cover',
  user,
  fromUser,
  link,
  onCancel,
  onConfirm
}: ConfirmationDialogProps): React.JSX.Element {
  const hasImage = image != null && image !== ''
  const hasSubText = subText != null && subText !== false && !(typeof subText === 'string' && subText.trim() === '')
  return (
    <ModalCard look="explorer" ariaLabel={text} className={styles.card}>
      <div className={styles.header}>
        {hasImage && user == null && (
          <div className={styles.illustration}>
            <img className={styles.picture} data-rim={imageRim || undefined} data-fit={imageFit} src={image} alt="" />
            {quitBadge && <img className={styles.badge} src={leaveBadge} alt="" />}
          </div>
        )}
        {user != null && (
          <div className={styles.faces}>
            {fromUser != null && <Face user={fromUser} />}
            <span className={styles.face}>
              <Face user={user} />
              {hasImage && <img className={styles.mark} src={image} alt="" />}
            </span>
          </div>
        )}
        <h2 className={`${dialog.heading} ${dialog.wide} ${styles.text}`}>{text}</h2>
      </div>
      {hasSubText && <div className={`${dialog.body} ${styles.text}`}>{subText}</div>}
      <div className={styles.buttons}>
        <Button variant="secondaryDark" size="lg" contentLayout="center" className={styles.button} onClick={onCancel}>
          {cancelLabel}
        </Button>
        <Button variant="primary" size="lg" contentLayout="center" className={styles.button} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
      {link != null && (
        <button type="button" className={styles.link} onClick={link.onClick}>
          {link.label}
        </button>
      )}
    </ModalCard>
  )
}
