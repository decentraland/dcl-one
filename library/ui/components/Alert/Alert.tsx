import type { HTMLAttributes, ReactNode } from 'react'
import { GeneralCheck, GeneralCheckCircle, GeneralInfoButton, GeneralWarningError } from '../../foundations/icons/general'
import styles from './Alert.module.css'

export type AlertTone = 'warning' | 'error' | 'info' | 'success'

type AlertBase = Omit<HTMLAttributes<HTMLDivElement>, 'title' | 'role' | 'children'> & {
  /** The message's colour and role: an `error` interrupts (role `alert`), the other tones wait their turn (`status`). */
  tone?: AlertTone
  /**
   * Not in Figma: the live region's role apart from the tone, for a message that must interrupt without the error
   * colour (a price that changed before a purchase, drawn as a warning) or wait its turn in it. `note` is no live region:
   * for a message that changes with each key the visitor types. Defaults to the tone's.
   */
  role?: 'alert' | 'status' | 'note'
  /**
   * `lg` is the notice a purchase ends on (Figma "Purchase completed"): a 2px rim in the tone's colour, a 44px icon centred
   * against the message and 20px text. At 767px and narrower the icon is over the message, in 16px.
   */
  size?: 'lg'
  /** An icon in place of the tone's. Decorative: the message says what it means. */
  icon?: ReactNode
  /** A bold line above the message (Figma's `show-title`). */
  title?: ReactNode
  /** The message. */
  children: ReactNode
  /** A link or button that ends the message, on its line, such as "Learn more". */
  action?: ReactNode
}

export type AlertProps = AlertBase &
  (
    | {
        /**
         * One short button at the alert's end, such as "Buy ETH", which stays beside the message at every width: the icon
         * and the message centre against it. For two buttons, or a label that would leave the message no room on a phone,
         * use `actions`; for a link that ends the message, `action`. Like `action`, it is inside the alert's live region,
         * so its label can be announced with the message.
         */
        control?: ReactNode
        actions?: undefined
      }
    | {
        /**
         * One or more buttons of the alert, such as "Back to cart" and "Try again": at its end while the message keeps
         * 240px beside them, and otherwise under the message, sharing its width. It goes by the alert's own width, so a
         * narrow dialog on a wide screen has them under it too. For one short button that never drops, use `control`. They
         * are inside the alert's live region, as `control` is.
         */
        actions?: ReactNode
        control?: undefined
      }
  )

/** Each tone's icon in Figma's `alert`. A warning's `general/alert` is drawn as a mask, in the tone's colour. */
const ICONS = { error: GeneralWarningError, info: GeneralInfoButton, success: GeneralCheck, warning: null }

/**
 * An inline message inside content (Figma `alert`): a tinted box with the tone's icon, an optional title and the
 * message. It fills its container's width. For a floating notification use Toast.
 */
export function Alert({
  tone = 'info',
  role,
  size,
  icon,
  title,
  children,
  action,
  control,
  actions,
  className,
  ...rest
}: AlertProps) {
  const Icon = tone === 'success' && size === 'lg' ? GeneralCheckCircle : ICONS[tone]
  const message = (
    <>
      {icon != null ? (
        <span className={styles.custom} aria-hidden="true">{icon}</span>
      ) : Icon ? (
        <Icon className={styles.drawn} size={20} aria-hidden="true" />
      ) : (
        <span className={styles.icon} aria-hidden="true" />
      )}
      <div className={styles.content}>
        {title != null ? <p className={styles.title}>{title}</p> : null}
        <p className={styles.text}>
          {children}
          {action != null ? <> {action}</> : null}
        </p>
      </div>
    </>
  )
  return (
    <div
      {...rest}
      className={[styles.root, className].filter(Boolean).join(' ')}
      data-tone={tone}
      data-size={size}
      data-control={control != null ? '' : undefined}
      data-actions={actions != null ? '' : undefined}
      role={role ?? (tone === 'error' ? 'alert' : 'status')}
    >
      {actions != null ? (
        <>
          <div className={styles.message}>{message}</div>
          <div className={styles.actions}>{actions}</div>
        </>
      ) : (
        message
      )}
      {control != null ? <div className={styles.control}>{control}</div> : null}
    </div>
  )
}
