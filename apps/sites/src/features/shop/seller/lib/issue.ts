// from: shop@94584a5c:app/src/lib/issue.ts
// "Issue copies": the creator mints fresh copies of their own published item to wallets, the builder's
// MintItemsModal flow. `ERC721CollectionV2.issueTokens(beneficiaries, itemIds)` mints one token per entry,
// so N copies to one address repeats it N times in the two aligned arrays. The creator is always a minter
// of their own collection. Only the relay sends it, with no fee: after an answer that leaves the first one unknown, it may
// still mint, and a second call from the wallet would mint twice.

import { openBatch } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { batchRows, buildIssueArgs, type IssueEntry } from "@shop/market/issueBatch";
import type { ReviewToken } from "@shop/model/review";
import { decodeFunctionData, encodeFunctionData } from "viem";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import type { ChainId } from "@shop/model/chain";
import { COLLECTION_V2_ABI, collectionV2 } from "@shop/market/lib/contracts";
import { sendMetaTransaction } from "../../market/lib/metaTx";
import { postingWith } from "../../market/lib/trades";
import { readContract } from "../../market/lib/rpc";
import { bounded, READ_TIMEOUT_MS, waitForReceipt, type WaitOptions } from "../../market/lib/tx";
import { guardStep } from "../../market/purchase/outcome";

/** Fewer copies are left than asked for, or nobody says how many: nothing was signed or sent. */
export class SupplyError extends Error {
  override name = "SupplyError";
  /** `left`: how many the chain says, when it does. */
  constructor(message: string, readonly left?: number) {
    super(message);
  }
}

const batchCall = (entries: IssueEntry[], itemId: string) => {
  const { beneficiaries, itemIds } = buildIssueArgs(entries, itemId);
  return { abi: COLLECTION_V2_ABI, functionName: "issueTokens", args: [beneficiaries as `0x${string}`[], itemIds.map((id) => BigInt(id))] } as const;
};

/** The rows of the account's batch of this item that may still run: the only one its collection takes until then. Null with none, or when they wouldn't send that same one. */
export function unconfirmedBatch({ account, contractAddress, chainId, itemId }: { account: string; contractAddress: string; chainId: ChainId; itemId: string }): IssueEntry[] | null {
  const data = openBatch({ chainId, to: contractAddress as `0x${string}`, from: account as `0x${string}`, data: encodeFunctionData(batchCall([], itemId)) });
  if (!data) return null;
  try {
    const { functionName, args } = decodeFunctionData({ abi: COLLECTION_V2_ABI, data });
    const rows = functionName === "issueTokens" ? batchRows(args[0]) : [];
    return encodeFunctionData(batchCall(rows, itemId)) === data ? rows : null;
  } catch {
    return null;
  }
}

/** Upstream `issueTokens`: one batch; resolves with the confirmed hash. Throws a `MetaTransactionError` when the relay sent nothing. */
export async function issueTokens(opts: {
  provider: Eip1193Provider;
  /** The confirmation this is for (`@shop/model/review`): read right before each wallet or relay action. */
  review: ReviewToken;
  /** The account that confirmed it: a wallet on another one signs and sends nothing. */
  account?: string;
  contractAddress: string;
  chainId: ChainId;
  entries: IssueEntry[];
  itemId: string;
  wait?: WaitOptions;
}): Promise<string> {
  const call = batchCall(opts.entries, opts.itemId);
  const copies = call.args[0].length;
  if (copies === 0) throw new Error("No copies to issue");
  // Read right before it is signed for: a copy sold or issued since the form opened counts too.
  const enoughLeft = async () => {
    const item = (await bounded(readContract({ chainId: opts.chainId, address: opts.contractAddress, abi: COLLECTION_V2_ABI, functionName: "items", args: [BigInt(opts.itemId)] }), opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS).catch(() => null)) as readonly [string, bigint, bigint] | null;
    if (!item) throw new SupplyError("We couldn't check how many copies are left, so nothing was sent. Try again in a moment.");
    const left = item[1] > item[2] ? item[1] - item[2] : 0n;
    if (left < BigInt(copies)) throw new SupplyError(`${left === 1n ? "Only 1 copy is" : left === 0n ? "No copies are" : `Only ${left} copies are`} left to issue, so nothing was sent.`, Number(left));
  };
  return guardStep(opts.provider, async ({ provider, onPosted }) => {
    const hash = await sendMetaTransaction({ review: opts.review, account: opts.account, beforeSign: enoughLeft, provider, contract: collectionV2(opts.chainId, opts.contractAddress), kind: "collection", functionData: encodeFunctionData(call), fetchImpl: postingWith(onPosted) });
    return waitForReceipt(opts.chainId, hash, "The mint", opts.wait);
  });
}
