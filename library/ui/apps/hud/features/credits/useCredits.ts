// The player's Credits, where the host's page can read the balance (`@hud-host`'s `credits`; Sites /play). The
// host signs the read as the account that is signed in, so there is nothing to show for a guest or nobody.
import { useCallback, useEffect, useState } from 'react'
import { checkoutSiteUrl, credits } from '@hud-host'
import { withUtm } from '@explorer-core/lib/utm'
import { useOptionalSession } from '../session/SessionContext'

/** The amount as the design writes it: whole, with no thousands separator. */
const WHOLE = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0, useGrouping: false })
export const wholeCredits = (amount: number): string => WHOLE.format(amount)

/**
 * The signed-in account's whole Credits while `shown`, or undefined where there is none to show: no host that can
 * read it, a guest, a failed read, and until the first answer. Read as the surface shows and again whenever the
 * host says the balance may have changed; the last answer stays while it is read again, and goes with the
 * sign-in it was for (the session's phase and account).
 */
export function useCredits(shown: boolean): number | undefined {
  const session = useOptionalSession()
  const signIn = `${session?.phase ?? ''}|${session?.login.account ?? ''}`
  const [balance, setBalance] = useState<{ signIn: string; credits: number | null } | null>(null)
  useEffect(() => {
    const host = credits
    if (!host || !shown) return
    let alive = true
    const read = (): void =>
      void host.balance().then(
        (amount) => alive && setBalance({ signIn, credits: amount }),
        () => alive && setBalance({ signIn, credits: null })
      )
    read()
    const stop = host.onChange(read)
    return () => {
      alive = false
      stop()
    }
  }, [shown, signIn])
  return credits != null && balance?.signIn === signIn ? (balance.credits ?? undefined) : undefined
}

/**
 * BUY CREDITS: the host's own dialog where this session can buy there (asked once per sign-in), else the credits
 * page of the site in a new tab. The answer is known before the press, so the tab opens in the press itself.
 */
export function useBuyCredits(): (input?: 'pointer' | 'keyboard') => void {
  const session = useOptionalSession()
  const signIn = `${session?.phase ?? ''}|${session?.login.account ?? ''}`
  const [inHost, setInHost] = useState(false)
  useEffect(() => {
    setInHost(false)
    if (!credits) return
    let alive = true
    void credits.canBuy().then(
      (yes) => alive && setInHost(yes),
      () => {}
    )
    return () => {
      alive = false
    }
  }, [signIn])
  return useCallback(
    (input) => {
      if (credits && inHost) {
        credits.buy(input).catch((e: unknown) => console.warn('[credits] could not open', e))
        return
      }
      // The site whose node the in-world checkout reads its balance from (the host's checkoutSiteUrl).
      window.open(withUtm(checkoutSiteUrl('/shop/credits')), '_blank', 'noopener')
    },
    [inHost]
  )
}
