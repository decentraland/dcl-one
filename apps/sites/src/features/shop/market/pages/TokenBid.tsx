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
import { OfferEntry, useOfferItem } from "../components/OfferEntry";
import { useToken, useTokenParams } from "../components/TokenAction";
import { useSendsOnEthereum } from "../../detail/lib/useEthereumPay";
import { useEthereumByEmail } from "../ethereum/capability";

type OfferIds = NonNullable<ReturnType<typeof useTokenParams>>;

/**
 * What is on Ethereum counts an email account that can pay there as a holder of MANA, by the token's or the item's own
 * row, as the item's page does. Only such an account has it read here.
 */
function OfferRoute() {
  const ids = useTokenParams();
  const pays = useEthereumByEmail();
  // A link that names no item: the item's page says so.
  if (!ids) return null;
  if (!pays) return <OfferOver ids={ids} />;
  return ids.tokenId ? <OnToken ids={ids} tokenId={ids.tokenId} /> : <OnItem ids={ids} itemId={ids.itemId!} />;
}

function OnToken({ ids, tokenId }: { ids: OfferIds; tokenId: string }) {
  const token = useToken(ids.contractAddress, tokenId);
  return <OfferOver ids={ids} chainId={token.data?.chainId} reading={token.isPending} />;
}

function OnItem({ ids, itemId }: { ids: OfferIds; itemId: string }) {
  const item = useOfferItem(ids.contractAddress, itemId);
  return <OfferOver ids={ids} chainId={item.data?.chainId} reading={item.isPending} />;
}

/** The dialog over the item's page. `chainId`: the item's, for an account that can pay on Ethereum itself. */
function OfferOver({ ids, chainId, reading = false }: { ids: OfferIds; chainId?: number; reading?: boolean }) {
  const navigate = useNavigate();
  const sendsOnEthereum = useSendsOnEthereum(chainId === undefined ? null : { chainId, contractAddress: ids.contractAddress });
  const answer = useMarketplaceAccess("resales", { sendsOnEthereum });
  const access = answer === "off" && reading ? "pending" : answer;
  // Once the dialog is open it waits out an access being read again, as a wallet changing account (OfferEntry).
  const [opened, setOpened] = useState(false);
  if (access === "on" && !opened) setOpened(true);
  const itemHref = ids.tokenId
    ? shopPath("tokenDetail", { contractAddress: ids.contractAddress, tokenId: ids.tokenId })
    : shopPath("itemDetail", { contractAddress: ids.contractAddress, itemId: ids.itemId! });
  if (access === "pending" && !opened) return null;
  if (access === "off") return <Navigate to={itemHref} replace />;
  return (
    <OfferEntry
      contractAddress={ids.contractAddress}
      on={ids.tokenId ? { tokenId: ids.tokenId } : { itemId: ids.itemId! }}
      sendsOnEthereum={sendsOnEthereum}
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
