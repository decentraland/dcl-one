import type { ComponentPropsWithRef } from 'react'
import { GeneralLeftArrow, GeneralRightArrow } from '../../foundations/icons/general'
import styles from './NavArrow.module.css'

export type NavArrowProps = Omit<
  ComponentPropsWithRef<'button'>,
  'aria-label' | 'aria-disabled' | 'children' | 'dangerouslySetInnerHTML' | 'type'
> & {
  direction: 'left' | 'right'
  appearance?: 'filled' | 'none'
  viewport?: 'desktop' | 'mobile'
  'aria-label': string
}

export function NavArrow({
  direction,
  appearance = 'filled',
  viewport = 'desktop',
  className,
  ...props
}: NavArrowProps) {
  const Icon = direction === 'left' ? GeneralLeftArrow : GeneralRightArrow

  return (
    <button
      {...props}
      // Native disabled is the only unavailable state, and the chevron is the only content.
      aria-disabled={undefined}
      dangerouslySetInnerHTML={undefined}
      type="button"
      className={className ? `${styles.root} ${className}` : styles.root}
      data-appearance={appearance}
      data-viewport={viewport}
    >
      <Icon className={styles.icon} aria-hidden="true" />
    </button>
  )
}
