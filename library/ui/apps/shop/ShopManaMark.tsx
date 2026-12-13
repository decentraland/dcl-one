import { useCurrencyTip } from '../../components/CurrencyTip/CurrencyTip'
import { GeneralMana, GeneralPolygonMana } from '../../foundations/icons/general'

type ShopManaMarkProps = {
  network?: 'ethereum' | 'polygon' | 'matic'
  /** The amount's chain, when known: its tip names it (Sepolia and Polygon Amoy too), where the art shows only the network. */
  chainId?: number | null
  size?: number
  className?: string
}

/**
 * A MANA amount's mark for its network. `data-network` names the one drawn (`polygon`, Matic's too, else `ethereum`).
 * Under CurrencyTips it names its MANA on hover ("MANA on Polygon").
 */
export function ShopManaMark({ network = 'ethereum', chainId, size = 16, className }: ShopManaMarkProps) {
  const polygon = network === 'polygon' || network === 'matic'
  const Icon = polygon ? GeneralPolygonMana : GeneralMana
  const { ref, tip } = useCurrencyTip({ network, chainId })
  return (
    <>
      <Icon ref={ref} size={size} className={className} aria-hidden="true" data-network={polygon ? 'polygon' : 'ethereum'} />
      {tip}
    </>
  )
}
