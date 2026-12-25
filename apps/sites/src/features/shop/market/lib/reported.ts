// The last look before a wallet signs a sale: a call that sells or rents a token reported as stolen isn't signed.
// The node refuses these where a purchase goes through it; one sent from a wallet straight to the chain does not.
import { bounded } from "@web-core/bounded";
import { getDocumentShopClient } from "@shop/api/document-client";
import { ERROR_COPY } from "@shop/checkout/lib/errors";
import { soldTokens } from "@shop/market/lib/soldTokens";

/** How long the node has to answer: past it, the sale goes on. */
const ANSWER_MS = 4_000;

/** Nothing was sent: the call sells a token reported as stolen. */
export class ReportedTokenError extends Error {
  override name = "ReportedTokenError";
  /** EIP-1193's 4100, as the flows read a refusal before the network. */
  readonly code = 4100;
  constructor() {
    super(ERROR_COPY.reported);
  }
}

/** Whether the node says the token is reported; false when it can't tell or doesn't answer. */
export async function tokenReported(token: { chainId: number; contractAddress: string; tokenId: string }): Promise<boolean> {
  try {
    const client = getDocumentShopClient(() => {
      throw new Error("This page has no Shop client.");
    });
    const answer = await bounded(client.market.reportedToken({ chainId: token.chainId, contractAddress: token.contractAddress.toLowerCase(), tokenId: token.tokenId }), ANSWER_MS);
    return answer.data.reported === true;
  } catch {
    return false;
  }
}

/** Whether the node says a token `call` sells is reported; false when it can't tell or doesn't answer. */
export async function sellsReported(call: { chainId: number; to: string; data: string }): Promise<boolean> {
  const tokens = soldTokens(call.chainId, call.to, call.data);
  const answers = await Promise.all(tokens.map((token) => tokenReported({ chainId: call.chainId, contractAddress: token.contract, tokenId: token.tokenId.toString() })));
  return answers.includes(true);
}

/** Before the marketplace's permission is asked for: it would be paid, and outlive a sale that is then refused. */
export async function refuseReported(token: { chainId: number; contractAddress: string; tokenId: string }): Promise<void> {
  if (await tokenReported(token)) throw new ReportedTokenError();
}
