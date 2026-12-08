import type { InputHTMLAttributes, Ref } from 'react'
import styles from './Radio.module.css'

export type RadioSize = 'sm' | 'md' | 'lg'
export type RadioVariant = 'outline' | 'filled'

export type RadioControlProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'type' | 'role' | 'children' | 'dangerouslySetInnerHTML' | 'size' | 'aria-checked'
> & {
  size?: RadioSize
  variant?: RadioVariant
  ref?: Ref<HTMLInputElement>
}

export type RadioProps = RadioControlProps &
  (
    | { 'aria-label': string; 'aria-labelledby'?: string }
    | { 'aria-label'?: string; 'aria-labelledby': string }
  )

/** The native input supplies group selection, arrow keys, form submission and the disabled state. */
export function RadioControl({
  size = 'md',
  variant = 'outline',
  className,
  ...input
}: RadioControlProps) {
  return (
    <span
      className={[styles.root, className].filter(Boolean).join(' ')}
      data-size={size}
      data-variant={variant}
    >
      <input {...input} type="radio" className={styles.input} />
      <span className={styles.halo} aria-hidden="true" />
      <span className={styles.ring} aria-hidden="true" />
    </span>
  )
}

export function Radio(props: RadioProps) {
  return <RadioControl {...props} />
}
