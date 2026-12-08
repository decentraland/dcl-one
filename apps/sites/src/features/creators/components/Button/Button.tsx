import { forwardRef } from 'react'
import type {
  ComponentPropsWithoutRef,
  ElementType,
  ForwardedRef,
  MouseEventHandler,
  ReactElement,
  ReactNode
} from 'react'
import { cx } from '@/data/lib/creators/cx'
import styles from './Button.module.css'

export type ButtonVariant = 'primary' | 'gradient' | 'secondary' | 'dark' | 'glass' | 'light' | 'ghost'
export type ButtonSize = 'md' | 'sm' | 'icon' | 'compact' | 'lg' | 'hero'

type ButtonOwnProps = {
  variant?: ButtonVariant
  size?: ButtonSize
  loading?: boolean
  disabled?: boolean
  children?: ReactNode
  className?: string
  // Pinned explicitly so it stays typed when the polymorphic element type widens to ElementType.
  onClick?: MouseEventHandler<HTMLElement>
}

type ButtonProps<C extends ElementType> = ButtonOwnProps & { as?: C } & Omit<
    ComponentPropsWithoutRef<C>,
    keyof ButtonOwnProps | 'as'
  >

function ButtonInner<C extends ElementType = 'button'>(
  { as, variant = 'primary', size = 'md', loading = false, disabled, className, children, ...rest }: ButtonProps<C>,
  ref: ForwardedRef<Element>
) {
  // Polymorphic `as` + ref can't be statically reconciled, so the strict typing lives on the exported signature.
  const Root: ElementType = as ?? 'button'
  return (
    <Root
      ref={ref}
      className={cx(styles.root, className)}
      data-variant={variant}
      data-size={size}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <span className={styles.spinner} data-testid="button-spinner" aria-hidden /> : children}
    </Root>
  )
}

export const Button = forwardRef(ButtonInner) as <C extends ElementType = 'button'>(
  props: ButtonProps<C> & { ref?: ForwardedRef<Element> }
) => ReactElement
