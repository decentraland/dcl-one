// The creators pages' `Login`, with the name and properties the web Builder sent, to the Sites source.
// The wallet goes only as `userId`. Reporting never throws and never changes what the creator sees.
import { useEffect } from 'react'
import { lookupSession } from '@/core/lib/telemetry/page-view'
import { track } from '@/core/lib/telemetry/track'
import { trackedUserDropped } from '@/core/lib/telemetry/tracked-user'
import { hasMagicSession } from '@/data/lib/auth/magic-session'
import type { Session } from '@/data/lib/creators/auth'

type ServerSession = () => Promise<{ sid: string; userId?: string } | null>
type Account = Pick<Session, 'address' | 'kind'>

const SIGNING_IN = 'creators:signing_in'

/** Marks that the visitor left a creators page to sign in, so the return can be told from a session that was already there. */
export function markCreatorsSignIn(): void {
  try {
    sessionStorage.setItem(SIGNING_IN, '1')
  } catch {
    // No storage: the return is reported as a session that was already there.
  }
}

/** Whether a sign-in was started from a creators page; the mark goes with the answer. */
function takeSignInMark(): boolean {
  try {
    const marked = sessionStorage.getItem(SIGNING_IN) === '1'
    if (marked) sessionStorage.removeItem(SIGNING_IN)
    return marked
  } catch {
    return false
  }
}

let reported: string | undefined

/**
 * Sends `Login` once per page load and account, when the server's session names that account.
 * `restoreSession` is false for a sign-in started from a creators page, true for a session that was already there.
 */
export async function reportLogin(account: Account, session: ServerSession = lookupSession): Promise<void> {
  try {
    const address = account.address.toLowerCase()
    if (reported === address) return
    const found = await session()
    if (!found?.sid || found.userId?.toLowerCase() !== address || trackedUserDropped()) return
    if (reported === address) return
    reported = address
    const restoreSession = !takeSignInMark()
    const ctx = { sid: found.sid, userId: address }
    if (account.kind === 'managed' && hasMagicSession()) track('Login', { restoreSession, providerType: 'magic' }, ctx)
    else track('Login', { restoreSession }, ctx)
  } catch {
    // Reporting never breaks the page.
  }
}

/** Forgets which account was reported (tests). */
export function resetLoginReportForTests(): void {
  reported = undefined
}

/** Reports the login of the account the creators pages are signed in as. `account`: null while signed out. */
export function useLoginReport(account: Account | null): void {
  const address = account?.address
  const kind = account?.kind
  useEffect(() => {
    if (address && kind) void reportLogin({ address, kind })
  }, [address, kind])
}
