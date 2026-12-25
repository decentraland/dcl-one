// The CreditsManager an in-world purchase may spend through: a fact of the deployment, not of the
// server's answer. It is the Shop address book's manager for the chain, the one the web checkout spends
// through too, so the shell and the rails can't disagree. The document's settlement pair takes precedence
// over the build pair. The dedicated manager must match the Shop server's CREDITS_MANAGER_CONTRACT.
// Without a dedicated manager the book uses the registry manager, which the server refuses
// to issue credits for, so nothing can be spent until one is set. A credit the server authorizes for any
// other manager is refused at signing (./walletGuard), before it reaches the wallet.

import { settlementChainId } from '@dcl/one-ui/apps/shop/checkout/chain/config'
import { chainContracts } from '@dcl/one-ui/apps/shop/checkout/chain/contracts'
import type { ChainId } from '@shop/model/chain'

export interface TrustedManager {
  chainId: number
  /** Lowercase. */
  address: string
  /** The EIP-712 domain the manager signs meta-transactions under. */
  name: string
  version: string
}

export function trustedCreditsManager(chainId: number = settlementChainId()): TrustedManager | null {
  const book = chainContracts(chainId as ChainId)?.creditsManager
  if (!book) return null
  return { chainId, address: book.address.toLowerCase(), name: book.name, version: book.version }
}
