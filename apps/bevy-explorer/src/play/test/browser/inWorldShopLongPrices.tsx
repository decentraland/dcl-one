// A page for test/browser/inWorldShopLongPrices.browser.test.ts: the in-world Shop, in the app's iframe, laid out in a
// real browser: copies of items on Ethereum and NAMEs resold for one wei (the longest amount the Shop shows) or for a
// figure with all 18 decimals (shown with two), beside ordinary ones, and items on Polygon with no price or the longest
// discount. This page is the shell: it answers who the buyer is.
// The frame is the app: the Shop's own reads are faked there.
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@fontsource-variable/inter/index.css'
import interLatin from '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url'
import '@dcl/one-ui/foundations/colors/colors.css'
import '@dcl/one-ui/foundations/spacing/spacing.css'
import '@dcl/one-ui/foundations/layout/layout.css'
import '../../styles/global.css'
import InWorldShop from '@dcl/one-ui/apps/shop/InWorldShop'
import type { ProfileState } from '@hud/features/session/useEngineSession'
import { SessionProvider } from '@hud/features/session/SessionContext'
import type { Wearable } from '@explorer-core/engine/protocol'

const BUYER = '0x' + '33'.repeat(20)
const COLLECTION = '0x' + '11'.repeat(20)
const CREATOR = '0x' + '22'.repeat(20)
const REGISTRAR = '0x' + '55'.repeat(20)

/** The cheapest copy's price, in wei, of each item on Ethereum: one wei, all 18 decimals, and ordinary amounts. */
const ITEMS = [
  { name: 'Penny Hat', rarity: 'legendary', wei: '1' },
  { name: 'Long Cape', rarity: 'uncommon', wei: '1123456789123456789' },
  { name: 'Dragon Helmet', rarity: 'legendary', wei: '1250000000000000000000' },
  { name: 'Sky Hat', rarity: 'unique', wei: '2500000000000000000' },
  { name: 'Iron Boots', rarity: 'common', wei: '300000000000000000000' },
  { name: 'Golden Crown', rarity: 'mythic', wei: '75000000000000000000' }
] as const

/** NAMEs on resale, the same way. */
const NAMES = [
  { name: 'penny', wei: '1' },
  { name: 'longcape', wei: '1123456789123456789' },
  { name: 'mojito', wei: '1250000000000000000000' }
] as const

const rows = ITEMS.map(({ name, rarity }, i) => ({
  id: `${COLLECTION}-${i + 1}`,
  name,
  creator: CREATOR,
  contractAddress: COLLECTION,
  itemId: String(i + 1),
  category: 'wearable',
  rarity,
  network: 'ETHEREUM',
  chainId: 1,
  thumbnail: '',
  priceCredits: 0,
  price: '0',
  available: 0,
  isOnSale: false,
  urn: `urn:decentraland:ethereum:collections-v1:sample:${i + 1}`,
  data: { wearable: { category: 'hat', bodyShapes: [], isSmart: false } }
}))

/** Items on Polygon, from the listings: one whose Credits price is missing, and the longest price beside the one it replaces. */
const LISTINGS = [
  { name: 'Void Cloak', priceCredits: 0 },
  { name: 'Grand Crown', priceCredits: 888_880, compareAtCredits: 999_990 }
].map((item, i) => ({
  tradeId: null,
  listingType: 'primary',
  source: 'native',
  acquisition: 'store',
  contractAddress: COLLECTION,
  itemId: String(i + 1),
  tokenId: null,
  thumbnail: '',
  rarity: 'epic',
  category: 'wearable',
  wearableCategory: 'hat',
  creator: CREATOR,
  manaWei: null,
  available: 35,
  network: 'MATIC',
  chainId: 137,
  ...item
}))

const names = NAMES.map(({ name, wei }, i) => ({
  nft: {
    activeOrderId: `o${i}`,
    category: 'ens',
    chainId: 1,
    contractAddress: REGISTRAR,
    createdAt: 0,
    data: { ens: { subdomain: name } },
    id: `${REGISTRAR}-${i + 1}`,
    image: '',
    issuedId: null,
    itemId: null,
    name,
    network: 'ETHEREUM',
    openRentalId: null,
    owner: CREATOR,
    tokenId: String(i + 1),
    soldAt: 0,
    updatedAt: 0,
    url: ''
  },
  order: { id: `o${i}`, marketplaceAddress: '', contractAddress: REGISTRAR, tokenId: String(i + 1), owner: CREATOR, buyer: null, price: wei, status: 'open', expiresAt: 0, createdAt: 0, updatedAt: 0, network: 'ETHEREUM', chainId: 1, issuedId: null, tradeId: null },
  rental: null
}))

function shell(): void {
  addEventListener('message', (e: MessageEvent) => {
    const m = e.data as { type?: string; id?: number; method?: string } | null
    if (m?.type !== 'bevy-shell:request') return
    const answers: Record<string, unknown> = {
      'shop.capabilities': { v: 1, buyer: BUYER, wallet: 'web3', credits: true, marketplace: true, codedErrors: true },
      'shop.balance': { v: 1, credits: 2400, mana: '320500000000000000000' },
      'shop.status': [],
      'credits.capabilities': { v: 1, available: true }
    }
    const result = answers[m.method ?? '']
    ;(e.source as Window).postMessage({ type: 'bevy-shell:response', id: m.id, ...(result === undefined ? { error: 'not here' } : { result }) }, location.origin)
  })
  const frame = document.createElement('iframe')
  frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0'
  frame.src = '/'
  document.body.append(frame)
}

function app(): void {
  document.documentElement.style.setProperty('--ui-scale', '1')
  // The cards' text styles name 'Inter', which @dcl/one-ui serves from a folder this page's server may not read: the
  // same variable font, from the package above, under that name, so the prices are measured as the HUD draws them.
  const inter = new FontFace('Inter', `url(${interLatin})`, { weight: '100 900' })
  document.fonts.add(inter)
  void inter.load()
  const real = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href)
    const { pathname } = url
    if (pathname === '/internal/feature-flags') return Response.json({ flags: { 'dapps-shop-marketplace-features': true, 'dapps-shop-creator-sales': true }, variants: {} })
    if (pathname.endsWith('/v1/campaigns/active')) return Response.json({ ok: true, data: null })
    if (pathname.endsWith('/v3/catalog/items')) return Response.json({ data: rows, total: rows.length })
    if (pathname.endsWith('/v3/catalog/unified')) return Response.json({ data: LISTINGS, total: LISTINGS.length })
    // The copies on sale of the items asked for, with the cheapest one's price.
    if (pathname.endsWith('/v2/catalog')) {
      const ids = url.searchParams.getAll('id')
      const data = rows.flatMap((row, i) => (ids.includes(row.id) ? [{ ...row, minListingPrice: ITEMS[i]!.wei, minListingPriceCurrency: 'MANA' }] : []))
      return Response.json({ data, total: data.length })
    }
    if (pathname.endsWith('/v1/nfts') && url.searchParams.get('category') === 'ens') return Response.json({ data: names, total: names.length })
    if (pathname.endsWith('/dcl-lists/banned-names')) return Response.json({ data: [] })
    if (pathname.endsWith('/v1/credit-quotes')) return Response.json({ items: [], amounts: ['94'] })
    if (pathname.includes('/v1/nfts') || pathname.includes('/v3/catalog/')) return Response.json({ data: [], total: 0 })
    return pathname.startsWith('/@') || pathname.includes('/node_modules/') ? real(input, init) : new Response('', { status: 404 })
  }
  const none = (): void => {}
  const profile = { data: null, open: false, toggle: none, ownedNames: [], saving: false, saveError: null, save: none, saveNameColor: none, requestOwnedNames: none, dismissSaveError: none } as unknown as ProfileState
  const look = [{ urn: 'urn:decentraland:off-chain:base-avatars:BaseMale', category: 'body_shape' }] as Wearable[]
  createRoot(document.getElementById('root')!).render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionProvider value={{ avatarPreviewRect: null, avatarPreviewReady: false } as never}>
        <InWorldShop shop={{ open: true, toggle: none }} profile={profile} onNavigate={none} setEngineViewport={none} equipped={look} preview={none} focus={none} stage={none} nametag={none} emote={none} rotate={none} zoom={none} noEngine />
      </SessionProvider>
    </QueryClientProvider>
  )
}

if (window.parent === window) shell()
else app()
