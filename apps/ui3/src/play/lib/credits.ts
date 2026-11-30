// /play's Credits balance for the shared HUD (`@hud-host`'s `credits`): the app asks the web shell, which signs the
// read as the login's account (the in-world Shop's `shop.balance`). Outside the shell (a credentialless embed)
// there is no login to sign with, so no balance shows.
import type { HostCredits } from '@explorer-core/hostContract'
import { inShell, onShellMessage, shellRequest } from '@explorer-core/lib/shell'
import { parseOperationEvent, SHOP_EVENT, SHOP_METHODS, SHOP_PROTOCOL, type ShopBalance } from '@dcl/one-ui/apps/shop/shopProtocol'

/** Reading the balance signs a request in the shell; give it longer than an identity answer. */
const BALANCE_TIMEOUT_MS = 15_000

export const credits: HostCredits | null = inShell
  ? {
      async balance() {
        try {
          const answer = await shellRequest<ShopBalance | null>(SHOP_METHODS.balance, undefined, BALANCE_TIMEOUT_MS)
          return answer?.v === SHOP_PROTOCOL && Number.isFinite(answer.credits) ? answer.credits : null
        } catch {
          return null
        }
      },
      onChange(fn) {
        // A purchase that succeeded spent Credits.
        return onShellMessage(SHOP_EVENT, (m) => {
          if (parseOperationEvent(m)?.state === 'succeeded') fn()
        })
      }
    }
  : null
