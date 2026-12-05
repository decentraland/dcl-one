import { forwardRef } from 'react'
import type { ComponentPropsWithoutRef, ForwardedRef } from 'react'
import { Button as SharedButton } from '@dcl/one-ui'
import type { CreatorWebButtonSize, CreatorWebButtonVariant } from '@dcl/one-ui'

export type ButtonVariant = CreatorWebButtonVariant
export type ButtonSize = CreatorWebButtonSize

type Look = { variant?: ButtonVariant; size?: ButtonSize; loading?: boolean }
type Props =
  | (Look & { as?: 'button' } & Omit<ComponentPropsWithoutRef<'button'>, 'dangerouslySetInnerHTML'>)
  | (Look & { as: 'a'; href: string; disabled?: boolean } & Omit<ComponentPropsWithoutRef<'a'>, 'dangerouslySetInnerHTML' | 'type'>)

export const Button = forwardRef<HTMLAnchorElement | HTMLButtonElement, Props>((props, ref) => {
  if (props.as === 'a') {
    const { as: _as, children, ...anchor } = props
    return (
      <SharedButton {...anchor} appearance="creator-web" ref={ref as ForwardedRef<HTMLAnchorElement>}>
        {typeof children === 'boolean' ? '' : children ?? ''}
      </SharedButton>
    )
  }
  const { as: _as, children, ...button } = props
  return (
    <SharedButton {...button} appearance="creator-web" ref={ref as ForwardedRef<HTMLButtonElement>}>
      {typeof children === 'boolean' ? '' : children ?? ''}
    </SharedButton>
  )
})
