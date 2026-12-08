
import type { CatalogItem } from '@shop/discovery/lib/catalogItem'
export { tryOnUrn } from '@shop/detail/lib/tryOn'
import { landChainId } from '@shop-host'
import { landNetwork } from '@shop/land/contracts'
import { nameTokenIdOf } from '@shop/names/name'
import { siteUrl } from '@hud-host'
import { withUtm } from '@explorer-core/lib/utm'

export function webShopUrl(item: CatalogItem): string | null {
  if (!item.itemId) return null
  return withUtm(siteUrl(`/shop/item/${encodeURIComponent(item.contractAddress.toLowerCase())}/${encodeURIComponent(item.itemId)}`))
}

export function webOutfitUrl(outfitId: string): string {
  return withUtm(siteUrl(`/shop/items/outfits/${encodeURIComponent(outfitId)}`))
}

export function webNameUrl(name: string): string {
  return withUtm(siteUrl(`/shop/names?name=${encodeURIComponent(name)}`))
}

export function webTokenUrl(contract: string, tokenId: string): string {
  return withUtm(siteUrl(`/shop/token/${encodeURIComponent(contract.toLowerCase())}/${encodeURIComponent(tokenId)}`))
}

export function webNameOfferUrl(name: string): string {
  return withUtm(siteUrl(`/shop/token/${landNetwork(landChainId()).nameRegistrar}/${nameTokenIdOf(name)}/bid`))
}
