import { useCallback, useEffect, useState } from 'react'
import { checkoutSiteUrl, credits } from '@hud-host'
import { withUtm } from '@explorer-core/lib/utm'
import { useOptionalSession } from '../session/SessionContext'

const WHOLE = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0, useGrouping: false })
export const wholeCredits = (amount: number): string => WHOLE.format(amount)

export function openCreditsPage(): void {
  window.open(withUtm(checkoutSiteUrl('/shop/credits')), '_blank', 'noopener')
}

export function useCredits(shown: boolean): number | undefined {
  const account = useOptionalSession()?.login.account ?? ''
  const [balance, setBalance] = useState<{ account: string; credits: number | null } | null>(null)
  useEffect(() => {
    const host = credits
    if (!host || !shown) return
    let live = true
    let reading = false
    let again = false
    const read = (): void => {
      if (reading) {
        again = true
        return
      }
      reading = true
      void host
        .balance()
        .then((amount) => {
          if (live) setBalance((had) => (amount == null && had?.account === account && had.credits != null ? had : { account, credits: amount }))
        })
        // The contract answers none on a failure; a host that throws instead leaves what is shown as it is.
        .catch(() => undefined)
        .finally(() => {
          reading = false
          if (live && again) {
            again = false
            read()
          }
        })
    }
    read()
    const stop = host.onChange(read)
    return () => {
      // An answer still on its way is for a surface that is gone, or for another account.
      live = false
      stop()
    }
  }, [shown, account])
  return credits != null && balance?.account === account ? (balance.credits ?? undefined) : undefined
}

export function useBuyCredits(): (input?: 'pointer' | 'keyboard') => void {
  const account = useOptionalSession()?.login.account ?? ''
  const [inHost, setInHost] = useState(false)
  useEffect(() => {
    setInHost(false)
    const host = credits
    if (!host) return
    let live = true
    void host.canBuy().then(
      (yes) => live && setInHost(yes),
      () => {}
    )
    return () => {
      live = false
    }
  }, [account])
  return useCallback(
    (input) => {
      if (credits && inHost) {
        credits.buy(input).catch((e: unknown) => console.warn('[credits] could not open', e))
        return
      }
      openCreditsPage()
    },
    [inHost]
  )
}
