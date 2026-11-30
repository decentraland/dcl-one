// /play's Credits balance for the shared HUD (`@hud-host`'s `credits`): the app asks the web shell, which signs the
// read as the login's account (the in-world Shop's `shop.balance`). Outside the shell (a credentialless embed)
// there is no login to sign with, so no balance shows.
import type { HostCredits } from '@explorer-core/hostContract'
import { inShell, onShellMessage, shellRequest } from '@explorer-core/lib/shell'
import { CREDITS_EVENT, CREDITS_METHODS, CREDITS_PROTOCOL, isCreditsEvent, parseCreditsCapabilities } from '@dcl/one-ui/apps/shop/creditsProtocol'
import { parseOperationEvent, SHOP_EVENT, SHOP_METHODS, SHOP_PROTOCOL, type ShopBalance } from '@dcl/one-ui/apps/shop/shopProtocol'

/** Reading the balance signs a request in the shell; give it longer than an identity answer. */
const BALANCE_TIMEOUT_MS = 15_000
/** The shell loads its Buy Credits code on the first request; it answers as soon as its dialog is up. */
const OPEN_TIMEOUT_MS = 30_000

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
        // A purchase that succeeded spent Credits; a pack order that was granted added some.
        const stopSpent = onShellMessage(SHOP_EVENT, (m) => {
          if (parseOperationEvent(m)?.state === 'succeeded') fn()
        })
        const stopBought = onShellMessage(CREDITS_EVENT, (m) => {
          if (isCreditsEvent(m)) fn()
        })
        return () => {
          stopSpent()
          stopBought()
        }
      },
      async canBuy() {
        try {
          return parseCreditsCapabilities(await shellRequest(CREDITS_METHODS.capabilities)).available
        } catch {
          return false
        }
      },
      async buy(input) {
        await shellRequest(CREDITS_METHODS.open, { v: CREDITS_PROTOCOL, ...(input ? { input } : {}) }, OPEN_TIMEOUT_MS)
      }
    }
  : null
