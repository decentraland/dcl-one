
export const STARTUP_LOBBY_PAGES: readonly string[] = ['backpack', 'settings', 'communities', 'map', 'places', 'events', 'shop', 'gallery', 'profile']

export type MenuPageRoute = 'toggle' | 'closeAll' | 'drop' | 'webShop'

export function menuPageRoute(phase: string, page: string, inWorldShop: boolean): MenuPageRoute {
  if (phase !== 'lobby') return 'toggle'
  if (page === 'lobby') return 'closeAll'
  if (!STARTUP_LOBBY_PAGES.includes(page)) return 'drop'
  return page === 'shop' && !inWorldShop ? 'webShop' : 'toggle'
}
