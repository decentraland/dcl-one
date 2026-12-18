// The transfer route (token/:contractAddress/:tokenId/transfer): the token's page with the transfer dialog open over it, as
// the offer routes open theirs (TokenBid.tsx). Closing the dialog leaves the token's page.

import { useNavigate } from "react-router";

import { shopPath } from "@shop/route-pages";
import { ItemDetailRoute } from "../../detail/ItemDetail";
import { EnsureQueryClient } from "../components/kit";
import { useTokenParams } from "../components/TokenAction";
import { TransferDialog } from "../components/TransferDialog";

function TransferRoute() {
  const ids = useTokenParams();
  const navigate = useNavigate();
  // A link that names no token: the token's page says so.
  if (!ids?.tokenId) return null;
  const { contractAddress, tokenId } = ids;
  return <TransferDialog contractAddress={contractAddress} tokenId={tokenId} onClose={() => navigate(shopPath("tokenDetail", { contractAddress, tokenId }), { replace: true })} />;
}

export default function TokenTransfer() {
  return (
    <>
      <ItemDetailRoute />
      <EnsureQueryClient>
        <TransferRoute />
      </EnsureQueryClient>
    </>
  );
}
