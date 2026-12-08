// What the scene editor may sign with the player's identity: project storage requests, signed fetches and Worlds deployments. Holds no key; host.ts passes the identity in.

import type { AuthChainLink, AuthIdentity } from '../../auth/sso'
import { personalSign } from '../../../shell/sign'

export type SignMessage = (address: string, message: string) => Promise<string>

export function localSigner(identity: AuthIdentity): SignMessage {
  return async (_address, message) => {
    const key = identity.ephemeralIdentity.privateKey
    if (key === undefined) throw new Error('not-signed-in')
    return personalSign(key, message)
  }
}

async function signPayload(identity: AuthIdentity, payload: string, sign: SignMessage): Promise<AuthChainLink[]> {
  return [...identity.authChain, { type: 'ECDSA_SIGNED_ENTITY', payload, signature: await sign(identity.ephemeralIdentity.address, payload) }]
}

/** Signed-fetch (ADR-44) headers. Without `metadata`, for the project storage service; with it, for another service, signed over `signedPath` or the url's path. */
export async function signFetch(
  identity: AuthIdentity,
  method: string,
  url: string,
  sign: SignMessage,
  metadata?: Record<string, unknown>,
  signedPath?: string
): Promise<Record<string, string>> {
  const timestamp = String(Date.now())
  const { pathname, search } = new URL(url)
  // the project service takes only this intent and verifies the query too; the others verify the path alone
  const [meta, path] =
    metadata == null
      ? [JSON.stringify({ intent: 'dcl:editor:projects', signer: 'dcl:editor', origin: location.origin }), `${pathname}${search}`]
      : [JSON.stringify(metadata), signedPath ?? pathname]
  // crypto-middleware 6.x: method and path folded, metadata signed verbatim
  const payload = [method.toLowerCase(), path.toLowerCase(), timestamp, meta].join(':')
  const headers: Record<string, string> = { 'x-identity-timestamp': timestamp, 'x-identity-metadata': meta }
  const chain = await signPayload(identity, payload, sign)
  chain.forEach((link, i) => (headers[`x-identity-auth-chain-${i}`] = JSON.stringify(link)))
  return headers
}

export const signDeployment: (identity: AuthIdentity, entityId: string, sign: SignMessage) => Promise<AuthChainLink[]> = signPayload
