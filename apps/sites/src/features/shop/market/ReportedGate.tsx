import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { EmptyState, useShopQuery } from "@dcl/one-ui";
import { fetchTokenById } from "@shop/detail/api";
import { shopPath } from "@shop/route-pages";

import { shopReads } from "@/data/lib/shop/reads";
import { REPORTED_LINE, useReportedToken } from "../detail/reportedToken";
import { useTokenParams } from "./components/TokenAction";

/**
 * `children`, until `ended`, when `instead` takes their place. Once the visitor pressed anything in them, their dialogs
 * included, they stay: something may have been sent, and only they follow how it ends. What they send next is refused by the
 * last look before a wallet signs (market/lib/reported.ts), and by the node.
 */
export function UntilPressed({ ended, instead, children }: { ended: boolean; instead: (stays: boolean) => ReactNode; children: ReactNode }) {
  const [pressed, setPressed] = useState(false);
  const press = () => setPressed(true);
  return (
    <>
      {ended ? instead(pressed) : null}
      {ended && !pressed ? null : (
        <div style={{ display: "contents" }} onClickCapture={press} onSubmitCapture={press}>
          {children}
        </div>
      )}
    </>
  );
}

/** The pages that sell, rent or make an offer for the route's token, opened by its link: a reported one shows why it can't. */
export function ReportedGate({ children }: { children: ReactNode }) {
  // As the page inside reads them: an id written another way in the link is still that token.
  const ids = useTokenParams();
  const contractAddress = ids?.contractAddress ?? "";
  const tokenId = ids?.tokenId ?? "";
  const navigate = useNavigate();
  const tokenQ = useShopQuery(contractAddress && tokenId ? ["token", contractAddress, tokenId] : null, (signal) => fetchTokenById(contractAddress, tokenId, shopReads(signal)), { staleMs: 0 });
  const chainId = tokenQ.data?.chainId;
  const reported = useReportedToken(chainId != null ? { chainId, contractAddress, tokenId } : null);
  return (
    <UntilPressed
      key={`${contractAddress}/${tokenId}`}
      ended={reported}
      instead={(stays) => (
        <div role="status" data-testid="token-reported">
          <EmptyState appearance="shop" titleAs={stays ? "p" : "h1"} title={REPORTED_LINE} actions={[{ label: "Back to the item", onClick: () => navigate(shopPath("tokenDetail", { contractAddress, tokenId })), variant: "outline" }]} />
        </div>
      )}
    >
      {children}
    </UntilPressed>
  );
}
