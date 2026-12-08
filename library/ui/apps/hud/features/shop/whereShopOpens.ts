
import { withUtm } from '@explorer-core/lib/utm'
import { IN_WORLD_SHOP, siteUrl } from '@hud-host'

export const shopInWorld = (): boolean => IN_WORLD_SHOP || new URLSearchParams(location.search).get('mock') === '1'

export function openWebShop(): void {
  window.open(withUtm(siteUrl('/shop')), '_blank', 'noopener')
}
