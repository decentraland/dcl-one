import { GeneralMana, GeneralPolygonMana } from '../../foundations/icons/general'

type ShopManaMarkProps = {
  network?: 'ethereum' | 'polygon' | 'matic'
  size?: number
  className?: string
}

/** A MANA amount's mark for its network. `data-network` names the one drawn (`polygon`, Matic's too, else `ethereum`). */
export function ShopManaMark({ network = 'ethereum', size = 16, className }: ShopManaMarkProps) {
  const polygon = network === 'polygon' || network === 'matic'
  const Icon = polygon ? GeneralPolygonMana : GeneralMana
  return <Icon size={size} className={className} aria-hidden="true" data-network={polygon ? 'polygon' : 'ethereum'} />
}
