// A page for test/browser/inWorldShopHeader.browser.test.ts: the in-world Shop over the lobby, in the app's iframe, laid
// out in a real browser. This page is the shell: it answers who the buyer is and the balances. The frame is the app: the
// Shop's own reads are faked there, with a campaign running so the header has its toggle.
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@fontsource-variable/inter/index.css'
import '@dcl/one-ui/foundations/colors/colors.css'
import '@dcl/one-ui/foundations/spacing/spacing.css'
import '@dcl/one-ui/foundations/layout/layout.css'
import '../../styles/global.css'
import InWorldShop from '@dcl/one-ui/apps/shop/InWorldShop'
import type { ProfileState } from '@hud/features/session/useEngineSession'
import { SessionProvider } from '@hud/features/session/SessionContext'
import type { Wearable } from '@explorer-core/engine/protocol'

/** What the test gives the header to hold. */
export interface HeaderCase {
  /** Over the lobby, in its modal, or full screen. */
  modal: boolean
  /** A web3 wallet has the Lands tab too. */
  wallet: 'managed' | 'web3'
  credits: number
  /** Polygon MANA, in wei. */
  mana: string
}

const BUYER = '0x' + '33'.repeat(20)
const CAMPAIGN = {
  id: 'c1',
  slug: 'jollydays',
  theme: 'holidays',
  accent: null,
  active: true,
  label: { en: 'JollyDays' },
  banner: null,
  items: [],
  collections: [{ network: 'matic', contractAddress: '0x' + '11'.repeat(20), tag: 'jollydays' }],
  events: [],
  updatedAt: 1
}

function shell(): void {
  let shown: HeaderCase
  addEventListener('message', (e: MessageEvent) => {
    const m = e.data as { type?: string; id?: number; method?: string } | null
    if (m?.type !== 'bevy-shell:request') return
    const answers: Record<string, unknown> = {
      'shop.capabilities': { v: 1, buyer: BUYER, wallet: shown.wallet, credits: true, marketplace: shown.wallet === 'web3', codedErrors: true },
      'shop.balance': { v: 1, credits: shown.credits, mana: shown.mana },
      'shop.status': [],
      'credits.capabilities': { v: 1, available: true }
    }
    const result = answers[m.method ?? '']
    ;(e.source as Window).postMessage({ type: 'bevy-shell:response', id: m.id, ...(result === undefined ? { error: 'not here' } : { result }) }, location.origin)
  })
  Object.assign(window, {
    showHeader(next: HeaderCase) {
      shown = next
      document.querySelector('iframe')?.remove()
      const frame = document.createElement('iframe')
      frame.name = JSON.stringify(next)
      frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0'
      frame.src = '/'
      document.body.append(frame)
    }
  })
}

function app(): void {
  const { modal } = JSON.parse(window.name) as HeaderCase
  document.documentElement.style.setProperty('--ui-scale', '1')
  const real = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input), location.href)
    if (pathname === '/internal/feature-flags') return Response.json({ flags: { 'dapps-shop-marketplace-features': true }, variants: {} })
    if (pathname.endsWith('/v1/campaigns/active')) return Response.json({ ok: true, data: CAMPAIGN })
    if (pathname.includes('/v3/catalog/')) return Response.json({ data: [], total: 0 })
    return pathname.startsWith('/@') || pathname.includes('/node_modules/') ? real(input, init) : new Response('', { status: 404 })
  }
  const none = (): void => {}
  const profile = { data: null, open: false, toggle: none, ownedNames: [], saving: false, saveError: null, save: none, saveNameColor: none, requestOwnedNames: none, dismissSaveError: none } as unknown as ProfileState
  const look = [{ urn: 'urn:decentraland:off-chain:base-avatars:BaseMale', category: 'body_shape' }] as Wearable[]
  createRoot(document.getElementById('root')!).render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionProvider value={{ avatarPreviewRect: null, avatarPreviewReady: false } as never}>
        <InWorldShop modal={modal} shop={{ open: true, toggle: none }} profile={profile} onNavigate={none} setEngineViewport={none} equipped={look} preview={none} focus={none} stage={none} nametag={none} emote={none} rotate={none} zoom={none} noEngine />
      </SessionProvider>
    </QueryClientProvider>
  )
}

if (window.parent === window) shell()
else app()
