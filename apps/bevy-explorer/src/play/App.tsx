// /play's HUD: the shared one (library/ui/apps/hud/App.tsx) with the shared drivers, the in-world
// Shop page (`?shop=old` keeps the catalogue while it is retired) and the HUD's one server-state cache.
import { lazy, Suspense, useState, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { HudApp, type HudShopProps } from '@hud/App'
import { Spinner } from '@dcl/one-ui'
import { MainMenuShell } from '@hud/features/menu/MainMenuShell'
import { BackpackModal } from '@hud/features/backpack/BackpackModal'
import { ShopPage } from '@hud/features/shop/ShopPage'
import { BridgeClient } from '@explorer-core/engine/bridge'
import { EngineDriver } from '@explorer-core/engine/EngineDriver'
import { IN_WORLD_SHOP } from '@dcl/one-ui/apps/shop/entry'
import { inShell } from '@explorer-core/lib/shell'
import type { ItemPurchaseItem } from '@explorer-core/engine/generated'
import type { OpenItemPurchase } from '@hud/features/session/useEngineSession'
import styles from './styles/ShopLoading.module.css'

// The in-world Shop, loaded only when it is first opened. lazy() keeps a failed load, so a crash
// swaps in a fresh one for the next open.
const loadInWorldShop = () => lazy(() => import('@dcl/one-ui/apps/shop/InWorldShop'))
let InWorldShop = /* @__PURE__ */ loadInWorldShop()

// A purchase a scene asked for runs where the in-world Shop buys: in the web shell, which holds the
// wallet. Its code loads with the first such request.
const purchaseSceneItem =
  IN_WORLD_SHOP && inShell ? async (item: ItemPurchaseItem) => (await import('@dcl/one-ui/apps/shop/scenePurchase')).purchaseSceneItem(item) : undefined
// The passport's BUY opens the same purchase there, over the passport.
const openItemPurchase: OpenItemPurchase | undefined =
  IN_WORLD_SHOP && inShell ? async (item, input, onBackpack, signal) => (await import('@dcl/one-ui/apps/shop/scenePurchase')).openItemPurchase(item, input, onBackpack, signal) : undefined

// The HUD's one server-state cache (docs/web-app-standards.md, "QueryClient"), with the reference defaults.
function Providers({ children }: { children: ReactNode }): React.JSX.Element {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } }))
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

// Keep the menu and its close action available while the first Shop chunk loads.
function ShopLoading({ session, onNavigate, modal }: HudShopProps): React.JSX.Element | null {
  if (!session.shop.open) return null
  const profile = session.profile.data
  const loading = (
    <div className={styles.loading} role="status" aria-label="Loading Shop">
      <Spinner variant="thick" size={64} />
    </div>
  )
  return modal ? (
    <BackpackModal label="Shop" size="wide" onClose={() => session.shop.toggle()}>
      {loading}
    </BackpackModal>
  ) : (
    <MainMenuShell
      active="shop"
      profileName={profile?.name}
      profilePicture={profile?.picture}
      profileAddress={profile?.address}
      profileClaimed={profile?.hasClaimedName}
      onNavigate={onNavigate}
      onClose={() => session.shop.toggle()}
    >
      {loading}
    </MainMenuShell>
  )
}

function Shop(props: HudShopProps): React.JSX.Element | null {
  const { session, onNavigate, mock, modal } = props
  // mounted for good once the Shop is first opened (unless `?shop=old`)
  const [wanted, setWanted] = useState(false)
  if (IN_WORLD_SHOP && !wanted && session.shop.open) setWanted(true)
  if (!IN_WORLD_SHOP) return <ShopPage shop={session.shop} profile={session.profile} onNavigate={onNavigate} />
  if (!wanted) return null
  return (
    <Suspense fallback={<ShopLoading {...props} />}>
      <InWorldShop
        shop={session.shop}
        profile={session.profile}
        onNavigate={onNavigate}
        setEngineViewport={session.setEngineViewport}
        equipped={session.backpack.equipped}
        preview={session.backpack.preview}
        focus={session.backpack.focus}
        stage={session.backpack.stage}
        nametag={session.backpack.nametag}
        emote={session.backpack.emote}
        rotate={session.backpack.rotate}
        zoom={session.backpack.zoom}
        noEngine={mock}
        modal={modal}
        previewReady={session.avatarPreviewReady}
        jumpIn={session.map.teleportToPlace}
        forceRender={session.backpack.forceRender}
      />
    </Suspense>
  )
}

export function App(): React.JSX.Element {
  return (
    <HudApp
      createEngineDriver={(rpc) => new EngineDriver(rpc)}
      createBridgeClient={() => new BridgeClient()}
      ShopPage={Shop}
      purchaseSceneItem={purchaseSceneItem}
      openItemPurchase={openItemPurchase}
      onShopCrash={() => {
        if (IN_WORLD_SHOP) InWorldShop = loadInWorldShop()
      }}
      Providers={Providers}
    />
  )
}
