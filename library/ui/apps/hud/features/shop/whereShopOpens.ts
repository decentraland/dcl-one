// Where the HUD's Shop buttons take the buyer. The navigation bar's and the lobby's: the in-world Shop where this
// HUD runs it (always, unless `?shop=old`), and in the mock HUD (`?mock=1`: no engine, no session to shop with),
// which draws it on a host without one too, so it can be seen; anywhere else, the web Shop in a new tab. The links
// of the other surfaces (the Backpack's SHOP, a photo's BUY, the claim-a-NAME buttons; `useShopLinks`): the in-world
// Shop where the session offers its openers, on its home, on Names or on the item; anywhere else, the web page each
// one opened before.

import { useRef } from 'react'
import { inWorldShopItem } from '@explorer-core/features/shop/shopApi'
import { withUtm } from '@explorer-core/lib/utm'
import { IN_WORLD_SHOP, siteUrl } from '@hud-host'
import { requestCloseAllPopups } from '../../design'
import { openExternal, type OpenExternalUrl } from '../gallery/reelActions'
import { useOptionalSession } from '../session/SessionContext'
import type { ShopItemKind, ShopState } from '../session/useEngineSession'

/** Whether the Shop buttons open the in-world Shop here (else the web Shop). */
export const shopInWorld = (): boolean => IN_WORLD_SHOP || new URLSearchParams(location.search).get('mock') === '1'

/** The web Shop, in a new tab. */
export function openWebShop(): void {
  window.open(withUtm(siteUrl('/shop')), '_blank', 'noopener')
}

/** The web page where a NAME is claimed. */
export const WEB_NAMES_URL = siteUrl('/marketplace/names/claim')

/** The web page where a NAME is claimed, in a new tab. */
function openWebNames(): void {
  window.open(WEB_NAMES_URL, '_blank', 'noopener')
}

export interface ShopLinks {
  /** The links open the in-world Shop here: they are actions of the HUD, not links to another page. */
  inWorld: boolean
  /** The Shop's home. */
  home: () => void
  /** Where a NAME is claimed: the Shop's Names. */
  names: () => void
  /** An item's panel in the Shop, for a Polygon collection item (`inWorldShopItem`: the kind its catalogue lists, told
   *  by the urn alone, so one the catalogue turns out not to hold opens the Shop on its catalogue, which says so); any
   *  other item's own web page (`webUrl`). */
  item: (urn: string, kind: ShopItemKind, webUrl: string) => void
}

/**
 * What a surface's Shop and claim-a-NAME links do. Where the in-world Shop opens, every popup is left first, each
 * asked as a deliberate close asks it: one that keeps itself (unsaved edits the player keeps) keeps the Shop closed.
 * `openExternalUrl` opens an item's web page where the caller was handed an opener; the session's otherwise.
 */
export function useShopLinks(openExternalUrl?: OpenExternalUrl): ShopLinks {
  // A page that draws one surface alone hands it only the part of the session that surface reads, which may hold no
  // Shop: the links are then the web's.
  const session = useOptionalSession()
  const offered: ShopState | undefined = session?.shop
  // The openers as the session offers them when the popups are gone: it may have withdrawn them while one asked.
  const shop = useRef<ShopState | undefined>(undefined)
  shop.current = offered
  const inWorld = offered?.openSection != null
  const leaveFor = (open: (shop: ShopState) => void): void => {
    void requestCloseAllPopups().then((left) => {
      if (left && shop.current != null) open(shop.current)
    })
  }
  return {
    inWorld,
    home: () => (inWorld ? leaveFor((s) => s.openSection?.('overview')) : openWebShop()),
    names: () => (inWorld ? leaveFor((s) => s.openSection?.('names')) : openWebNames()),
    item: (urn, kind, webUrl) => {
      if (offered?.openItem != null && inWorldShopItem(urn)) leaveFor((s) => s.openItem?.(urn, kind))
      else openExternal(webUrl, openExternalUrl ?? session?.openExternalUrl)
    }
  }
}
