// A wallet sign-in made by the shell page itself, for an origin with no sign-in page beside it: a
// build served from the package CDN (a pull request's preview), where `/auth/login` is a 404 and
// the identity the sign-in page keeps belongs to another origin. The browser wallet signs the same
// delegation the sign-in page asks it for, and the shell keeps the identity like any other
// account's (src/shell/main.ts in the host).
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { newEphemeralDelegation, signedIdentity } from '../features/auth/guest'
import type { AuthIdentity, LoginMethod } from '../features/auth/sso'

/** A sign-in made here lasts 7 days, like the HUD's email one; the sign-in page's own lasts 30. */
export const WALLET_IDENTITY_LIFETIME_MS = 7 * 24 * 3600 * 1000

const SIGN_IN_PAGE = '/auth/login'
const PROBE_TIMEOUT_MS = 4000

/**
 * Whether this origin has no sign-in page. Only its 404 says so: there the redirect would end on
 * that 404. Any other answer, or none in time, keeps the redirect.
 */
export async function signInPageMissing(): Promise<boolean> {
  try {
    const response = await fetch(SIGN_IN_PAGE, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    return response.status === 404
  } catch {
    return false
  }
}

/** Why a wallet sign-in came to nothing: no wallet in this browser, the player declined the wallet's
 *  request, the method needs the sign-in page (a social account, WalletConnect), or anything else. */
export type WalletLoginErrorCode = 'no-wallet' | 'declined' | 'unsupported' | 'failed'

export class WalletLoginError extends Error {
  constructor(readonly code: WalletLoginErrorCode) {
    super(`wallet sign-in: ${code}`)
    this.name = 'WalletLoginError'
  }
}

/** The code of a failed `walletSignIn`; `failed` for anything else thrown. */
export function walletLoginErrorCode(error: unknown): WalletLoginErrorCode {
  return error instanceof WalletLoginError ? error.code : 'failed'
}

interface Wallet {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>
}
interface Announced {
  info?: { rdns?: string }
  provider?: Wallet
}

// The methods a wallet extension answers, by the name it announces itself under (EIP-6963).
const EXTENSIONS: Partial<Record<LoginMethod, string>> = {
  metamask: 'io.metamask',
  coinbase: 'com.coinbase.wallet'
}

// The extensions answer the request as it is dispatched, so the list is whole on return.
function announcedWallets(): Map<string, Wallet> {
  const found = new Map<string, Wallet>()
  const hear = (event: Event): void => {
    const detail = (event as CustomEvent<Announced | undefined>).detail
    if (typeof detail?.info?.rdns === 'string' && detail.provider != null) found.set(detail.info.rdns, detail.provider)
  }
  window.addEventListener('eip6963:announceProvider', hear)
  window.dispatchEvent(new Event('eip6963:requestProvider'))
  window.removeEventListener('eip6963:announceProvider', hear)
  return found
}

// The extension the method names when it announces itself; else the page's `window.ethereum`, which
// is all an older extension sets, and what the sign-in page's MetaMask button uses too.
function browserWallet(method: LoginMethod | undefined): Wallet | null {
  const named = method != null ? announcedWallets().get(EXTENSIONS[method] ?? '') : undefined
  return named ?? (window as { ethereum?: Wallet }).ethereum ?? null
}

// EIP-1193's "user rejected the request"
function declined(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 4001
}

/**
 * Sign `method`'s account in with the browser wallet: it connects, then signs a new ephemeral key's
 * delegation. No method means any wallet the browser has. Fails with a WalletLoginError.
 */
export async function walletSignIn(method?: LoginMethod): Promise<AuthIdentity> {
  if (method != null && EXTENSIONS[method] == null) throw new WalletLoginError('unsupported')
  const wallet = browserWallet(method)
  if (wallet == null) throw new WalletLoginError('no-wallet')
  try {
    const accounts = await wallet.request({ method: 'eth_requestAccounts' })
    const account: unknown = Array.isArray(accounts) ? accounts[0] : null
    if (typeof account !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(account)) throw new WalletLoginError('failed')
    const delegation = newEphemeralDelegation(WALLET_IDENTITY_LIFETIME_MS)
    const message = `0x${bytesToHex(utf8ToBytes(delegation.payload))}`
    const signature = await wallet.request({ method: 'personal_sign', params: [message, account] })
    if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]+$/.test(signature)) throw new WalletLoginError('failed')
    return signedIdentity(delegation, account.toLowerCase(), signature)
  } catch (error) {
    if (error instanceof WalletLoginError) throw error
    throw new WalletLoginError(declined(error) ? 'declined' : 'failed')
  }
}
