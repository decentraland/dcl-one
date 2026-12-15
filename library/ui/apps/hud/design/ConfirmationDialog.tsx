// ConfirmationDialog — a question with two answers, on the shared ModalCard's `confirmation` look. It is
// presentational: showConfirmation (popups) opens it on the popup layer.

import type { ReactNode } from 'react'
import { Button, ModalCard } from '@dcl/one-ui'
import { Avatar } from './Avatar'
import leaveBadge from '../assets/confirmation/leave-badge.png'
import styles from './ConfirmationDialog.module.css'

export interface ConfirmationUser {
  name: string
  picture?: string
  color?: string
}

export interface ConfirmationDialogProps {
  text: string
  subText?: ReactNode
  /** `subText` holds elements: they flow as a block from the top, instead of one text centred in its 48px. */
  subTextBlock?: boolean
  cancelLabel: string
  confirmLabel: string
  /** The picture above the question; with `user`, the mark on their picture. */
  image?: string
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
  subTextBlock = false,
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
    <ModalCard look="confirmation" ariaLabel={text} className={styles.card}>
      {hasImage && <span className={styles.light} data-faces={user != null || undefined} data-sub={hasSubText || undefined} aria-hidden="true" />}
      <div className={styles.column}>
        {hasImage && user == null && (
          <div className={styles.picture} data-rim={imageRim || undefined}>
            <img className={styles.pictureImage} data-fit={imageFit} src={image} alt="" />
            {quitBadge && (
              <span className={styles.badge}>
                <img src={leaveBadge} alt="" />
              </span>
            )}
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
        <h2 className={styles.text}>{text}</h2>
        {hasSubText && (
          <div className={styles.subText} data-block={subTextBlock || undefined}>
            {subText}
          </div>
        )}
        <div className={styles.buttons}>
          <Button appearance="hud" variant="dialogCancel" size="modal" className={styles.button} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button appearance="hud" variant="dialogConfirm" size="modal" className={styles.button} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </div>
      {link != null && (
        <button type="button" className={styles.link} onClick={link.onClick}>
          {link.label}
        </button>
      )}
    </ModalCard>
  )
}
