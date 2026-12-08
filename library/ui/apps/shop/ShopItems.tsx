// Item cards and item panel fed from the HUD, priced by the web Shop's card rule.

import { useEffect, useReducer } from 'react'
import { cardPrice, type CardPrice } from '@shop/discovery/cardPrice'
import { catalogNetwork, type CatalogItem } from '@shop/discovery/lib/catalogItem'
import { MAX_SUPPLY } from '@shop/discovery/lib/rarity'
import { isSaleActive, saleDiscountPct } from '@shop/discovery/lib/sale'
import { parseManaWei } from '@shop/model/money'
import { SIGNED_OUT } from '@shop/model/settlement'
import { GeneralMapPin, MaskIcon, ShopCard as CatalogueCard } from '@dcl/one-ui'
import { shortAddr, userColor } from '@explorer-core/lib/identity'
import emotesIcon from '@hud/assets/backpack/icon-emotes.webp'
import { CategoryIcon } from '@hud/features/backpack/categoryIcons'
import { useProfile } from '@hud/features/session/profileStore'
import { useItemEntity } from './itemEntity'
import type { ShopLand } from './landsQuery'
import { tryOnUrn, webShopUrl } from './itemLinks'
import { buyableInWorld, PriceTag, ShopCardActions, ShopItemPanel, type PressedWith } from './ui'

const CATEGORY_NAMES: Record<string, string> = { hands_wear: 'Handwear', body_shape: 'Body shape', upper_body: 'Upper body', lower_body: 'Lower body', top_head: 'Top head', facial_hair: 'Facial hair' }
const categoryName = (c: string): string => CATEGORY_NAMES[c] ?? c.replace(/[_-]+/g, ' ')

function manaNetwork(item: CatalogItem): 'ethereum' | 'polygon' {
  return catalogNetwork(item) === 'ETHEREUM' ? 'ethereum' : 'polygon'
}

/**
 * Price as the card and panel show it, with the sale tag ("-20%"). An ended sale, or one with no end time, shows the price
 * before it. Judged at each render; a running sale redraws at its end.
 */
export function useShownPrice(item: CatalogItem): { price: CardPrice; tag?: string } {
  const price = cardPrice(item, SIGNED_OUT)
  const [tick, redraw] = useReducer((n: number) => n + 1, 0)
  const resale = item.tokenId != null || item.listingType === 'secondary'
  const sale = price.kind === 'credits' && price.compareAt != null && !resale ? { priceCredits: price.credits, compareAtCredits: price.compareAt, saleEndsAt: item.saleEndsAt } : null
  const end = item.saleEndsAt
  // A malformed end is no sale: it would pass the expiry check and redraw forever.
  const live = sale != null && (end == null || Number.isFinite(end)) && isSaleActive(sale, Date.now())
  useEffect(() => {
    if (!live || end == null) return
    const left = end - Date.now()
    if (!(left > 0)) {
      redraw()
      return
    }
    // setTimeout caps at 2^31-1 ms; a later end is re-checked then.
    const timer = setTimeout(redraw, Math.min(left + 50, 2_147_000_000))
    return () => clearTimeout(timer)
  }, [live, end, tick])
  if (price.kind !== 'credits' || price.compareAt == null) return { price }
  if (resale) return { price: { ...price, compareAt: null } }
  if (!live) return { price: { ...price, credits: price.compareAt, compareAt: null } }
  return { price, tag: `-${saleDiscountPct(price.compareAt, price.credits)}%` }
}

function itemIcon(item: CatalogItem, size: number): React.ReactNode {
  if (item.category === 'emote') return <MaskIcon src={emotesIcon} size={size} />
  const category = item.wearableCategory ?? item.category
  return category ? <CategoryIcon category={category} size={size} /> : undefined
}

export function ShopCard({
  item,
  selected,
  triedOn,
  lookKnown,
  onSelect,
  onTryOn,
  onOpenOnWeb,
  onBuy,
  emoteTryOn = false
}: {
  item: CatalogItem
  selected: boolean
  triedOn: boolean
  lookKnown: boolean
  onSelect: () => void
  onTryOn: () => void
  onOpenOnWeb: () => void
  onBuy: (input: PressedWith) => void
  emoteTryOn?: boolean
}): React.JSX.Element {
  const creator = useProfile(item.creator)
  const creatorName = creator?.name || shortAddr(item.creator)
  // Signed out: credits for primary sales, MANA for resales; a web3 buyer's MANA price waits for the Buy flow's wallet bridge.
  const { price, tag } = useShownPrice(item)
  const emote = item.category === 'emote'
  return (
    <CatalogueCard
      name={item.name}
      image={item.thumbnail}
      rarity={item.rarity ?? 'base'}
      creator={{ name: creatorName, picture: creator?.picture }}
      price={<PriceTag price={price} size={16} network={manaNetwork(item)} />}
      discount={tag}
      categoryIcon={item.category === 'emote' || item.wearableCategory != null ? itemIcon(item, 16) : undefined}
      selected={selected || triedOn}
      onSelect={onSelect}
      actions={
        <ShopCardActions
          tryOn={
            tryOnUrn(item) == null || (emote && !emoteTryOn)
              ? undefined
              : {
                  label: triedOn ? (emote ? 'STOP' : 'TAKE OFF') : 'TRY ON',
                  // An emote plays over any look; a wearable needs the look it swaps a piece of.
                  disabled: !emote && !lookKnown,
                  title: emote || lookKnown ? undefined : 'Loading your look…',
                  onClick: onTryOn
                }
          }
          buyInWorld={buyableInWorld(price)}
          onBuy={onBuy}
          onView={webShopUrl(item) != null ? onOpenOnWeb : undefined}
        />
      }
    />
  )
}

/**
 * A LAND on sale (Figma explorer-shop-card, type=land): its map, a pin in the corner, "Parcel x,y" or the estate's name,
 * its owner and its MANA price, with no rarity tag. Selecting it offers its page on the web Shop, where LAND is bought.
 */
export function LandCard({ land, onSelect }: { land: ShopLand; onSelect: () => void }): React.JSX.Element {
  const owner = useProfile(land.owner)
  return (
    <CatalogueCard
      name={land.name}
      image={land.image ?? undefined}
      creator={{ name: owner?.name || shortAddr(land.owner), picture: owner?.picture }}
      price={land.priceWei != null ? <PriceTag price={{ kind: 'mana', mana: land.priceWei, reasons: [] }} size={16} network={land.network} /> : undefined}
      categoryIcon={<GeneralMapPin size={16} aria-hidden="true" />}
      onSelect={onSelect}
    />
  )
}

export function CreatorName({ address }: { address: string }): React.JSX.Element {
  const creator = useProfile(address)
  return <>{creator?.name || shortAddr(address)}</>
}

export function categoryGlyph(category: string | undefined, size: number): React.ReactNode {
  if (category === 'emote') return <MaskIcon src={emotesIcon} size={size} />
  return category ? <CategoryIcon category={category} size={size} /> : undefined
}

export function SelectedItemPanel({
  item,
  showMana = false,
  onClose,
  onOpenOnWeb,
  onBuy,
  onAddToCart,
  saved = false,
  onSave
}: {
  item: CatalogItem
  /** Shows the MANA equivalent under a credits price, when the buyer sees MANA. */
  showMana?: boolean
  onClose: () => void
  onOpenOnWeb: () => void
  onBuy: (input: PressedWith) => void
  /** Absent while the cart can't take the item. */
  onAddToCart?: () => void
  saved?: boolean
  /** Absent until favourites are read. */
  onSave?: () => void
}): React.JSX.Element {
  const creator = useProfile(item.creator)
  const entity = useItemEntity(tryOnUrn(item))
  const rarity = item.rarity || 'base'
  const max = MAX_SUPPLY[rarity]
  const creatorName = creator?.name || shortAddr(item.creator)
  const { price, tag } = useShownPrice(item)
  return (
    <ShopItemPanel
      name={item.name}
      thumbnail={item.thumbnail}
      rarity={rarity}
      icon={itemIcon(item, 28)}
      price={price}
      discount={tag}
      network={manaNetwork(item)}
      manaPrice={showMana ? parseManaWei(item.manaWei ?? null) : null}
      stock={item.available != null && max != null ? `${item.available}/${max}` : undefined}
      creator={{ name: creatorName, picture: creator?.picture, color: userColor(item.creator, creatorName, creator?.hasClaimedName) }}
      description={entity.data?.description}
      hides={(entity.data?.hides ?? []).map((h) => ({ key: h, label: categoryName(h), icon: <CategoryIcon category={h} size={16} /> }))}
      onClose={onClose}
      onOpenOnWeb={webShopUrl(item) != null ? onOpenOnWeb : undefined}
      onBuy={onBuy}
      onAddToCart={onAddToCart}
      saved={saved}
      onSave={onSave}
    />
  )
}
