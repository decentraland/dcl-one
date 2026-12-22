import { ReviewEndedError } from "@shop/model/review";

import {
  getThirdwebSession,
  proxySignTypedData,
  type Eip712TypedData,
} from "./thirdweb";
import { magicClient, magicSessionMark, magicSigningKeyFor, requireMagicAccount } from "./magic-session";
import { signTypedData as walletSignTypedData, WalletError } from "./wallet";

type TypedDataInput = {
  domain: Record<string, unknown> & { chainId?: string | number; salt?: string };
  types: Record<string, Array<{ name: string; type: string }>>;
  primaryType: string;
  message: Record<string, unknown>;
};

const DEFAULT_CHAIN_ID = 137;

function resolveChainId(typedData: TypedDataInput): number {
  const { chainId, salt } = typedData.domain;
  if (typeof chainId === "number" && chainId > 0) return chainId;
  if (typeof chainId === "string" && chainId) {
    const n = Number(chainId);
    if (Number.isFinite(n) && n > 0) return n;
  }
  if (typeof salt === "string" && salt.startsWith("0x")) {
    try {
      const n = Number(BigInt(salt));
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
    }
  }
  return DEFAULT_CHAIN_ID;
}

/** Signs with this browser's thirdweb in-app session for `from`; null when it has none, with nothing asked of anyone. */
export function signWithInAppSession(
  typedData: TypedDataInput,
  from: string,
): Promise<string> | null {
  const tw = getThirdwebSession();
  if (!tw || tw.address.toLowerCase() !== from.toLowerCase()) return null;
  const types: Record<string, Array<{ name: string; type: string }>> = {
    ...typedData.types,
  };
  delete types.EIP712Domain;
  const enclaveTyped: Eip712TypedData = {
    domain: typedData.domain,
    types,
    primaryType: typedData.primaryType,
    message: typedData.message,
  };
  return proxySignTypedData(
    tw.token,
    from,
    enclaveTyped,
    resolveChainId(typedData),
  );
}

/**
 * The managed sign-in that signs for `from` now: its thirdweb session, else its Magic one, each as that sign-in began (the
 * session's token, Magic's mark). Null when it has neither. Held in memory only, to compare.
 */
export type ManagedSignIn = { readonly kind: "thirdweb"; readonly token: string } | { readonly kind: "magic"; readonly key: string; readonly mark: string };

export function managedSignIn(from: string): ManagedSignIn | null {
  const tw = getThirdwebSession();
  if (tw && tw.address.toLowerCase() === from.toLowerCase()) return { kind: "thirdweb", token: tw.token };
  const key = magicSigningKeyFor(from);
  const mark = key ? magicSessionMark() : null;
  return key && mark ? { kind: "magic", key, mark } : null;
}

/** Whether two reads are the same sign-in: a sign-out and a new sign-in of the same account are not. */
export function sameSignIn(a: ManagedSignIn | null, b: ManagedSignIn | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === "thirdweb") return b.kind === "thirdweb" && a.token === b.token;
  return b.kind === "magic" && a.key === b.key && a.mark === b.mark;
}

/**
 * Holds while `from`'s managed sign-in is the one it is now: none stays none (a browser wallet's account), and a new sign-in
 * of the same account is another. A screen's review takes it with the confirmation, so nothing confirmed under one sign-in
 * is signed, or handed to the relay, under the next.
 */
export function signedInAs(from: string): () => boolean {
  const now = managedSignIn(from);
  // Once another, for good: the same sign-in back later (a stale session restored) doesn't bring it back.
  let held = true;
  return () => (held &&= sameSignIn(managedSignIn(from), now));
}

export const SIGN_IN_ENDED = "Your wallet sign-in has ended. Sign in again.";

/** A confirmed operation's signature: `live`, the confirmation it is for, and `signIn`, the sign-in it was confirmed under. */
export type Confirmed = { live: () => boolean; signIn: ManagedSignIn | null };

/** Refuses once the confirmation ended, or `from`'s sign-in is no longer the one it was confirmed under (another, or a new one of the same account). */
export function holdConfirmed(from: string, { live, signIn }: Confirmed): void {
  if (!live()) throw new ReviewEndedError();
  if (!sameSignIn(managedSignIn(from), signIn)) throw new WalletError(SIGN_IN_ENDED, 4100);
}

/**
 * Signs with `from`'s managed sign-in: its thirdweb session, else its Magic one. A `confirmed` operation's signature is
 * made only by the sign-in it was confirmed under, and only while its confirmation lasts (`holdConfirmed`): both are read
 * before the signer is asked, after each wait (Magic's client and its login proof), and once more before the signature is
 * handed back. The developer identity never signs one.
 */
export async function signTypedData(typedData: TypedDataInput, from: string, confirmed?: Confirmed): Promise<string> {
  if (confirmed) return signAs(typedData, from, confirmed);
  const inApp = signWithInAppSession(typedData, from);
  if (inApp) return inApp;
  const key = magicSigningKeyFor(from);
  if (key) {
    const magic = await magicClient(key);
    await requireMagicAccount(magic, from);
    if (magicSigningKeyFor(from) === key) return walletSignTypedData(typedData, from, magic.rpcProvider);
  } else {
    const dev = await import("./dev-identity")
      .then((m) => m.devSignTypedData(typedData, from))
      .catch(() => null);
    if (dev) return dev;
  }
  throw new WalletError(SIGN_IN_ENDED, 4100);
}

async function signAs(typedData: TypedDataInput, from: string, confirmed: Confirmed): Promise<string> {
  // Only a managed sign-in signs a confirmed operation: with none (a browser wallet's account, the developer identity) it is refused.
  const held = (): ManagedSignIn => {
    holdConfirmed(from, confirmed);
    if (confirmed.signIn === null) throw new WalletError(SIGN_IN_ENDED, 4100);
    return confirmed.signIn;
  };
  let signature: string;
  if (held().kind === "thirdweb") {
    // Read and asked in one step: the session the request carries is the one just compared.
    const inApp = signWithInAppSession(typedData, from);
    if (!inApp) throw new WalletError(SIGN_IN_ENDED, 4100);
    signature = await inApp;
  } else {
    const { key } = confirmed.signIn as Extract<ManagedSignIn, { kind: "magic" }>;
    const magic = await magicClient(key);
    await requireMagicAccount(magic, from);
    held();
    signature = await walletSignTypedData(typedData, from, magic.rpcProvider);
  }
  held();
  return signature;
}
