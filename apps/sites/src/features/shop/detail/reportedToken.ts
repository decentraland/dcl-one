// Whether the page's token is reported as stolen, as the node answers it. The node refuses its sales; the page says why.
import { useRef } from "react";

import { useShopQuery } from "@dcl/one-ui";
import { ReviewEndedError } from "@shop/model/review";
import { shopReads } from "@/data/lib/shop/reads";
import { ReportedTokenError } from "../market/lib/reported";

export const REPORTED_LINE = "This item was reported as stolen. It can't be bought, sold or rented here.";

/** What a purchase open on its page says once it can't go on: the token was reported, or its listing isn't the one reviewed. */
export const purchaseStopped = (reported: boolean): string => (reported ? REPORTED_LINE : "This listing changed. Close and review it again.");

/** What stopped a purchase, once its token is `reported`: the report ended its review, not a change of its listing. */
export const stoppedByReport = (e: unknown, reported: boolean): unknown =>
  reported && e instanceof ReviewEndedError ? new ReportedTokenError({ approvalSent: (e as { approvalSent?: boolean }).approvalSent }) : e;

/**
 * True only when the node says so: while it can't tell, or the read is out or failed, the page shows no warning. An old
 * answer is read again first; one this page already showed stays while it is read again, and goes if that read fails.
 */
export function useReportedToken(token: { chainId: number; contractAddress: string; tokenId: string } | null): boolean {
  const id = token ? `${token.chainId}/${token.contractAddress.toLowerCase()}/${token.tokenId}` : null;
  const known = useRef<string | null>(null);
  const q = useShopQuery(
    token ? ["reported-token", token.chainId, token.contractAddress.toLowerCase(), token.tokenId] : null,
    (signal) => {
      const { client } = shopReads(signal);
      return client.market.reportedToken({ chainId: token!.chainId, contractAddress: token!.contractAddress, tokenId: token!.tokenId }, { signal });
    },
    { staleMs: 5 * 60_000 },
  );
  if (q.error) known.current = null;
  else if (!q.isFetching && q.data !== undefined) known.current = q.data?.data?.reported === true ? id : null;
  return id !== null && known.current === id;
}
