// from: shop@94584a5c:app/src/lib/issue.ts
// "Issue copies": the creator mints fresh copies of their own published item to wallets, the builder's
// MintItemsModal flow. `ERC721CollectionV2.issueTokens(beneficiaries, itemIds)` mints one token per entry,
// so N copies to one address repeats it N times in the two aligned arrays. The creator is always a minter
// of their own collection. Only the relay sends it, with no fee: after an answer that leaves the first one unknown, it may
// still mint, and a second call from the wallet would mint twice.

import { buildIssueArgs, type IssueEntry } from "@shop/market/issueBatch";
import type { ReviewToken } from "@shop/model/review";
import { encodeFunctionData } from "viem";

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
  const { beneficiaries, itemIds } = buildIssueArgs(opts.entries, opts.itemId);
  if (beneficiaries.length === 0) throw new Error("No copies to issue");
  const call = { abi: COLLECTION_V2_ABI, functionName: "issueTokens", args: [beneficiaries as `0x${string}`[], itemIds.map((id) => BigInt(id))] } as const;
  // Read right before it is signed for: a copy sold or issued since the form opened counts too.
  const enoughLeft = async () => {
    const item = (await bounded(readContract({ chainId: opts.chainId, address: opts.contractAddress, abi: COLLECTION_V2_ABI, functionName: "items", args: [BigInt(opts.itemId)] }), opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS).catch(() => null)) as readonly [string, bigint, bigint] | null;
    if (!item) throw new SupplyError("We couldn't check how many copies are left, so nothing was sent. Try again in a moment.");
    const left = item[1] > item[2] ? item[1] - item[2] : 0n;
    if (left < BigInt(itemIds.length)) throw new SupplyError(`${left === 1n ? "Only 1 copy is" : left === 0n ? "No copies are" : `Only ${left} copies are`} left to issue, so nothing was sent.`, Number(left));
  };
  return guardStep(opts.provider, async ({ provider, onPosted }) => {
    const hash = await sendMetaTransaction({ review: opts.review, account: opts.account, beforeSign: enoughLeft, provider, contract: collectionV2(opts.chainId, opts.contractAddress), kind: "collection", functionData: encodeFunctionData(call), fetchImpl: postingWith(onPosted) });
    return waitForReceipt(opts.chainId, hash, "The mint", opts.wait);
  });
}
