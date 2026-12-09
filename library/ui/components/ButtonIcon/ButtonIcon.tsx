import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react'
import { Tooltip, type TooltipSide } from '../Tooltip/Tooltip'
import styles from './ButtonIcon.module.css'

/** The button-icon sizes, in px: xl 56, lg 48, md 40, sm 32, xs 22, xxs 16. */
export type ButtonIconSize = 'xl' | 'lg' | 'md' | 'sm' | 'xs' | 'xxs'

export type ButtonIconProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'dangerouslySetInnerHTML' | 'aria-label'
> & {
  /** The icon, drawn at the size's icon size in the button's colour. */
  icon: ReactNode
  /** The button's accessible name, which its tooltip also shows. */
  label: string
  ref?: Ref<HTMLButtonElement>
  /** Figma's `Shape`. Only Squared Dark is drawn so far: 40% black, a white 10% fill on hover. */
  shape?: 'squaredDark'
  size?: ButtonIconSize
  /** The side of the button the tooltip shows the label on, on hover and focus; `false` shows none. */
  tooltip?: TooltipSide | false
}

/**
 * Figma's button-icon: a square icon-only button. Its label is its accessible name and, unless `tooltip` is
 * `false`, the dark tooltip it shows on hover.
 */
export function ButtonIcon({
  icon,
  label,
  shape = 'squaredDark',
  size = 'md',
  tooltip = 'top',
  className,
  type = 'button',
  ...button
}: ButtonIconProps) {
  const control = (
    <button
      {...button}
      type={type}
      aria-label={label}
      className={[styles.root, className].filter(Boolean).join(' ')}
      data-shape={shape}
      data-size={size}
    >
      <span className={styles.icon} aria-hidden="true">
        {icon}
      </span>
    </button>
  )
  if (tooltip === false) return control
  return (
    <Tooltip label={label} side={tooltip} surface="dark-bold" labelChild>
      {control}
    </Tooltip>
  )
}
