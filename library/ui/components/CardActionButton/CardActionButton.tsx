import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from 'react'
import { GeneralLike, GeneralLikeFilled } from '../../foundations/icons/general'
import styles from './CardActionButton.module.css'

type ToggleAppearance = {
  appearance: 'toggle'
  size?: 'xl' | 'lg' | 'md' | 'sm'
  viewport?: 'desktop' | 'mobile' | 'responsive'
  /** Shows the idle background. */
  container?: boolean
  /** The glyph's size in px, where a card's design nests a larger glyph than the size's own. */
  iconSize?: 16 | 20 | 24
}

type BaseProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  'aria-label': string
  icon?: ReactNode
}

export type CardActionButtonProps = BaseProps &
  (
    | {
        appearance?: 'legacy'
        size?: 'md' | 'sm'
        viewport?: never
        container?: never
        iconSize?: never
        pressedIcon?: never
      }
    | (ToggleAppearance & {
        /** Icon used when the toggle is on. */
        pressedIcon?: ReactNode
      })
  )

/** An icon-only card action. Persistent toggles expose their state via aria-pressed. */
export function CardActionButton({
  appearance = 'legacy',
  icon,
  size,
  className,
  type = 'button',
  viewport = 'desktop',
  container = true,
  iconSize,
  pressedIcon,
  ...rest
}: CardActionButtonProps) {
  const toggle = appearance === 'toggle'
  const pressed = rest['aria-pressed'] === true || rest['aria-pressed'] === 'true'
  // A busy toggle is disabled while its request runs, and still shows the state it holds.
  const showPressed = toggle && pressed
  const DefaultIcon = showPressed ? GeneralLikeFilled : GeneralLike
  return (
    <button
      {...rest}
      type={type}
      className={[styles.root, !toggle && size === 'sm' && styles.sm, className].filter(Boolean).join(' ')}
      data-appearance={toggle ? 'toggle' : undefined}
      data-size={toggle ? (size ?? 'lg') : undefined}
      data-viewport={toggle ? viewport : undefined}
      data-container={toggle ? container : undefined}
      data-icon-size={toggle ? iconSize : undefined}
    >
      {(showPressed ? pressedIcon : undefined) ??
        icon ?? <DefaultIcon className={styles.icon} focusable="false" aria-hidden="true" />}
    </button>
  )
}

export type CardActionLinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'children' | 'href'> & {
  'aria-label': string
  href: string
  icon: ReactNode
} & (Omit<ToggleAppearance, 'container'> | { appearance?: 'legacy'; size?: never; viewport?: never; iconSize?: never })

/** A card action that opens a URL and retains native link behavior. */
export function CardActionLink({
  icon,
  className,
  appearance,
  size = 'lg',
  viewport = 'desktop',
  iconSize,
  ...rest
}: CardActionLinkProps) {
  return (
    <a
      {...rest}
      className={[styles.root, className].filter(Boolean).join(' ')}
      data-appearance={appearance === 'toggle' ? appearance : undefined}
      data-size={appearance === 'toggle' ? size : undefined}
      data-viewport={appearance === 'toggle' ? viewport : undefined}
      data-icon-size={appearance === 'toggle' ? iconSize : undefined}
    >
      {icon}
    </a>
  )
}
