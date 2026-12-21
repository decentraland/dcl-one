// The email account's in-app wallet as a transaction signer, through the thirdweb SDK as decentraland.org uses it
// (`inAppWallet()` + `autoConnect`), loaded only when a purchase signs. The SDK adopts the token Sites' sign-in already
// holds (`dcl:auth:thirdweb:v1`) through its public `storage` option, and that storage is a map in memory seeded with
// the token alone: whatever the SDK writes stays in the map, never in localStorage or IndexedDB, and its removing the
// token signs nobody out. Only `signTransaction` is used: the transaction is built, checked and broadcast by the Shop
// (`sender.ts`), so the SDK chooses no nonce, fee or RPC. The SDK reads its token under `walletToken-<clientId>`, an
// internal name pinned by a test.
import type { Hex } from "viem";

import { getThirdwebSession, thirdwebSessionFingerprint } from "@/data/lib/auth/thirdweb/session";
import { thirdwebClientId } from "@/data/lib/auth/thirdweb/config";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { withDeadline } from "./deadline";

/** A type-2 transaction exactly as the Shop built it. */
export type SignableTransaction = {
  chainId: EthereumChainId;
  nonce: number;
  to: Hex;
  data: Hex;
  value: bigint;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
};

export interface TransactionSigner {
  readonly address: string;
  /**
   * Signs `tx`. `guard` is the attempt's own check (its deadline, its review, the wallet it picked), asked synchronously
   * right before the wallet is: it throws once the attempt has ended, and then nothing is asked.
   */
  signTransaction(tx: SignableTransaction, guard: () => void): Promise<Hex>;
}

export type SignerFactory = (account: string, chainId: EthereumChainId) => Promise<TransactionSigner>;

/** The SDK's key for the in-app wallet's token: pinned by `thirdweb.pin.test.ts`. */
export const tokenKey = (clientId: string) => `walletToken-${clientId}`;

/** The storage the SDK gets: a map in memory, seeded with the token under its key. */
export function memoryStorage(clientId: string, token: string) {
  const items = new Map<string, string>([[tokenKey(clientId), token]]);
  return {
    items,
    async getItem(key: string): Promise<string | null> {
      return items.get(key) ?? null;
    },
    async setItem(key: string, value: string): Promise<void> {
      items.set(key, value);
    },
    async removeItem(key: string): Promise<void> {
      items.delete(key);
    },
  };
}

export class InAppSignerUnavailableError extends Error {
  override name = "InAppSignerUnavailableError";
}

/**
 * The attempt's wallet is no longer the account's to sign with: the page's own reads show it (the wallet picked for the
 * account is no longer the one it would pick, because of a sign-out, another sign-in or a switch that went off, or the
 * page let its client go), or Magic plainly answers that the account isn't logged in. Only those: a wallet that fails,
 * times out or answers badly is an `InAppSignerUnavailableError` of its own.
 */
export class SignInEndedError extends InAppSignerUnavailableError {
  override name = "SignInEndedError";
}

/** How long connecting may take. Within the sender's own deadline, so a connection that hangs is forgotten here first. */
const CONNECT_DEADLINE_MS = 30_000;

// One connected account per page, account and chain; a failed connection is forgotten so the next send tries again.
const connected = new Map<string, Promise<TransactionSigner>>();

/** The signer for `account` on `chainId`, from this browser's thirdweb session for that account. */
export const thirdwebSigner: SignerFactory = (account, chainId) => {
  const session = getThirdwebSession();
  const clientId = thirdwebClientId();
  if (!session || session.address.toLowerCase() !== account.toLowerCase() || !clientId) {
    return Promise.reject(new InAppSignerUnavailableError("This account's in-app wallet isn't signed in here."));
  }
  const cacheKey = `${account.toLowerCase()}:${chainId}:${thirdwebSessionFingerprint(session)}`;
  const found = connected.get(cacheKey);
  if (found) return found;
  const made = withDeadline(CONNECT_DEADLINE_MS, () => connectInApp(account, chainId, clientId, session.token));
  connected.set(cacheKey, made);
  made.catch(() => connected.delete(cacheKey));
  return made;
};

/** Forgets the wallets connected for any account but `account`, with the tokens they hold. Loads nothing. */
export function forgetWalletsExcept(account: string | null): void {
  for (const key of connected.keys()) if (account === null || !key.startsWith(`${account.toLowerCase()}:`)) connected.delete(key);
}

/** Connects the in-app wallet of `account` from `token`, through `storage` (the memory map, unless a test wraps it). */
export async function connectInApp(
  account: string,
  chainId: EthereumChainId,
  clientId: string,
  token: string,
  storage: ReturnType<typeof memoryStorage> = memoryStorage(clientId, token),
): Promise<TransactionSigner> {
  const [{ createThirdwebClient, defineChain }, { inAppWallet }] = await Promise.all([import("thirdweb"), import("thirdweb/wallets")]);
  const client = createThirdwebClient({ clientId });
  const wallet = inAppWallet({ storage });
  const inApp = await wallet.autoConnect({ client, chain: defineChain(chainId) });
  if (inApp.address.toLowerCase() !== account.toLowerCase()) throw new InAppSignerUnavailableError("The in-app wallet answered for another account.");
  if (!inApp.signTransaction) throw new InAppSignerUnavailableError("The in-app wallet can't sign a transaction.");
  return {
    address: inApp.address.toLowerCase(),
    signTransaction: async (tx, guard) => {
      guard();
      return inApp.signTransaction!({
        chainId: tx.chainId,
        nonce: tx.nonce,
        to: tx.to,
        data: tx.data,
        value: tx.value,
        gas: tx.gas,
        maxFeePerGas: tx.maxFeePerGas,
        maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
      }) as Promise<Hex>;
    },
  };
}
