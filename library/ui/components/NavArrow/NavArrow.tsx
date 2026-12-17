import type { ComponentPropsWithRef } from 'react'
import { GeneralLeftArrow, GeneralRightArrow } from '../../foundations/icons/general'
import styles from './NavArrow.module.css'

export type NavArrowProps = Omit<
  ComponentPropsWithRef<'button'>,
  'aria-label' | 'aria-disabled' | 'children' | 'dangerouslySetInnerHTML' | 'type'
> & {
  direction: 'left' | 'right'
  /**
   * `filled` sits on Transparencies/White 10, `none` has no container. `gold` is Figma's `background=gold`
   * (viewport=explorer): a 36px arrow on the Explorer calendar's day bar, no fill at rest and a gold one
   * under the pointer and while pressed.
   */
  appearance?: 'filled' | 'none' | 'gold'
  /** `responsive` draws the mobile arrow below 768px and the desktop one from 768px up. */
  viewport?: 'desktop' | 'mobile' | 'responsive'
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
