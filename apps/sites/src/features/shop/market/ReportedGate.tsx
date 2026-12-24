import type { ReactNode } from "react";
import { useNavigate, useParams } from "react-router";
import { EmptyState, useShopQuery } from "@dcl/one-ui";
import { fetchTokenById } from "@shop/detail/api";
import { shopPath } from "@shop/route-pages";

import { shopReads } from "@/data/lib/shop/reads";
import { REPORTED_LINE, useReportedToken } from "../detail/reportedToken";

/** The pages that sell, rent or make an offer for the route's token, opened by its link: a reported one shows why it can't. */
export function ReportedGate({ children }: { children: ReactNode }) {
  const { contractAddress: contract = "", tokenId = "" } = useParams();
  const contractAddress = contract.toLowerCase();
  const navigate = useNavigate();
  const tokenQ = useShopQuery(contractAddress && tokenId ? ["token", contractAddress, tokenId] : null, (signal) => fetchTokenById(contractAddress, tokenId, shopReads(signal)), { staleMs: 0 });
  const chainId = tokenQ.data?.chainId;
  const reported = useReportedToken(chainId != null ? { chainId, contractAddress, tokenId } : null);
  if (!reported) return <>{children}</>;
  return (
    <div role="status" data-testid="token-reported">
      <EmptyState appearance="shop" titleAs="h1" title={REPORTED_LINE} actions={[{ label: "Back to the item", onClick: () => navigate(shopPath("tokenDetail", { contractAddress, tokenId })), variant: "outline" }]} />
    </div>
  );
}
