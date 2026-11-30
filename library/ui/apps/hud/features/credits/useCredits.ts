// The player's Credits, where the host's page can read the balance (`@hud-host`'s `credits`; Sites /play). The
// host signs the read as the account that is signed in, so there is nothing to show for a guest or nobody.
import { useEffect, useState } from 'react'
import { checkoutSiteUrl, credits } from '@hud-host'
import { withUtm } from '@explorer-core/lib/utm'
import { useOptionalSession } from '../session/SessionContext'

/** The amount as the design writes it: whole, with no thousands separator. */
const WHOLE = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0, useGrouping: false })
export const wholeCredits = (amount: number): string => WHOLE.format(amount)

/** Opens the page that sells Credits, in a new tab: the site whose node the in-world checkout reads its balance from (the host's checkoutSiteUrl). */
export function openCreditsPage(): void {
  window.open(withUtm(checkoutSiteUrl('/shop/credits')), '_blank', 'noopener')
}

/**
 * The signed-in account's whole Credits while `shown`, or undefined where there is none to show: no host that can
 * read it, a guest, a failed read, and until the first answer. Read as the surface shows and again whenever the
 * host says the balance may have changed; the last answer stays while it is read again, and goes with the account
 * it was read for. Of reads that overlap, only the last one asked is kept.
 */
export function useCredits(shown: boolean): number | undefined {
  const account = useOptionalSession()?.login.account ?? ''
  const [balance, setBalance] = useState<{ account: string; credits: number | null } | null>(null)
  useEffect(() => {
    const host = credits
    if (!host || !shown) return
    let asked = 0
    const read = (): void => {
      const mine = ++asked
      void host.balance().then((amount) => {
        if (mine === asked) setBalance({ account, credits: amount })
      })
    }
    read()
    const stop = host.onChange(read)
    return () => {
      // An answer still on its way is for a surface that is gone, or for another account.
      asked = -1
      stop()
    }
  }, [shown, account])
  return credits != null && balance?.account === account ? (balance.credits ?? undefined) : undefined
}
