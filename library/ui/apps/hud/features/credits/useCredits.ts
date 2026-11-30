// The player's Credits, where the host's page can read the balance (`@hud-host`'s `credits`; Sites /play). The
// host signs the read as the account that is signed in, so there is nothing to show for a guest or nobody.
import { useEffect, useState } from 'react'
import { credits } from '@hud-host'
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
