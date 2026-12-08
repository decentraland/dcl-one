import type { ItemPurchaseItem, ItemPurchaseState } from '@explorer-core/engine/generated'
import type { ItemPurchaseRequestMessage } from '@explorer-core/engine/protocol'

export type ItemPurchaseOutcome = Extract<ItemPurchaseState, 'purchased' | 'dismissed' | 'failed'>

export type PurchaseSceneItem = (item: ItemPurchaseItem) => Promise<ItemPurchaseOutcome>

export function answerItemPurchase(
  request: ItemPurchaseRequestMessage,
  report: (id: number, state: ItemPurchaseState) => void,
  purchase: PurchaseSceneItem | undefined
): void {
  const { id, item } = request
  if (purchase == null) {
    report(id, 'unavailable')
    return
  }
  report(id, 'accepted')
  if (item == null) {
    report(id, 'failed')
    return
  }
  // inside the promise, so a host function that throws before returning one is a failure too
  new Promise<ItemPurchaseOutcome>((resolve) => resolve(purchase(item))).then(
    (outcome) => report(id, outcome),
    (e: unknown) => {
      console.warn('[item purchase] the purchase could not run', e)
      report(id, 'failed')
    }
  )
}
