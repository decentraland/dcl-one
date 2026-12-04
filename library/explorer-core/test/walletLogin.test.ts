import { afterEach, describe, expect, it, vi } from 'vitest'
import { getStoredLogin, storeAccountLogin } from '../features/auth/sso'
import { personalSign } from '../shell/sign'
import { signInPageMissing, WALLET_IDENTITY_LIFETIME_MS, walletLoginErrorCode, walletSignIn } from '../shell/walletLogin'

// web3.js docs key and its address
const KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'
const ACCOUNT = '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23'

type Call = { method: string; params?: unknown[] }

function text(hex: string): string {
  return new TextDecoder().decode(Uint8Array.from(hex.slice(2).match(/../g) ?? [], (byte) => parseInt(byte, 16)))
}

/** A wallet extension holding KEY: it connects ACCOUNT and signs what it is asked to. */
function extension(): { request: (call: Call) => Promise<unknown>; calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    request: async (call) => {
      calls.push(call)
      if (call.method === 'eth_requestAccounts') return [ACCOUNT]
      if (call.method === 'personal_sign') return personalSign(KEY, text(String(call.params?.[0])))
      throw new Error(`unexpected ${call.method}`)
    }
  }
}

function install(wallet: unknown): void {
  ;(window as { ethereum?: unknown }).ethereum = wallet
}

/** Announce `wallet` under `rdns` whenever a page asks, as an EIP-6963 extension does. */
function announce(rdns: string, wallet: unknown): () => void {
  const answer = (): void => {
    window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { rdns }, provider: wallet } }))
  }
  window.addEventListener('eip6963:requestProvider', answer)
  return () => window.removeEventListener('eip6963:requestProvider', answer)
}

describe('the shell signing in with the browser wallet', () => {
  afterEach(() => {
    delete (window as { ethereum?: unknown }).ethereum
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('has the wallet sign a new key for 7 days, and the identity is one a visit starts with', async () => {
    const wallet = extension()
    install(wallet)
    const identity = await walletSignIn('metamask')

    const [signer, delegate] = identity.authChain
    expect(signer).toEqual({ type: 'SIGNER', payload: ACCOUNT.toLowerCase(), signature: '' })
    expect(delegate?.type).toBe('ECDSA_EPHEMERAL')
    expect(delegate?.payload).toBe(`Decentraland Login\nEphemeral address: ${identity.ephemeralIdentity.address}\nExpiration: ${identity.expiration}`)
    // the wallet got the delegation itself, as hex, for the account it connected
    expect(wallet.calls.map((call) => call.method)).toEqual(['eth_requestAccounts', 'personal_sign'])
    expect(wallet.calls[1]?.params?.[1]).toBe(ACCOUNT)
    expect(text(String(wallet.calls[1]?.params?.[0]))).toBe(delegate?.payload)
    expect(delegate?.signature).toBe(personalSign(KEY, delegate?.payload ?? ''))
    expect(identity.ephemeralIdentity.privateKey).toMatch(/^0x[0-9a-f]{64}$/)
    const lifetime = new Date(identity.expiration).getTime() - Date.now()
    expect(lifetime).toBeGreaterThan(WALLET_IDENTITY_LIFETIME_MS - 60_000)
    expect(lifetime).toBeLessThanOrEqual(WALLET_IDENTITY_LIFETIME_MS)

    storeAccountLogin(identity)
    expect(getStoredLogin()).toEqual({ address: ACCOUNT.toLowerCase(), identity })
  })

  it("asks the method's own extension when it announces itself, whatever else the page holds", async () => {
    const other = extension()
    const coinbase = extension()
    install(other)
    const quiet = announce('com.coinbase.wallet', coinbase)
    try {
      await walletSignIn('coinbase')
      expect(coinbase.calls).toHaveLength(2)
      expect(other.calls).toHaveLength(0)
      // MetaMask did not announce itself: its button takes the page's wallet, as the sign-in page's does
      await walletSignIn('metamask')
      expect(other.calls).toHaveLength(2)
    } finally {
      quiet()
    }
  })

  it('with no method takes whatever wallet the browser has', async () => {
    const wallet = extension()
    install(wallet)
    expect((await walletSignIn()).authChain[0]?.payload).toBe(ACCOUNT.toLowerCase())
  })

  it('says why it came to nothing', async () => {
    const code = (attempt: Promise<unknown>): Promise<string> => attempt.then(() => 'signed in', walletLoginErrorCode)
    expect(await code(walletSignIn('metamask'))).toBe('no-wallet')
    // a social account and WalletConnect need the sign-in page; no wallet is asked
    const wallet = extension()
    install(wallet)
    expect(await code(walletSignIn('google'))).toBe('unsupported')
    expect(await code(walletSignIn('wallet-connect'))).toBe('unsupported')
    expect(wallet.calls).toHaveLength(0)
    // EIP-1193's user rejection, at the connection or at the signature
    install({ request: async () => Promise.reject(Object.assign(new Error('User rejected the request.'), { code: 4001 })) })
    expect(await code(walletSignIn('metamask'))).toBe('declined')
    install({
      request: async (call: Call) =>
        call.method === 'eth_requestAccounts' ? [ACCOUNT] : Promise.reject(Object.assign(new Error('User denied message signature.'), { code: 4001 }))
    })
    expect(await code(walletSignIn('metamask'))).toBe('declined')
    install({ request: async () => Promise.reject(new Error('the extension broke')) })
    expect(await code(walletSignIn('metamask'))).toBe('failed')
    // a locked wallet that connects no account, and an answer that is no signature
    install({ request: async () => [] })
    expect(await code(walletSignIn('metamask'))).toBe('failed')
    install({ request: async (call: Call) => (call.method === 'eth_requestAccounts' ? [ACCOUNT] : null) })
    expect(await code(walletSignIn('metamask'))).toBe('failed')
    expect(walletLoginErrorCode(new Error('anything else'))).toBe('failed')
  })
})

describe("whether the shell's origin has a sign-in page", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("only the page's 404 says it is missing", async () => {
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 404 }))
    vi.stubGlobal('fetch', fetched)
    expect(await signInPageMissing()).toBe(true)
    expect(fetched.mock.calls[0]?.[0]).toBe('/auth/login')
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('HEAD')

    for (const status of [200, 403, 500]) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })))
      expect(await signInPageMissing()).toBe(false)
    }
    // no answer: the redirect stays
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))
    expect(await signInPageMissing()).toBe(false)
  })
})
