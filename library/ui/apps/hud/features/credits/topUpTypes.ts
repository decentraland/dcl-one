// The Buy Credits panel's contract: what the host that draws it (the Sites /play web shell) shows in it, and what
// the buyer's actions call back. The panel is UI only; the host lists the packs, starts the payment and watches it.

export interface TopUpPack {
  id: string
  usd: number
  credits: number
  bestValue?: boolean
  artUrl?: string
}

export type CreditsTopUpView =
  | { step: 'loading' }
  | { step: 'packs'; packs: TopUpPack[]; balance: number | null }
  | { step: 'packsFailed' }
  | { step: 'creating'; pack: TopUpPack }
  | { step: 'waiting'; pack: TopUpPack; url?: string }
  /** The watch ran out with the order neither paid nor given up: a payment made later is still granted. */
  | { step: 'unsettled'; pack: TopUpPack }
  | { step: 'credited'; credits: number; balance: number | null; artUrl?: string }
  | { step: 'failed'; message: string; retry: boolean }

export interface CreditsTopUpHandlers {
  onClose(): void
  onBuy?(packId: string): void
  onRetry?(): void
}

export const packPrice = (usd: number): string => '$' + String(Number(usd.toFixed(2)))
