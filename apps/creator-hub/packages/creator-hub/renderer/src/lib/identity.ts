import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, signMessage } from 'viem/accounts';
import type { AuthChain, AuthLinkType } from '@dcl/schemas';

export type { AuthChain, AuthLink } from '@dcl/schemas';

/**
 * A key pair and its address, in hex text. The keys made here have no `0x` prefix and the public
 * key no leading `04`; a stored identity may have the prefix.
 */
export type IdentityKeys = {
  privateKey: string;
  publicKey: string;
  address: string;
};

export type AuthIdentity = {
  ephemeralIdentity: IdentityKeys;
  expiration: Date;
  authChain: AuthChain;
};

const SIGNER = 'SIGNER' as AuthLinkType.SIGNER;
const PERSONAL_EPHEMERAL = 'ECDSA_EPHEMERAL' as AuthLinkType.ECDSA_PERSONAL_EPHEMERAL;
const CONTRACT_WALLET_EPHEMERAL =
  'ECDSA_EIP_1654_EPHEMERAL' as AuthLinkType.ECDSA_EIP_1654_EPHEMERAL;
const SIGNED_ENTITY = 'ECDSA_SIGNED_ENTITY' as AuthLinkType.ECDSA_PERSONAL_SIGNED_ENTITY;

/** `0x`, 64 bytes of signature and the recovery byte. A contract wallet signature is longer. */
const PERSONAL_SIGNATURE_LENGTH = 132;

const toHex = (key: string): Hex => (key.startsWith('0x') ? (key as Hex) : `0x${key}`);

export function createIdentityKeys(privateKey: Hex = generatePrivateKey()): IdentityKeys {
  const { publicKey, address } = privateKeyToAccount(privateKey);
  return {
    privateKey: privateKey.slice(2),
    publicKey: publicKey.slice(4),
    address,
  };
}

export function signWithKeys(keys: Pick<IdentityKeys, 'privateKey'>, message: string) {
  return signMessage({ message, privateKey: toHex(keys.privateKey) });
}

/** The text a wallet signs to accept the ephemeral keys. Verifiers read both values from it. */
export function ephemeralMessage(ephemeralAddress: string, expiration: Date): string {
  return `Decentraland Login\nEphemeral address: ${ephemeralAddress}\nExpiration: ${expiration.toISOString()}`;
}

export async function createIdentity(
  ownerAddress: string,
  ephemeralIdentity: IdentityKeys,
  minutes: number,
  signer: (message: string) => Promise<string>,
): Promise<AuthIdentity> {
  const expiration = new Date();
  expiration.setMinutes(expiration.getMinutes() + minutes);
  const message = ephemeralMessage(ephemeralIdentity.address, expiration);
  const signature = await signer(message);
  return {
    ephemeralIdentity,
    expiration,
    authChain: [
      { type: SIGNER, payload: ownerAddress, signature: '' },
      {
        type:
          signature.length === PERSONAL_SIGNATURE_LENGTH
            ? PERSONAL_EPHEMERAL
            : CONTRACT_WALLET_EPHEMERAL,
        payload: message,
        signature,
      },
    ],
  };
}

/**
 * The identity's chain plus a link signing `payload` with the ephemeral key. It reads the identity
 * before the first `await`, so the caller's account check stays valid.
 */
export async function signPayload(
  identity: Pick<AuthIdentity, 'ephemeralIdentity' | 'authChain'>,
  payload: string,
): Promise<AuthChain> {
  const { authChain, ephemeralIdentity } = identity;
  const signature = await signWithKeys(ephemeralIdentity, payload);
  return [...authChain, { type: SIGNED_ENTITY, payload, signature }];
}
