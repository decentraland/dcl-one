// Whether the page's token is reported as stolen, as the node answers it. The node refuses its sales; the page says why.
import { useShopQuery } from "@dcl/one-ui";
import { shopReads } from "@/data/lib/shop/reads";

export const REPORTED_LINE = "This item was reported as stolen. It can't be bought, sold or rented here.";

/** True only when the node says so: while it can't tell, or the read is out or failed, the page shows no warning. An old answer is read again first. */
export function useReportedToken(token: { chainId: number; contractAddress: string; tokenId: string } | null): boolean {
  const q = useShopQuery(
    token ? ["reported-token", token.chainId, token.contractAddress.toLowerCase(), token.tokenId] : null,
    (signal) => {
      const { client } = shopReads(signal);
      return client.market.reportedToken({ chainId: token!.chainId, contractAddress: token!.contractAddress, tokenId: token!.tokenId }, { signal });
    },
    { staleMs: 5 * 60_000 },
  );
  return !q.isFetching && !q.error && q.data?.data?.reported === true;
}
