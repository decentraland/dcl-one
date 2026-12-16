import type { HTMLAttributes, ReactNode } from 'react'
import { GeneralCheckCircle } from '../../foundations/icons/general'
import styles from './Alert.module.css'

export type AlertTone = 'warning' | 'error' | 'info' | 'success'

export type AlertProps = Omit<HTMLAttributes<HTMLDivElement>, 'title' | 'role' | 'children'> & {
  /** The message's colour and role: an `error` interrupts (role `alert`), the other tones wait their turn (`status`). */
  tone?: AlertTone
  /**
   * Not in Figma: the live region's role apart from the tone, for a message that must interrupt without the error
   * colour (a price that changed before a purchase, drawn as a warning) or wait its turn in it. Defaults to the tone's.
   */
  role?: 'alert' | 'status'
  /** A bold line above the message (Figma's `show-title`). */
  title?: ReactNode
  /** The message. */
  children: ReactNode
  /** A link or button that ends the message, on its line, such as "Learn more". */
  action?: ReactNode
  /**
   * A button at the alert's end, such as "Buy ETH": the icon and the message centre against it. For a link that ends
   * the message, use `action`. Like `action`, it is inside the alert's live region, so its label can be announced with
   * the message.
   */
  control?: ReactNode
}

/**
 * An inline message inside content (Figma `alert`): a tinted box with the tone's icon, an optional title and the
 * message. It fills its container's width. For a floating notification use Toast.
 */
export function Alert({
  tone = 'info',
  role,
  title,
  children,
  action,
  control,
  className,
  ...rest
}: AlertProps) {
  return (
    <div
      {...rest}
      className={[styles.root, className].filter(Boolean).join(' ')}
      data-tone={tone}
      data-control={control != null ? '' : undefined}
      role={role ?? (tone === 'error' ? 'alert' : 'status')}
    >
      {/* In the tone's colour: the check for a success, else Figma's `general/alert`, drawn as a mask. */}
      {tone === 'success' ? <GeneralCheckCircle className={styles.check} size={20} aria-hidden="true" /> : <span className={styles.icon} aria-hidden="true" />}
      <div className={styles.content}>
        {title != null ? <p className={styles.title}>{title}</p> : null}
        <p className={styles.text}>
          {children}
          {action != null ? <> {action}</> : null}
        </p>
      </div>
      {control != null ? <div className={styles.control}>{control}</div> : null}
    </div>
  )
}
