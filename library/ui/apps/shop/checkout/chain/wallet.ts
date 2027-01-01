// from: shop@94584a5c:app/src/lib/buy.ts (sendUseCredits), app/src/lib/trade-encoding.ts (amoyGasOverrides),
//       app/src/lib/network.ts (requireChain before a gas-paying leg)
// The buyer-submitted rail over the web Shop's EIP-1193 seam: the wallet broadcasts and pays gas, so it must
// already be on the settlement chain (checked, never switched: wallet/chain requireChain), and the
// receipt is then read over our own RPC. `onBroadcast` fires with the hash before the receipt is
// awaited: from that moment the call may be consumed on chain whatever happens next.

import { assertReviewLive, type ReviewToken } from "@shop/model/review";
import { isShared, type Opened } from "@shop/checkout/chain/attempts";
import { readerAttempts } from "@shop/checkout/chain/attempt-reads";
import { inTurn } from "./attempts";
import { numberToHex, type Hex } from "viem";

import type { Eip1193Provider } from "../../../../../web-core/auth/eip1193";
import { CHAIN, isPolygon, type ChainId } from "@shop/model/chain";
import { askingFor, requireChain, walletRefused } from "@shop/checkout/chain/wallet-network";
import { readMetaTxNonce } from "@shop/checkout/chain/metatx";
import { waitForReceipt, type ChainReader, type TxReceipt, type WaitOptions } from "./rpc";

/** Amoy enforces a ~25 gwei minimum priority fee that wallets often undershoot (upstream `amoyGasOverrides`). */
export function amoyGasOverrides(chainId: ChainId): { maxPriorityFeePerGas?: Hex; maxFeePerGas?: Hex } {
  if (chainId !== CHAIN.AMOY) return {};
  const tip = 30n * 10n ** 9n;
  return { maxPriorityFeePerGas: numberToHex(tip), maxFeePerGas: numberToHex(tip + 50n * 10n ** 9n) };
}

/** The wallet's first account, lowercase. */
export async function walletAccount(provider: Eip1193Provider): Promise<string> {
  let accounts: string[];
  try {
    accounts = ((await provider.request({ method: "eth_requestAccounts" })) as string[] | undefined) ?? [];
  } catch {
    accounts = ((await provider.request({ method: "eth_accounts" })) as string[] | undefined) ?? [];
  }
  const first = accounts[0];
  if (!first) throw new Error("Could not find a connected wallet account");
  return first.toLowerCase();
}

/**
 * A mined transaction that reverted. Carries the receipt: a revert rolls the call back, so nothing it
 * spent was consumed (upstream `isRevertedTxError` reads the same fact off the ethers receipt).
 */
export class TxRevertedError extends Error {
  override name = "TxRevertedError";
  constructor(
    readonly receipt: TxReceipt,
    what = "The transaction",
  ) {
    super(`${what} reverted on-chain`);
  }
}

/** Broadcast, but no receipt inside the window: it may still mine. Never a reason to release or retry. */
export class TxPendingError extends Error {
  override name = "TxPendingError";
  constructor(
    readonly txHash: string,
    what = "The transaction",
  ) {
    super(`${what} was submitted but not confirmed in time`);
  }
}

export type SendOptions = {
  provider: Eip1193Provider;
  reader: ChainReader;
  chainId: ChainId;
  from: string;
  to: string;
  data: Hex;
  value?: bigint;
  /** The buyer's confirmation this transaction is for: read right before it is handed to the wallet. */
  review: ReviewToken;
  /** Awaited right before that, once the network is the right one: a throw stops it there, with nothing sent. */
  check?: () => Promise<void>;
  /** Fired right before the transaction is handed to the wallet: from here it may be broadcast. */
  onHandoff?: () => void;
  /** Fired with the hash the moment the wallet hands it back: the point of no return. */
  onBroadcast?: (txHash: Hex) => void;
  /** Fired with its successful receipt, right before it resolves. */
  onConfirmed?: (receipt: TxReceipt) => void;
  wait?: WaitOptions;
  what?: string;
};

/** Submit from the wallet and wait for the receipt. Resolves only on success. */
export async function sendAndConfirm(opts: SendOptions): Promise<Hex> {
  await requireChain(opts.provider, opts.chainId);
  if (opts.check) {
    await opts.check();
    // It takes a while: the wallet may have moved to another network meanwhile.
    await requireChain(opts.provider, opts.chainId);
  }
  const request = {
    method: "eth_sendTransaction",
    params: [
      {
        from: opts.from,
        to: opts.to,
        data: opts.data,
        ...(opts.value ? { value: numberToHex(opts.value) } : {}),
        ...amoyGasOverrides(opts.chainId),
      },
    ],
  };
  const ask = async (record?: Opened) => {
    opts.onHandoff?.();
    try {
      return (await opts.provider.request(askingFor(request, opts))) as Hex;
    } catch (e) {
      if (walletRefused(e)) record?.refused();
      throw e;
    }
  };
  let txHash: Hex;
  if (isPolygon(opts.chainId) && isShared(opts.data)) {
    const reads = readerAttempts(opts.reader, opts.chainId, opts.from, () => readMetaTxNonce(opts.reader, { address: opts.to as Hex, chainId: opts.chainId, metaTx: "functionSignature" }, opts.from));
    txHash = await inTurn({ chainId: opts.chainId, from: opts.from, to: opts.to, data: opts.data }, "wallet", { review: opts.review, reads }, async (turn) => {
      assertReviewLive(opts.review);
      const record = turn.open();
      const hash = await ask(record);
      record.sent(hash);
      // Kept while the node still knows it: once replaced, only its nonce tells that it is over.
      void reads.learn(hash).then(
        (nonce) => void (nonce !== null && record.learnt(nonce)),
        () => {},
      );
      return hash;
    });
  } else {
    assertReviewLive(opts.review);
    txHash = await ask();
  }
  opts.onBroadcast?.(txHash);
  const receipt = await waitForReceipt(opts.reader, opts.chainId, txHash, opts.wait);
  if (!receipt) throw new TxPendingError(txHash, opts.what);
  if (receipt.status === "reverted") throw new TxRevertedError(receipt, opts.what);
  opts.onConfirmed?.(receipt);
  return txHash;
}

/** Upstream `isRevertedTxError`: the one post-broadcast failure whose credits are provably untouched. */
export function isRevertedTxError(err: unknown): boolean {
  return err instanceof TxRevertedError || (err as { name?: string } | null)?.name === "TxRevertedError";
}

/** Upstream `revertedTxHash`. */
export function revertedTxHash(err: unknown): string | null {
  return isRevertedTxError(err) ? ((err as TxRevertedError).receipt?.transactionHash ?? null) : null;
}

export function isPendingTxError(err: unknown): boolean {
  return err instanceof TxPendingError || (err as { name?: string } | null)?.name === "TxPendingError";
}

export { accountCodeKind, RefusedBeforeWallet, wasRefusedBeforeWallet } from "@shop/checkout/chain/wallet-network";

/**
 * The buyer turned the request down in the wallet (EIP-1193 4001, or ethers' ACTION_REJECTED): the one answer to a
 * transaction handed to the wallet that proves it was not sent. Any other failure there (4900 disconnected, 4901,
 * -32002, -32603, no code) may come after the wallet broadcast it.
 */
export function isWalletRefusal(err: unknown): boolean {
  // The request's own answer only: a cause nested under another error (a 4900, an RPC error) doesn't say the request itself
  // was turned down, so it proves nothing.
  const code = (err as { code?: unknown } | null)?.code;
  return code === 4001 || code === "ACTION_REJECTED" || code === WALLETCONNECT_USER_REJECTED;
}

/** WalletConnect's code for a request the user rejected in the wallet (its USER_REJECTED, 5000). */
const WALLETCONNECT_USER_REJECTED = 5000;
