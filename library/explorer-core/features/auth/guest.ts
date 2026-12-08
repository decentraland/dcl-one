import { secp256k1 } from '@noble/curves/secp256k1.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { personalSign } from '../../shell/sign'
import type { AuthIdentity, StoredLogin } from './sso'
import { EmailLoginError, GUEST_SESSION_KEY, guestLogin, guestSign, type GuestWallet } from './thirdweb'
import { THIRDWEB_GUEST_PARAM } from './guestWalletParam'

export const EMAIL_IDENTITY_LIFETIME_MS = 7 * 24 * 3600 * 1000

const IDENTITY_LIFETIME_MS = 30 * 24 * 3600 * 1000

export interface GuestBackend {
  login(sessionId: string): Promise<GuestWallet>
  sign(token: string, message: string): Promise<string>
  keptSessionId?(): string | null | Promise<string | null>
}

export const webGuestBackend: GuestBackend = {
  // kept only once thirdweb has signed it in: a failed login (an origin thirdweb refuses) leaves no session behind to make the next PLAY AS GUEST pick thirdweb again.
  async login(sessionId) {
    const wallet = await guestLogin(sessionId)
    localStorage.setItem(GUEST_SESSION_KEY, sessionId)
    return wallet
  },
  sign: guestSign,
  keptSessionId: () => localStorage.getItem(GUEST_SESSION_KEY)
}

// thirdweb only serves the guest wallet to the origins it allowlists, Decentraland's own.
const THIRDWEB_DOMAINS = ['decentraland.org', 'decentraland.zone', 'decentraland.today']

/** Elsewhere (a dcl-one deployment, a local stack) the guest wallet is a key made in this browser: the session id is the wallet's private key. */
export const localGuestBackend: GuestBackend = {
  login(sessionId) {
    const walletAddress = publicKeyAddress(secp256k1.getPublicKey(hexToBytes(sessionId), false))
    return Promise.resolve({ token: sessionId, walletAddress })
  },
  sign: (token, message) => Promise.resolve(personalSign(token, message))
}

export function webGuestBackendFor(location: { hostname: string; search: string }): GuestBackend {
  const { hostname, search } = location
  const thirdweb =
    THIRDWEB_DOMAINS.some((d) => hostname === d || hostname.endsWith(`.${d}`)) ||
    new URLSearchParams(search).get(THIRDWEB_GUEST_PARAM) === 'thirdweb' ||
    localStorage.getItem(GUEST_SESSION_KEY) != null
  return thirdweb ? webGuestBackend : localGuestBackend
}

function checksumAddress(address: Uint8Array): string {
  const hex = bytesToHex(address)
  const hash = bytesToHex(keccak_256(new TextEncoder().encode(hex)))
  let out = '0x'
  for (let i = 0; i < hex.length; i++) out += parseInt(hash[i], 16) >= 8 ? hex[i].toUpperCase() : hex[i]
  return out
}

export function publicKeyAddress(publicKey: Uint8Array): string {
  return checksumAddress(keccak_256(publicKey.slice(1)).slice(-20))
}

/** A fresh ephemeral key and the message an account signs to delegate it for `IDENTITY_LIFETIME_MS`. The catalyst parses `payload`, so every kind of account builds it here. */
export interface EphemeralDelegation {
  ephemeralIdentity: AuthIdentity['ephemeralIdentity']
  expiration: string
  payload: string
}

export function newEphemeralDelegation(lifetimeMs: number = IDENTITY_LIFETIME_MS): EphemeralDelegation {
  const privateKey = secp256k1.utils.randomSecretKey()
  const publicKey = secp256k1.getPublicKey(privateKey, false)
  const address = publicKeyAddress(publicKey)
  const expiration = new Date(Date.now() + lifetimeMs).toISOString()
  return {
    ephemeralIdentity: { address, publicKey: `0x${bytesToHex(publicKey)}`, privateKey: `0x${bytesToHex(privateKey)}` },
    expiration,
    payload: `Decentraland Login\nEphemeral address: ${address}\nExpiration: ${expiration}`
  }
}

export function signedIdentity(delegation: EphemeralDelegation, signer: string, signature: string): AuthIdentity {
  return {
    ephemeralIdentity: delegation.ephemeralIdentity,
    expiration: delegation.expiration,
    authChain: [
      { type: 'SIGNER', payload: signer, signature: '' },
      { type: 'ECDSA_EPHEMERAL', payload: delegation.payload, signature }
    ]
  }
}

export async function createGuestIdentity(backend: GuestBackend): Promise<AuthIdentity> {
  const sessionId = (await backend.keptSessionId?.()) || bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
  const { token, walletAddress } = await backend.login(sessionId)

  const delegation = newEphemeralDelegation()
  const signature = await backend.sign(token, delegation.payload)
  return signedIdentity(delegation, walletAddress.toLowerCase(), signature)
}

export type GuestWalletStep = 'new' | 'existing' | null
export type GuestLogin = StoredLogin & { wallet: GuestWalletStep }

export interface EmailBackend {
  complete(email: string, code: string): Promise<GuestWallet>
  sign(token: string, message: string): Promise<string>
}

export async function createEmailIdentity(backend: EmailBackend, email: string, code: string): Promise<AuthIdentity> {
  const { token, walletAddress } = await backend.complete(email, code)
  const delegation = newEphemeralDelegation(EMAIL_IDENTITY_LIFETIME_MS)
  // the code was right, but the wallet won't sign from here: the sign-in page can still sign in
  const signature = await backend.sign(token, delegation.payload).catch((e: unknown) => {
    throw new EmailLoginError('sign-refused', e instanceof Error ? e.message.slice(0, 80) : 'thirdweb sign')
  })
  return signedIdentity(delegation, walletAddress.toLowerCase(), signature)
}

