// The last look before a wallet signs a sale: a call that sells or rents a token reported as stolen isn't signed.
// The node refuses these where a purchase goes through it; one sent from a wallet straight to the chain does not.
import { bounded } from "@web-core/bounded";
import { getDocumentShopClient } from "@shop/api/document-client";
import { ERROR_COPY } from "@shop/checkout/lib/errors";
import { AllowanceClearedError } from "@shop/market/lib/allowance";
import { soldTokens } from "@shop/market/lib/soldTokens";

/** How long the node has to answer: past it, the sale goes on. */
const ANSWER_MS = 4_000;

/** Nothing was sent: the call sells a token reported as stolen. */
export class ReportedTokenError extends Error {
  override name = "ReportedTokenError";
  /** EIP-1193's 4100, as the flows read a refusal before the network. */
  readonly code = 4100;
  /** This purchase's own MANA approval had gone out by then, and stands. */
  readonly approvalSent: boolean;
  constructor({ approvalSent = false }: { approvalSent?: boolean } = {}) {
    super(approvalSent ? "Your MANA authorization went out, but this item was then reported as stolen, so nothing was bought. You can turn that authorization off in Settings." : ERROR_COPY.reported);
    this.approvalSent = approvalSent;
  }
}

/** Whether a report stopped the write, also right after an earlier MANA allowance was cleared for it: trying again can't succeed. */
export const endedByReport = (e: unknown): boolean => e instanceof ReportedTokenError || (e instanceof AllowanceClearedError && e.cause instanceof ReportedTokenError);

type Token = { chainId: number; contractAddress: string; tokenId: string };

/** Whether the node says the token is reported; false when it can't tell or doesn't answer. */
export async function tokenReported(token: Token): Promise<boolean> {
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

/** Whether a token `call` sells is reported (`tokenReported`). */
export async function sellsReported(call: { chainId: number; to: string; data: string }): Promise<boolean> {
  const tokens = soldTokens(call.chainId, call.to, call.data);
  const answers = await Promise.all(tokens.map((token) => tokenReported({ chainId: call.chainId, contractAddress: token.contract, tokenId: token.tokenId.toString() })));
  return answers.includes(true);
}

/** Before a step paid ahead of the sale (a permission, a MANA approval, a listing taken down): the sale would be refused after it. */
export async function refuseReported(token: Token): Promise<void> {
  if (await tokenReported(token)) throw new ReportedTokenError();
}
