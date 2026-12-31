// An account's Magic sign-in (Google, Apple, Discord, X) as its signer on Ethereum. This module ships with the purchase
// screen (`wallets.ts` imports it for `forgetMagicExcept`); the Magic SDK itself loads only when a step or an offer signs
// (`magicClient`). As decentraland.org does, it is a Magic client of its own on the step's chain, reached through
// Decentraland's RPC for Magic: Magic's frame refuses the RPCs it doesn't allow. That client is not the one Sites signs in
// with or signs Polygon's typed data with, and it never logs out: a sign-out through either of those ends Magic's session,
// which this one then finds before it signs.
// A step asks only `eth_signTransaction`, with every field of the transaction the Shop built, so Magic chooses no
// nonce, fee or RPC and sends nothing: the Shop checks the signed bytes and broadcasts them itself (`sender.ts`). An
// offer asks only `eth_signTypedData_v4`, for the order the Shop built and its offer signer checks
// (`magicSignTypedData`). Before each signature, a step's or an offer's, the client must still be logged in as the
// account, on the chain it was made for. A client that this page forgot (another account signed in, a sign-out) answers
// nothing more: what it signs late is dropped.
import type { Hex } from "viem";

import { magicAccountState, magicClient, type MagicClient } from "@/data/lib/auth/magic-session";
import { getIdentity, subscribe as subscribeIdentity } from "@/data/lib/auth/session";
import { signTypedData } from "@/data/lib/auth/wallet";
import { CHAIN } from "@shop/model/chain";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { withDeadline } from "./deadline";
import { InAppSignerUnavailableError, SignInEndedError, type SignableTransaction, type TransactionSigner } from "./thirdweb";

/** The RPC Magic's client is made with on each chain: decentraland.org's own for Magic. */
export const MAGIC_RPC: Record<EthereumChainId, string> = {
  [CHAIN.ETHEREUM]: "https://rpc.decentraland.org/mainnet?project=magic",
  [CHAIN.SEPOLIA]: "https://rpc.decentraland.org/sepolia?project=magic",
};

/** How long making the client and proving its login may take; the sender's own deadline covers the signature. */
const CONNECT_DEADLINE_MS = 30_000;

type Connect = (key: string, chainId: EthereumChainId) => Promise<MagicClient>;
const siteConnect: Connect = (key, chainId) => magicClient(key, { rpcUrl: MAGIC_RPC[chainId], chainId });
let connect: Connect = siteConnect;

/** A test's Magic in place of the SDK; null puts the SDK back. */
export function setMagicConnectForTests(next: Connect | null): void {
  connect = next ?? siteConnect;
}

/** One client per account, chain and key while this page holds it; `forgotten` once the page lets it go. */
type Held = { client: Promise<MagicClient>; forgotten: boolean };
const held = new Map<string, Held>();
let watching: (() => void) | null = null;

const unavailable = (why: string) => new InAppSignerUnavailableError(why);
/** The page let this client go: another account signed in, or nobody is. */
const letGo = () => new SignInEndedError("This sign-in ended.");

/** Forgets the clients of every account but `account` (all of them for null). Their late answers are dropped. */
export function forgetMagicExcept(account: string | null): void {
  for (const [cacheKey, entry] of held) {
    if (account !== null && cacheKey.startsWith(`${account.toLowerCase()}:`)) continue;
    entry.forgotten = true;
    held.delete(cacheKey);
  }
}

/** Forgets every client and stops watching the sign-in: for tests. */
export function resetMagicForTests(): void {
  forgetMagicExcept(null);
  watching?.();
  watching = null;
}

/** The chain id a provider answered, as a number; NaN when it answered none. */
function chainIdOf(answer: unknown): number {
  return typeof answer === "string" && /^0x[0-9a-fA-F]+$/.test(answer) ? Number(BigInt(answer)) : typeof answer === "number" ? answer : Number.NaN;
}

/** The client must still be logged in as `account`, on `chainId`. */
async function prove(client: MagicClient, account: string, chainId: EthereumChainId): Promise<void> {
  // Only Magic's plain answer that the account isn't logged in (none is, or another is) ends the sign-in, and only a login
  // answer of exactly `true` proves it (`magicAccountState`). An answer that says neither refuses as the wallet's failure,
  // and a read that failed stays as it came.
  const state = await magicAccountState(client, account);
  if (state === "ended" || state === "another") throw new SignInEndedError("Magic's sign-in for this account ended.");
  if (state !== "current") throw unavailable("Magic's answer about this account's login couldn't be read.");
  if (chainIdOf(await client.rpcProvider.request({ method: "eth_chainId" })) !== chainId) throw unavailable("Magic answered for another chain.");
}

/** `account`'s client on `chainId` with `key`, made once, proven once made. */
function hold(account: string, chainId: EthereumChainId, key: string): Held {
  // Watched from the first client on, so a page that only signed an offer also lets it go when the account changes.
  watching ??= subscribeIdentity(() => forgetMagicExcept(getIdentity()?.signer ?? null));
  const cacheKey = `${account}:${chainId}:${key}`;
  const found = held.get(cacheKey);
  if (found) return found;
  const entry: Held = {
    client: withDeadline(CONNECT_DEADLINE_MS, async () => {
      const client = await connect(key, chainId);
      await prove(client, account, chainId);
      return client;
    }),
    forgotten: false,
  };
  held.set(cacheKey, entry);
  // A client that failed, or took too long, is let go: the next signature makes a new one.
  entry.client.catch(() => {
    if (held.get(cacheKey) === entry) held.delete(cacheKey);
  });
  return entry;
}

/** The client of `entry`, proven again for this signature; refused once the page forgot it. */
async function ready(entry: Held, account: string, chainId: EthereumChainId): Promise<MagicClient> {
  const client = await entry.client;
  if (entry.forgotten) throw letGo();
  await prove(client, account, chainId);
  if (entry.forgotten) throw letGo();
  return client;
}

const quantity = (value: bigint | number) => `0x${BigInt(value).toString(16)}`;

/** The request Magic signs: every field of `tx`, as canonical JSON-RPC quantities. */
export function magicTransaction(account: string, tx: SignableTransaction) {
  return {
    from: account,
    to: tx.to,
    data: tx.data,
    value: quantity(tx.value),
    gas: quantity(tx.gas),
    nonce: quantity(tx.nonce),
    maxFeePerGas: quantity(tx.maxFeePerGas),
    maxPriorityFeePerGas: quantity(tx.maxPriorityFeePerGas),
    chainId: quantity(tx.chainId),
    type: "0x2",
  };
}

const SIGNED = /^0x(?:[0-9a-fA-F]{2})+$/;

/**
 * The signed transaction in Magic's answer: a hex string, or the hex string under its own `raw` (the object Magic's SDK
 * answers with, which also holds the transaction it read). A hash, an empty answer or anything else is refused; the sender
 * then checks the bytes themselves.
 */
export function signedBytes(answer: unknown): Hex {
  const raw = typeof answer === "string" ? answer : answer !== null && typeof answer === "object" && Object.hasOwn(answer, "raw") ? (answer as { raw: unknown }).raw : null;
  // 32 bytes is a hash, never a signed transaction.
  if (typeof raw !== "string" || !SIGNED.test(raw) || raw.length <= 66) throw unavailable("Magic didn't answer with a signed transaction.");
  return raw as Hex;
}

/**
 * `account`'s Magic signer on `chainId` with `key`. Each signature's `guard` is asked right before Magic is: after the login
 * and the chain were proven again, with nothing awaited in between.
 */
export function magicSigner(account: string, chainId: EthereumChainId, key: string): Promise<TransactionSigner> {
  const self = account.toLowerCase();
  if (!key) return Promise.reject(unavailable("No Magic key here."));
  const entry = hold(self, chainId, key);
  return entry.client.then(() => {
    if (entry.forgotten) throw letGo();
    return {
      address: self,
      async signTransaction(tx: SignableTransaction, guard: () => void): Promise<Hex> {
        if (tx.chainId !== chainId) throw unavailable("Magic was made for another chain.");
        const client = await ready(entry, self, chainId);
        guard();
        const answer = await client.rpcProvider.request({ method: "eth_signTransaction", params: [magicTransaction(self, tx)] });
        if (entry.forgotten) throw letGo();
        return signedBytes(answer);
      },
    };
  });
}

/**
 * Signs `typedData` with `account`'s Magic client on `chainId` and `key`: an offer, whose domain and signer the offer signer
 * checks. `guard` is asked right before Magic is, as for a transaction.
 */
export async function magicSignTypedData(typedData: unknown, account: string, chainId: EthereumChainId, key: string, guard: () => void): Promise<string> {
  const self = account.toLowerCase();
  if (!key) throw unavailable("No Magic key here.");
  const entry = hold(self, chainId, key);
  const client = await ready(entry, self, chainId);
  guard();
  const signature = await signTypedData(typedData, self, client.rpcProvider);
  if (entry.forgotten) throw letGo();
  return signature;
}
