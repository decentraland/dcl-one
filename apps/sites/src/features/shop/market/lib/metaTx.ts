// from: shop@94584a5c:app/src/lib/buy.ts (cancelViaMetaTransaction, transferViaMetaTransaction),
//       app/src/lib/issue.ts (issueViaMetaTransaction); decentraland-transactions@3.3.0 src/sendMetaTransaction.ts
// Gasless writes on Polygon: the owner signs an EIP-712 MetaTransaction and the shared relay
// (`/transactions-api/v1/transactions`, v2's economy module) submits it and pays the gas. The collection
// contracts take `executeMetaTransaction(address,bytes,bytes32,bytes32,uint8)`, the off-chain
// marketplace the `(address,bytes,bytes)` variant; both recover the signer from the same typed data,
// differing only in the message field's name. A relay refusal is an answer with its code; a declined
// signature is the owner's answer and is never retried as a gas-paying transaction.

import { assertReviewLive, type ReviewToken } from "@shop/model/review";
import { encodeFunctionData, parseAbi, recoverTypedDataAddress } from "viem";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { catalystBase } from "@web-core/catalyst/client";
import { refusedBeforeBroadcast, readRelayRefusal, relayCooldown, type RelayRefusal } from "@dcl/one-ui/apps/shop/checkout/chain/metatx";
import { pageOverride } from "@web-core/shop-chain-env";
import { inTurn, revisionNow } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { payInstead, type RefusedCall } from "@shop/checkout/lib/relay-refusal";
import type { ContractData } from "@shop/market/lib/contracts";
import { asEarlier, attemptReads, readNonce } from "./attempts";
import { bounded, chainSalt, EarlierMayRunError, isTxReverted, signTypedData, walletAccount, WalletAccountChangedError } from "./tx";

export { readNonce } from "./attempts";

const EXECUTE_ABI = parseAbi([
  "function executeMetaTransaction(address userAddress, bytes functionSignature, bytes32 sigR, bytes32 sigS, uint8 sigV) payable returns (bytes)",
]);
const OFFCHAIN_EXECUTE_ABI = parseAbi(["function executeMetaTransaction(address _userAddress, bytes _functionData, bytes _signature) payable returns (bytes)"]);

export class MetaTransactionError extends Error {
  override name = "MetaTransactionError";
  constructor(
    message: string,
    readonly code: string,
    /** The relay's HTTP status, and whether it answered with an explicit refusal (`ok: false`). */
    readonly status?: number,
    readonly refused?: boolean,
    /** The relay's own word for the refusal (its daily limits), when it answered one. */
    readonly refusal: RelayRefusal = {},
    /** The relay says that nothing was broadcast (`refusedBeforeBroadcast`). Any other answer may have sent it. */
    readonly notSent = false,
    /** The relay's detail of the refusal, such as `stale_meta_transaction_nonce`. */
    readonly reason?: string,
    /** The call it turned down. */
    readonly call?: RefusedCall,
  ) {
    super(message);
  }
}

/** The lowest sale the relay takes with no fee (`MIN_SALE_VALUE_IN_WEI` in the node's relay). */
export const MIN_RELAYED_SALE_WEI = 10n ** 18n;

/** The relay's answer to a sale below that, known before anyone signs for it. The relay still has the last word on any other. */
const tooLowForRelay = (call: RefusedCall) => new MetaTransactionError("The price is too low for the relay", "sale_price_too_low", undefined, true, {}, true, undefined, call);

/**
 * The relay's word that the call itself would fail on chain (its simulation reverted, as an offer already accepted or
 * cancelled would), so sending it another way would fail too. A signed nonce that went stale, a relayer that refused to
 * sign, a contract the relay doesn't take or its own limits say nothing of the call.
 */
export function relayRejectsCall(error: MetaTransactionError): boolean {
  return error.code === "invalid_transaction" && error.reason !== "stale_meta_transaction_nonce";
}

/** What a wallet's owner reads of a call that would fail, where the action has no likelier cause to name: paying for it wouldn't help. */
export const CANT_COMPLETE = "It can't be completed right now.";

/** The chain rejected the call, or the relay says it would: for a cancellation, most often of a listing already sold or removed. */
export function callRejected(error: unknown): boolean {
  return isTxReverted(error) || (error instanceof MetaTransactionError && relayRejectsCall(error));
}

/**
 * The relay's base; POSTs go to `${relayBase()}/transactions` (decentraland-transactions `serverURL`). A test or a
 * local build may repoint it from the page (../../pageOverride).
 */
export function relayBase(): string {
  const fromPage = pageOverride<unknown>("__SHOP_RELAY__");
  return typeof fromPage === "string" ? fromPage : `${catalystBase()}/transactions-api/v1`;
}

/** Ledger answers v as 0/1; the contracts recover only 27/28. */
export function normalizeV(v: number): number {
  return v < 27 ? v + 27 : v;
}

export function splitSignature(signature: `0x${string}`): { r: `0x${string}`; s: `0x${string}`; v: number } {
  const hex = signature.slice(2);
  if (hex.length !== 130) throw new Error("Expected a 65-byte signature");
  return { r: `0x${hex.slice(0, 64)}`, s: `0x${hex.slice(64, 128)}`, v: normalizeV(Number.parseInt(hex.slice(128, 130), 16)) };
}

export type MetaTxKind = "collection" | "offchain";

/** The typed data a meta-transaction signs (decentraland-transactions `getDataToSign`). */
export function metaTransactionTypedData(contract: ContractData, kind: MetaTxKind, from: string, nonce: bigint, functionData: `0x${string}`) {
  const field = kind === "offchain" ? "functionData" : "functionSignature";
  return {
    domain: { name: contract.name, version: contract.version, verifyingContract: contract.address, salt: chainSalt(contract.chainId) },
    types: {
      MetaTransaction: [
        { name: "nonce", type: "uint256" },
        { name: "from", type: "address" },
        { name: field, type: "bytes" },
      ],
    },
    primaryType: "MetaTransaction",
    message: { nonce, from, [field]: functionData },
  };
}

/** The calldata the relay submits for a signed meta-transaction. */
export function executeMetaTransactionData(kind: MetaTxKind, from: string, signature: `0x${string}`, functionData: `0x${string}`): `0x${string}` {
  if (kind === "offchain") {
    const { r, s, v } = splitSignature(signature);
    const normalized = `${r}${s.slice(2)}${v.toString(16).padStart(2, "0")}` as `0x${string}`;
    return encodeFunctionData({ abi: OFFCHAIN_EXECUTE_ABI, functionName: "executeMetaTransaction", args: [from as `0x${string}`, functionData, normalized] });
  }
  const { r, s, v } = splitSignature(signature);
  return encodeFunctionData({ abi: EXECUTE_ABI, functionName: "executeMetaTransaction", args: [from as `0x${string}`, functionData, r, s, v] });
}

/**
 * Signs `functionData` as a meta-transaction on `contract` and hands it to the relay. Returns the relay's
 * transaction hash (the relay may re-submit with a higher fee: confirm by effect where one is readable).
 * Throws `EarlierMayRunError` when the relay sent nothing of this one while an earlier call on the same thing may still
 * run: paying for it could do it twice.
 */
export async function sendMetaTransaction(opts: {
  provider: Eip1193Provider;
  contract: ContractData;
  kind: MetaTxKind;
  functionData: `0x${string}`;
  fetchImpl?: typeof fetch;
  /** The nonce to sign instead of the contract's current one (a retry that must replace, never add to, a signed one). */
  nonce?: bigint;
  /** The order or offer confirmed, for a call that names only its token (`inTurn`). */
  reviewed?: string;
  /**
   * The account this write was decided for. Another one on the wallet throws WalletAccountChangedError before any
   * prompt, and a signature by another account is never posted.
   */
  account?: string;
  /** Bound on the account and nonce reads before the prompt: a late answer ends the write unprompted and unposted. */
  readTimeoutMs?: number;
  /**
   * The confirmation this write is for (`@shop/model/review`): read after the account and nonce reads, before the wallet is
   * asked to sign, and again once it has signed, before anything is posted. Ended, nothing is signed for or posted.
   */
  review: ReviewToken;
  /** Once the nonce is read, before the wallet is asked to sign: that read may have taken long. Throwing asks nothing. */
  beforeSign?: () => Promise<void>;
  /** The relay takes no sale this low, so nobody signs for it: it is refused as any other, once every check before it passed. */
  tooLow?: boolean;
  /** Once the wallet signed, before anything is posted: its answer may have taken long. Throwing posts nothing. */
  beforePost?: () => Promise<void>;
}): Promise<string> {
  const base = relayBase().replace(/\/$/, "");
  const checkCooldown = () => {
    const refusal = relayCooldown(base);
    if (refusal) throw new MetaTransactionError("Relay rate limited", "rate_limited", 429, false, refusal, true);
  };
  checkCooldown();
  const read = <T>(r: Promise<T>) => (opts.readTimeoutMs !== undefined ? bounded(r, opts.readTimeoutMs) : r);
  const from = await read(walletAccount(opts.provider));
  const expected = opts.account?.toLowerCase();
  if (expected && from !== expected) throw new WalletAccountChangedError();
  const call: RefusedCall = { chainId: opts.contract.chainId, from, to: opts.contract.address, data: opts.functionData, signIn: opts.review.signIn };
  return inTurn(call, "relay", { review: opts.review, reads: attemptReads(call), reviewed: opts.reviewed }, async (turn) => {
    const nonce = turn.nonce ?? opts.nonce ?? (await read(readNonce(opts.contract, from)));
    // Its caller keeps the nonce it asked for, and an earlier call may still run at another.
    if (opts.nonce !== undefined && opts.nonce !== nonce) throw new EarlierMayRunError();
    await opts.beforeSign?.();
    // The nonce's wait, and that check's: the wallet may have moved meanwhile.
    if (expected && (await read(walletAccount(opts.provider))) !== expected) throw new WalletAccountChangedError();
    if (opts.tooLow) {
      assertReviewLive(opts.review);
      const exit = turn.exit?.();
      const error = tooLowForRelay({ ...call, revision: revisionNow(call), exit });
      throw turn.earlier && !exit ? new EarlierMayRunError(error, true, turn.check) : error;
    }
    const typed = metaTransactionTypedData(opts.contract, opts.kind, from, nonce, opts.functionData);
    checkCooldown();
    const signature = await signTypedData(opts.provider, from, typed, opts.review);
    if (expected) {
      const signer = await recoverTypedDataAddress({ ...typed, signature } as Parameters<typeof recoverTypedDataAddress>[0]);
      if (signer.toLowerCase() !== expected) throw new WalletAccountChangedError();
    }
    const txData = executeMetaTransactionData(opts.kind, from, signature, opts.functionData);
    await opts.beforePost?.();
    // The wallet's wait: the confirmation may have ended while it asked.
    assertReviewLive(opts.review);
    checkCooldown();
    const record = turn.open(nonce);
    const res = await (opts.fetchImpl ?? fetch)(`${base}/transactions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transactionData: { from, params: [opts.contract.address, txData] } }),
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; txHash?: string; message?: string; code?: string; error?: unknown; reason?: unknown } | null;
    if (!body || body.ok === false || !body.txHash) {
      // The refusal's code: `code` (the upstream transactions-server's, which dcl-one's relay also answers), else
      // dcl-one's own `error` (its only one before), else the status.
      const refusal = readRelayRefusal(base, res, body);
      const code = refusal.error ?? String(res.status);
      const reason = typeof body?.reason === "string" ? body.reason : undefined;
      const asked: RefusedCall = { ...call };
      const error = new MetaTransactionError(body?.message ?? `The relay answered ${res.status}`, code, res.status, body?.ok === false, refusal, refusedBeforeBroadcast(body), reason, asked);
      if (error.notSent) {
        record.refused();
        asked.revision = revisionNow(call);
        asked.exit = turn.exit?.();
        if (turn.earlier && !asked.exit && payInstead(error)) throw new EarlierMayRunError(error, true, turn.check);
      }
      throw error;
    }
    record.sent(body.txHash);
    return body.txHash;
  }).catch(asEarlier);
}
