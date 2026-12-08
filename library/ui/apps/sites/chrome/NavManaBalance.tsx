import type { ElementType, ReactNode } from 'react'
import { GeneralMana, GeneralPolygonMana } from '../../../foundations/icons/general'
import type { PolymorphicLinkProps } from '../../../link.helpers'
import { Tooltip } from '../../../components/Tooltip/Tooltip'
import styles from './NavManaBalance.module.css'

export type NavManaBalanceProps<C extends ElementType = 'a'> = PolymorphicLinkProps<
  C,
  {
    network: 'ethereum' | 'polygon'
    label: ReactNode
    tooltip?: string
  }
>

/** Sites header MANA balance, beside Credits: the network's mark and amount, linking to the wallets page. */
export function NavManaBalance<C extends ElementType = 'a'>({
  as,
  network,
  label,
  tooltip,
  className,
  ...rest
}: NavManaBalanceProps<C>) {
  const Link: ElementType = as ?? 'a'
  const Mark = network === 'polygon' ? GeneralPolygonMana : GeneralMana
  const balance = (
    <Link
      {...rest}
      className={[styles.root, className].filter(Boolean).join(' ')}
      data-network={network}
    >
      <Mark size={20} aria-hidden="true" />
      {label}
    </Link>
  )
  return tooltip ? (
    <Tooltip label={tooltip} side="bottom" keepInViewport>
      {balance}
    </Tooltip>
  ) : (
    balance
  )
}
