
/** The least a tip may be, in MANA: the catalyst tells a creator of no smaller tip. */
export const MIN_TIP = 1

/** A tip amount as typed: whole MANA, optionally with up to 18 decimals (MANA's precision; `10` or `10.5`, not `10.`
 *  or `.5`). The panel and the host read amounts by this one rule. */
export const TIP_AMOUNT = /^\d+(\.\d{1,18})?$/

export interface DonateCreator {
  address: string
  name?: string
  claimed?: boolean
  nameColor?: string
  face?: string
}

export type DonateView =
  | { step: 'loading' }
  | { step: 'form'; scene: string; creator: DonateCreator; balance: number; presets: number[]; usdRate: number | null; error?: string; amount?: string }
  | { step: 'sending'; amount: string; creator: DonateCreator }
  | { step: 'processing'; amount: string; creator: DonateCreator; final?: boolean }
  | { step: 'sent'; creator: DonateCreator }
  | { step: 'failed' }
  | { step: 'elsewhere' }

export interface DonateHandlers {
  onClose(): void
  onSend?(amount: string): void
  onBuyMana?(): void
  onRetry?(): void
  onSupport?(): void
}
