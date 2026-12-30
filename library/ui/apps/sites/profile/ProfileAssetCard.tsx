import { Button, ShopCard, ShopCardPrice, type ShopCardProps } from '../../../index'
import { GeneralName } from '../../../foundations/icons'

import type { MouseEvent } from 'react'
import { categoryGlyph, collectibleBadges, ViewItemAction } from './collectibles'
import { useProfileCopy } from './profile-copy'

type Navigate = (href: string) => (event: MouseEvent<HTMLAnchorElement>) => void

type Asset = {
  name: string
  image?: string
  category: string
  rarity?: ShopCardProps['rarity']
  price?: string
  network: 'ethereum' | 'polygon'
  traits: { category?: string; bodyShapes: readonly string[]; isSmart: boolean }
}

/** A NAME's View (its token page) and Transfer (its token's transfer page). */
export function NameActions({
  name,
  view,
  navigate
}: {
  name: string
  view: string
  navigate: Navigate
}) {
  const copy = useProfileCopy()
  const transfer = `${view}/transfer`
  return (
    <>
      <Button
        href={view}
        onClick={navigate(view)}
        variant="outline"
        size="md"
        aria-label={copy.viewItem(name)}
      >
        {copy.view}
      </Button>
      <Button
        href={transfer}
        onClick={navigate(transfer)}
        size="md"
        aria-label={copy.transferItemLabel(name)}
      >
        {copy.transfer}
      </Button>
    </>
  )
}

export function AssetCard({
  asset,
  creator,
  href,
  navigate,
  linkComponent
}: {
  asset: Asset
  creator?: ShopCardProps['creator']
  href: string
  navigate: Navigate
  linkComponent: ShopCardProps['linkComponent']
}) {
  const copy = useProfileCopy().collectibles
  return (
    <ShopCard
      name={asset.name}
      creator={creator}
      image={asset.image}
      // The catalogue has no image for a NAME.
      placeholder={asset.category === 'ens' ? <GeneralName size={64} /> : undefined}
      rarity={asset.rarity}
      price={
        asset.price ? (
          <ShopCardPrice kind="mana" amount={asset.price} network={asset.network} />
        ) : undefined
      }
      categoryIcon={categoryGlyph(asset.traits.category, copy)}
      badges={collectibleBadges(asset.traits, copy)}
      href={href}
      linkComponent={linkComponent}
      variant="catalogue"
      headingLevel={3}
      actions={
        asset.category === 'ens' ? (
          <NameActions name={asset.name} view={href} navigate={navigate} />
        ) : (
          <ViewItemAction href={href} onNavigate={navigate(href)} name={asset.name} />
        )
      }
    />
  )
}
