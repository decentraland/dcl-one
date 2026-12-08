// What the in-world Shop takes from its host page as `@shop-host`. The /play host's is apps/bevy-explorer/src/play/shopHost.ts.

import type { ComponentType } from 'react'
import type { ShopClient } from '@shop/api/shop'
import type { Opts } from '@shop/discovery/api'
import type { HostShopFlags, RemoteFlagsAnswer } from '@shop/discovery/lib/rolloutFlags'
import type { ChainReader } from '@shop/land/read'
import type { ChainId } from '@shop/model/chain'

export interface ShopHostContract {
  shopClient: () => ShopClient
  /** Signs as exactly this account or sends nothing, never an unsigned request. */
  accountShopClient: (address: string) => ShopClient
  shopReads: (signal?: AbortSignal) => Opts
  hostOr: (key: keyof HostShopFlags, remote: boolean | null) => boolean | null
  readRemoteFlags: (signal?: AbortSignal, app?: string) => Promise<RemoteFlagsAnswer>
  primeRemoteFlags: (flags: Record<string, boolean> | null, variants?: Record<string, string>) => void
  landChainId: () => ChainId
  rpcReader: (chainId: number) => ChainReader
  readBannedNames: (signal?: AbortSignal) => Promise<string[]>
  CreditMark: ComponentType<{ size?: number; className?: string }>
}
