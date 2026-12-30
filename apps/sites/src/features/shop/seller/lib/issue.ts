// from: shop@94584a5c:app/src/lib/issue.ts
// "Issue copies": the creator mints fresh copies of their own published item to wallets, the builder's
// MintItemsModal flow. `ERC721CollectionV2.issueTokens(beneficiaries, itemIds)` mints one token per entry,
// so N copies to one address repeats it N times in the two aligned arrays. The creator is always a minter
// of their own collection. The relay sends it with no fee; the wallet does only once its creator chose to pay, and never
// after an answer that leaves the first one unknown (it may still mint, and a second call would mint twice).

import { buildIssueArgs, type IssueEntry } from "@shop/market/issueBatch";
import type { ReviewToken } from "@shop/model/review";
import { encodeFunctionData } from "viem";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import type { ChainId } from "@shop/model/chain";
import { COLLECTION_V2_ABI, collectionV2 } from "@shop/market/lib/contracts";
import { sendMetaTransaction } from "../../market/lib/metaTx";
import { postingWith } from "../../market/lib/trades";
import { sendCall, waitForReceipt, type WaitOptions } from "../../market/lib/tx";
import { guardStep } from "../../market/purchase/outcome";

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
  /** Its creator chose to send it from the wallet and pay the fee. Without it only the relay sends it. */
  paid?: boolean;
  wait?: WaitOptions;
}): Promise<string> {
  const { beneficiaries, itemIds } = buildIssueArgs(opts.entries, opts.itemId);
  if (beneficiaries.length === 0) throw new Error("No copies to issue");
  const call = { abi: COLLECTION_V2_ABI, functionName: "issueTokens", args: [beneficiaries as `0x${string}`[], itemIds.map((id) => BigInt(id))] } as const;
  const from = { review: opts.review, account: opts.account };
  return guardStep(opts.provider, async ({ provider, onPosted }) => {
    const hash = opts.paid
      ? await sendCall(provider, { ...from, chainId: opts.chainId, to: opts.contractAddress, ...call })
      : await sendMetaTransaction({ ...from, provider, contract: collectionV2(opts.chainId, opts.contractAddress), kind: "collection", functionData: encodeFunctionData(call), fetchImpl: postingWith(onPosted) });
    return waitForReceipt(opts.chainId, hash, "The mint", opts.wait);
  });
}
