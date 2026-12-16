// from: marketplace@3bf3662f:webapp/src/components/BidPage (BidPage.tsx), webapp/src/components/Routes/Routes.tsx;
//       catalyrst-v2 ui3/src/marketplace/pages/{MkBidPage,MkBidPage2}.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// The offer routes (token/:contractAddress/:tokenId/bid, item/:contractAddress/:itemId/bid): the item's page with the
// offer dialog open over it, so a link that names an offer still lands on one. Closing the dialog leaves the item's
// page. Without the Marketplace's offers (the "mana" audience) the link lands on the page alone.

import { useState } from "react";
import { Navigate, useNavigate } from "react-router";

import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import { shopPath } from "@shop/route-pages";
import { ItemDetailRoute } from "../../detail/ItemDetail";
import { EnsureQueryClient } from "../components/kit";
import { OfferEntry } from "../components/OfferEntry";
import { useTokenParams } from "../components/TokenAction";

function OfferRoute() {
  const ids = useTokenParams();
  const navigate = useNavigate();
  const access = useMarketplaceAccess("mana");
  // Once the dialog is open it waits out an access being read again, as a wallet changing account (OfferEntry).
  const [opened, setOpened] = useState(false);
  if (access === "on" && !opened) setOpened(true);
  // A link that names no item: the item's page says so.
  if (!ids) return null;
  const itemHref = ids.tokenId
    ? shopPath("tokenDetail", { contractAddress: ids.contractAddress, tokenId: ids.tokenId })
    : shopPath("itemDetail", { contractAddress: ids.contractAddress, itemId: ids.itemId! });
  if (access === "pending" && !opened) return null;
  if (access === "off") return <Navigate to={itemHref} replace />;
  return (
    <OfferEntry
      contractAddress={ids.contractAddress}
      on={ids.tokenId ? { tokenId: ids.tokenId } : { itemId: ids.itemId! }}
      onClose={() => navigate(itemHref, { replace: true })}
    />
  );
}

export default function TokenBid() {
  return (
    <>
      <ItemDetailRoute />
      <EnsureQueryClient>
        <OfferRoute />
      </EnsureQueryClient>
    </>
  );
}
