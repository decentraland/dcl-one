// from: shop@94584a5c:app/src/lib/tx-confirm.ts, app/src/lib/buy.ts (the direct, wallet-broadcast legs)
// Wallet writes on the Shop's EIP-1193 seam instead of an ethers signer. The wallet broadcasts, so it must
// already be on the transaction's chain: this only CHECKS (`requireChain`), moving the wallet is the
// seller's own click (the network notice's switch button), never a side effect of the action. A receipt
// is read from the target chain's RPC; a mined revert is final, a missing receipt is "pending", never a
// failure to retry around (re-sending could run a transfer or a mint twice).

import { assertReviewLive, type ReviewToken } from "@shop/model/review";
import { encodeFunctionData, type Abi } from "viem";

import { RefusedBeforeWallet } from "@dcl/one-ui/apps/shop/checkout/chain/wallet";
import { ERROR_COPY } from "@shop/checkout/lib/errors";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { isPolygon, type ChainId } from "@shop/model/chain";
import { askingFor, declined, requireChain, walletRefused, WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { AttemptBusyError, AttemptsUnreadableError, type Exit, type Opened } from "@shop/checkout/chain/attempts";
import { inTurn, settleAttempt } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { bounded, READ_TIMEOUT_MS, ReadTimeoutError } from "@web-core/bounded";
import { learnNonce, nonceKnown, nonceOf, noteSent } from "@shop/market/lib/sent";
import { AllowanceClearedError } from "@shop/market/lib/allowance";
import { endedByReport, ReportedTokenError, sellsReported } from "./reported";
import { attemptReads, asEarlier } from "./attempts";
import { rpc } from "./rpc";

export { bounded, READ_TIMEOUT_MS, ReadTimeoutError } from "@web-core/bounded";
export { declined, noFundsForFee, walletRefused } from "@shop/checkout/chain/wallet-network";

export class TxRevertedError extends Error {
  override name = "TxRevertedError";
  constructor(readonly txHash: string) {
    super("The transaction was reverted on chain.");
  }
}

/**
 * No receipt yet: the transaction may still mine. Show it as pending, never retry it. `clears`: it is the clearing of an
 * earlier allowance, so the new one is still to be approved. `allows`: what an approval would allow, which is another amount
 * than the one asked for now when it was sent for an earlier purchase.
 */
export class TxPendingError extends Error {
  override name = "TxPendingError";
  constructor(
    readonly txHash: string,
    what: string,
    readonly clears = false,
    readonly allows: bigint | null = null,
  ) {
    super(`${what} is still pending. It may still complete; check again in a moment.`);
  }
}

export function isTxPending(e: unknown): e is TxPendingError {
  return (e as { name?: string } | null)?.name === "TxPendingError";
}

/** A buy dialog's answer when the sale went out and its wait ran out: it may still complete, and is never sent again. The dialog keeps checking (`useTxWatch`). */
export const SALE_STILL_PENDING = "Your purchase was sent, and the network hasn't confirmed it yet. We'll keep checking here. You can also close this: it goes on either way, and it is never sent twice.";

/** A buy dialog's answer when the wait that ran out was the MANA approval's: the sale itself was never sent. */
export const APPROVAL_STILL_PENDING = "Your MANA authorization is still confirming, so nothing was bought yet. We'll keep checking here, and you can finish your purchase once it confirms.";

/** What a buy dialog says over its Buy once that approval confirmed. */
export const APPROVAL_CONFIRMED = "Your MANA authorization confirmed. Press Buy to finish your purchase.";

/** The same once what confirmed was the clearing of an earlier allowance (`@shop/market/lib/allowance`). */
export const ALLOWANCE_CLEARED = "Your earlier MANA authorization was cleared. Press Buy to finish your purchase: your wallet will ask for the new one first.";

/** A buy dialog's answer when that approval can't confirm any more: the wallet cancelled it, or sent something else in its place. */
export const APPROVAL_DROPPED = "Your MANA authorization was cancelled or replaced in your wallet, so nothing was bought. Buy again to send a new one.";

/** A buy dialog's answer when the purchase itself reverted. */
const SALE_REVERTED = "The purchase failed on-chain: the listing may have been sold or cancelled. Nothing was bought.";

/** The same when it can't confirm any more. */
export const SALE_DROPPED = "Your purchase was cancelled or replaced in your wallet. Nothing was bought.";

/** Added to a pending answer about a transaction whose end only its receipt can tell (`@shop/market/lib/sent`). */
export const RELOAD_IF_CANCELLED = " If you cancelled it in your wallet, reload the page to try again.";

/** A buy dialog's answer when the MANA approval reverted: the sale was never sent. */
export const APPROVAL_REVERTED = "Your MANA authorization failed on-chain, so nothing was bought. Buy again to send a new one.";

/** What someone reads when their wallet is on another account than their sign-in: only one of these two ends it. */
export const WALLET_ON_ANOTHER_ACCOUNT = ERROR_COPY.otherAccount;

/**
 * The wallet is no longer on the account a write was decided for: that write was not signed or sent. `approvalSent`
 * says a MANA approval had already gone out for the purchase it stopped.
 */
export class WalletAccountChangedError extends RefusedBeforeWallet {
  override name = "WalletAccountChangedError";
  readonly approvalSent: boolean;
  constructor(opts: { approvalSent?: boolean } = {}) {
    super(
      opts.approvalSent
        ? "Your MANA authorization went out, but your wallet then switched accounts, so the purchase stopped before it was sent and nothing was bought. Switch back to the account you started with and buy again."
        : WALLET_ON_ANOTHER_ACCOUNT,
    );
    this.approvalSent = !!opts.approvalSent;
  }
}

/** The token isn't the account's any more. */
export class TokenMovedError extends Error {
  override name = "TokenMovedError";
}

/**
 * The listing was sold, repriced or taken down, or it ran out: the purchase wasn't signed or sent. `approvalSent` as for
 * another account.
 */
export class ListingEndedError extends RefusedBeforeWallet {
  override name = "ListingEndedError";
  readonly approvalSent: boolean;
  constructor(opts: { approvalSent?: boolean } = {}) {
    super(
      opts.approvalSent
        ? "Your MANA authorization went out, but this listing is no longer available, so nothing was bought. You can turn that authorization off in Settings."
        : "This listing is no longer available, so nothing was bought. Refresh the page to see it as it is now.",
    );
    this.approvalSent = !!opts.approvalSent;
  }
}

/** The seller holds the token and doesn't let the marketplace take it right now: the purchase wasn't signed or sent. Another try now ends the same. */
export class SellerPermissionOffError extends RefusedBeforeWallet {
  override name = "SellerPermissionOffError";
  readonly approvalSent: boolean;
  constructor(opts: { approvalSent?: boolean } = {}) {
    super(
      opts.approvalSent
        ? "Your MANA authorization went out, but the seller isn't selling this item right now, so nothing was bought. You can try again later, or turn that authorization off in Settings."
        : "The seller isn't selling this item right now, so nothing was bought.",
    );
    this.approvalSent = !!opts.approvalSent;
  }
}

/** The chain didn't say in time whether the listing can be sold: the purchase wasn't signed or sent. It can be tried again. */
export class SellerPermissionUnreadError extends RefusedBeforeWallet {
  override name = "SellerPermissionUnreadError";
  readonly approvalSent: boolean;
  constructor(opts: { approvalSent?: boolean } = {}) {
    super(
      opts.approvalSent
        ? "Your MANA authorization went out, but we then couldn't check this listing, so nothing was bought. Try again in a moment, or turn that authorization off in Settings."
        : "We couldn't check this listing, so nothing was bought. Try again in a moment.",
    );
    this.approvalSent = !!opts.approvalSent;
  }
}

/** The wallet didn't say which account or network it is on: it is locked, or doesn't answer. It was asked for nothing else. */
export class WalletUnreadError extends RefusedBeforeWallet {
  override name = "WalletUnreadError";
  readonly code = 4100;
  constructor() {
    super(ERROR_COPY.walletUnauthorized);
  }
}

/**
 * The wallet names no account: it is locked, or not connected to this site. It keeps `Error`'s name, as failure reports know
 * it, and a refusal's code, so whoever pressed is told to unlock it.
 */
class NoWalletAccountError extends Error {
  readonly code = 4100;
  constructor() {
    super("Connect your wallet to continue.");
  }
}

/** Whether what stopped a write is that the wallet didn't answer the reads made right before it is asked: it was asked for nothing. */
export const walletSilent = (e: unknown): boolean => e instanceof WalletUnreadError || e instanceof NoWalletAccountError || e instanceof ReadTimeoutError;

/** A read of the wallet failed: one that disconnected, or answered nothing usable, didn't say either. What it did say stays: another network, or that its owner declined. */
const unread = (e: unknown): never => {
  throw e instanceof WrongNetworkError || e instanceof RefusedBeforeWallet || walletSilent(e) || declined(e) ? e : new WalletUnreadError();
};

export function isTxReverted(e: unknown): e is TxRevertedError {
  return (e as { name?: string } | null)?.name === "TxRevertedError";
}

/** The wallet or the relay was asked and its answer was lost: the write may have gone out. `relayed`: the relay had it, so the wallet's activity never shows it. */
export class OutcomeUnknownError extends Error {
  override name = "OutcomeUnknownError";
  constructor(
    readonly wait?: string,
    readonly relayed = false,
  ) {
    super("It isn't known whether the transaction went out.");
  }
}

/**
 * This one went nowhere, but one the relay was handed before on the same thing may still run: nothing else is sent for it.
 * `refused`: the relay's own refusal of this one, when it was asked. `check`: whether it still may, read again with nothing
 * sent or asked.
 */
export class EarlierMayRunError extends OutcomeUnknownError {
  constructor(readonly refused?: Error, relayed = true, readonly check?: () => Promise<boolean>, /** The one retry its owner may choose once warned. */ readonly exit?: Exit) {
    super(undefined, relayed);
  }
}

/** What `error` says to its owner. An email account (`relaysOnly`) never pays for it instead, so it reads the relay's refusal. */
export const failureFor = (error: unknown, relaysOnly: boolean): unknown => (relaysOnly && error instanceof EarlierMayRunError && error.refused ? error.refused : error);

/** Another request for the same thing is still open, or can't be looked for: it may have done it, so nothing says that this failed. */
export const earlierUntold = (error: unknown): error is AttemptBusyError | AttemptsUnreadableError => error instanceof AttemptBusyError || error instanceof AttemptsUnreadableError;

/**
 * How a MANA buy (approve, then the sale) that threw ended, for its dialog. `sent` is the sale's hash once its
 * `onSubmitted` had it: only that says the sale went out. A wait that ran out or a revert before it was the MANA
 * approval's. An approval still confirming carries its hash, and a second Buy then would send a second approval,
 * so that answer offers none. `clears`: what is still confirming is the clearing before that approval. `allows`: what that approval would allow.
 * `final`: another Buy can't succeed now, as the token is reported, its listing is over or its seller isn't selling it.
 */
export type PurchaseFailure = { kind: "pending"; txHash: string } | { kind: "approval-pending"; txHash: string; clears: boolean; allows: bigint | null } | { kind: "error"; message: string; final?: true };

/** What the dialog says while one of those two keeps confirming. */
export const stillPending = (failure: { kind: "pending" | "approval-pending"; txHash: string }): string =>
  (failure.kind === "pending" ? SALE_STILL_PENDING : APPROVAL_STILL_PENDING) + (nonceKnown(failure.txHash) ? "" : RELOAD_IF_CANCELLED);

/** What it says once one of them ended without the purchase (`useTxWatch`). */
export const endedText = (kind: "pending" | "approval-pending", end: "reverted" | "dropped"): string =>
  end === "dropped" ? (kind === "pending" ? SALE_DROPPED : APPROVAL_DROPPED) : kind === "pending" ? SALE_REVERTED : APPROVAL_REVERTED;

export function purchaseFailure(e: unknown, sent: string | null): PurchaseFailure {
  if (isTxPending(e)) return sent ? { kind: "pending", txHash: sent } : { kind: "approval-pending", txHash: e.txHash, clears: e.clears, allows: e.allows };
  if (declined(e)) return { kind: "error", message: "The request was cancelled. Nothing was bought." };
  if (isTxReverted(e))
    return { kind: "error", message: sent ? SALE_REVERTED : APPROVAL_REVERTED };
  if (sent) return { kind: "pending", txHash: sent };
  // It ended right after an earlier allowance was cleared for it: both are said.
  if (e instanceof AllowanceClearedError && e.cause instanceof ListingEndedError) return { kind: "error", message: `${e.message} ${e.cause.message}`, final: true };
  if (e instanceof AllowanceClearedError && (e.cause instanceof SellerPermissionOffError || e.cause instanceof SellerPermissionUnreadError)) return { kind: "error", message: `${e.message} ${e.cause.message}`, ...(e.cause instanceof SellerPermissionOffError ? { final: true } : {}) };
  return { kind: "error", message: (e as Error)?.message || "We couldn't complete the purchase. Nothing was bought.", ...(endedByReport(e) || e instanceof ListingEndedError || e instanceof SellerPermissionOffError ? { final: true } : {}) };
}

export async function walletAccount(provider: Eip1193Provider): Promise<string> {
  const accounts = (await provider.request({ method: "eth_accounts" })) as string[] | undefined;
  const account = accounts?.[0];
  if (!account) throw new NoWalletAccountError();
  return account.toLowerCase();
}

export type WriteCall = {
  chainId: ChainId;
  to: string;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
  value?: bigint;
  /** The order or offer confirmed, for a call that names only its token (`inTurn`). */
  reviewed?: string;
  /** The account this call was decided for: another one on the wallet throws WalletAccountChangedError, unprompted. */
  account?: string;
  /** Bound on the wallet's network and account reads before the prompt: a late answer ends the call unprompted. */
  readTimeoutMs?: number;
  /** A failure of those two reads is a WalletUnreadError, for a caller that has more to say of what the wallet wasn't asked. Otherwise it is the wallet's own. */
  tellsUnread?: boolean;
  /**
   * The buyer's confirmation this call is for (`@shop/model/review`): read after the network and account reads, right
   * before the wallet is asked. Ended, nothing is asked of it (`ReviewEndedError`).
   */
  review: ReviewToken;
  /** The caller's last look at what it buys, once more than any wait before this call. Throwing asks the wallet for nothing. */
  check?: () => Promise<void>;
  /** Every check passed and the wallet is asked next. */
  onAsk?: () => void;
};

/** Sends one contract call from the wallet. Throws WrongNetworkError without prompting on another chain. */
export async function sendCall(provider: Eip1193Provider, call: WriteCall): Promise<string> {
  const read = <T>(r: Promise<T>) => {
    const answer = call.readTimeoutMs !== undefined ? bounded(r, call.readTimeoutMs) : r;
    return call.tellsUnread ? answer.catch(unread) : answer;
  };
  const data = encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args } as never);
  // Asked before the wallet's network and account are read: it can move while the node answers.
  const [reported] = await Promise.all([sellsReported({ chainId: call.chainId, to: call.to, data }), call.check?.()]);
  if (reported) throw new ReportedTokenError();
  await read(requireChain(provider, call.chainId));
  const from = await read(walletAccount(provider));
  if (call.account && from !== call.account.toLowerCase()) throw new WalletAccountChangedError();
  const tx: Record<string, string> = { from, to: call.to, data };
  if (call.value) tx.value = `0x${call.value.toString(16)}`;
  const ask = async (record?: Opened) => {
    let hash: string;
    try {
      hash = (await provider.request(askingFor({ method: "eth_sendTransaction", params: [tx] }, call))) as string;
    } catch (e) {
      if (walletRefused(e)) record?.refused();
      throw e;
    }
    if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("The wallet did not return a transaction hash.");
    record?.sent(hash);
    noteSent(hash, from);
    void learnNonce((method, params) => provider.request({ method, params }), hash).then(() => {
      const nonce = nonceOf(hash, from);
      if (nonce !== null) record?.learnt(nonce);
    });
    return hash;
  };
  if (!isPolygon(call.chainId)) {
    assertReviewLive(call.review);
    call.onAsk?.();
    return ask();
  }
  // Beside one on the same thing that may still run, this would be a second one, or be undone by it.
  const same = { chainId: call.chainId, from, to: call.to, data };
  return inTurn(same, "wallet", { review: call.review, reads: attemptReads(same), reviewed: call.reviewed }, async (turn) => {
    assertReviewLive(call.review);
    call.onAsk?.();
    return ask(turn.open());
  }).catch(asEarlier);
}

export type ReceiptLog = { address: string; topics: `0x${string}`[]; data: `0x${string}` };
export type Receipt = { status?: string; transactionHash?: string; blockNumber?: string; logs?: ReceiptLog[] } | null;

/** The block a receipt says its transaction mined in, or null when it names none that can be read. */
export const minedBlock = (receipt: { blockNumber?: unknown }): bigint | null =>
  typeof receipt.blockNumber === "string" && /^0x[0-9a-f]+$/i.test(receipt.blockNumber) ? BigInt(receipt.blockNumber) : null;

export type WaitOptions = {
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Bound on each read (READ_TIMEOUT_MS by default): a read that takes longer counts as a failed one. */
  readTimeoutMs?: number;
};

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Polls the target chain for the receipt. Resolves on success; TxRevertedError on a revert; TxPendingError on timeout. */
export async function waitForReceipt(chainId: ChainId, txHash: string, what = "The transaction", opts: WaitOptions = {}): Promise<string> {
  return (await waitForMined(chainId, txHash, what, opts)).hash;
}

/** `waitForReceipt`, also with the block the receipt says it mined in (null when it says none that can be read), and what it logged. */
export async function waitForMined(chainId: ChainId, txHash: string, what = "The transaction", opts: WaitOptions = {}): Promise<{ hash: string; block: bigint | null; logs: ReceiptLog[] }> {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const pollMs = opts.pollMs ?? 3_000;
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? Date.now;
  const started = now();
  for (;;) {
    let receipt: Receipt = null;
    try {
      receipt = await bounded(rpc<Receipt>(chainId, "eth_getTransactionReceipt", [txHash]), opts.readTimeoutMs ?? READ_TIMEOUT_MS);
    } catch {
      // A failed (or unanswered) read is not a revert: keep waiting until the deadline.
    }
    if (receipt?.status === "0x1" || receipt?.status === "0x0") await settleAttempt(txHash);
    if (receipt?.status === "0x1") return { hash: txHash, block: minedBlock(receipt), logs: receipt.logs ?? [] };
    if (receipt?.status === "0x0") throw new TxRevertedError(txHash);
    void learnNonce((method, params) => rpc(chainId, method, params), txHash);
    if (now() - started >= timeoutMs) throw new TxPendingError(txHash, what);
    await sleep(pollMs);
  }
}

export type TypedData = {
  domain: Record<string, unknown>;
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
};

function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonSafe(v)]));
  return value;
}

/**
 * `eth_signTypedData_v4`, with the EIP712Domain type derived from the domain's fields. `review` is read right before the
 * wallet is asked; whatever posts the signature reads it again once it is back.
 */
export async function signTypedData(provider: Eip1193Provider, account: string, data: TypedData, review: ReviewToken): Promise<`0x${string}`> {
  assertReviewLive(review);
  const domainFields: { name: string; type: string }[] = [];
  if ("name" in data.domain) domainFields.push({ name: "name", type: "string" });
  if ("version" in data.domain) domainFields.push({ name: "version", type: "string" });
  if ("chainId" in data.domain) domainFields.push({ name: "chainId", type: "uint256" });
  if ("verifyingContract" in data.domain) domainFields.push({ name: "verifyingContract", type: "address" });
  if ("salt" in data.domain) domainFields.push({ name: "salt", type: "bytes32" });
  const payload = JSON.stringify(
    jsonSafe({ types: { EIP712Domain: domainFields, ...data.types }, domain: data.domain, primaryType: data.primaryType, message: data.message }),
  );
  const signature = (await provider.request(askingFor({ method: "eth_signTypedData_v4", params: [account, payload] }, { review }))) as string;
  if (typeof signature !== "string" || !signature.startsWith("0x")) throw new Error("The wallet returned an invalid signature.");
  return signature as `0x${string}`;
}

/** The chain id as a 32-byte salt: the Decentraland contracts' EIP-712 domain carries the chain there. */
export function chainSalt(chainId: ChainId): `0x${string}` {
  return `0x${chainId.toString(16).padStart(64, "0")}`;
}
