// /play's Credits balance for the shared HUD (`@hud-host`'s `credits`): the app asks the web shell, which signs the
// read as the login's account (the in-world Shop's own balance read). Outside the shell (a credentialless embed)
// there is no login to sign with, so no balance shows.
import type { HostCredits } from '@explorer-core/hostContract'
import { inShell, onShellMessage } from '@explorer-core/lib/shell'
import { parseOperationEvent, SHOP_EVENT } from '@dcl/one-ui/apps/shop/shopProtocol'

export const credits: HostCredits | null = inShell
  ? {
      async balance() {
        try {
          // The Shop's own read, loaded when first asked for: none of the Shop's reads load with the host.
          const { readBalance } = await import('@dcl/one-ui/apps/shop/balance')
          const answer = await readBalance()
          return answer != null && Number.isFinite(answer.credits) ? answer.credits : null
        } catch {
          return null
        }
      },
      onChange(fn) {
        // A purchase that succeeded spent Credits.
        const stopSpent = onShellMessage(SHOP_EVENT, (m) => {
          if (parseOperationEvent(m)?.state === 'succeeded') fn()
        })
        // Credits bought on the site's page, in another tab, show once the player is back on this one.
        const back = (): void => {
          if (document.visibilityState === 'visible') fn()
        }
        document.addEventListener('visibilitychange', back)
        return () => {
          stopSpent()
          document.removeEventListener('visibilitychange', back)
        }
      }
    }
  : null
