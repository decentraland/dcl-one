import type { ElementType, ReactNode } from 'react'
import type { PolymorphicLinkProps } from '../../link.helpers'
import coin from '../../assets/credits-coin.svg'
import styles from './NavCreditsBalance.module.css'

export type NavCreditsBalanceProps<C extends ElementType = 'a'> = PolymorphicLinkProps<
  C,
  { label: ReactNode }
>

export function NavCreditsBalance<C extends ElementType = 'a'>({
  as,
  label,
  className,
  ...rest
}: NavCreditsBalanceProps<C>) {
  const Link: ElementType = as ?? 'a'
  return (
    <Link
      {...rest}
      className={[styles.root, className].filter(Boolean).join(' ')}
    >
      <img className={styles.coin} src={coin} width={20} height={20} alt="" aria-hidden="true" />
      {label}
    </Link>
  )
}
