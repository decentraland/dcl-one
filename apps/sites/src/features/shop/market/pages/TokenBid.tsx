// from: marketplace@3bf3662f:webapp/src/components/BidPage (BidPage.tsx), webapp/src/components/Routes/Routes.tsx;
//       catalyrst-v2 ui3/src/marketplace/pages/{MkBidPage,MkBidPage2}.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// The offer routes (token/:contractAddress/:tokenId/bid, item/:contractAddress/:itemId/bid): the item's page with the
// offer dialog open over it, so a link that names an offer still lands on one. Closing the dialog leaves the item's
// page. Without the Marketplace's offers (the "mana" audience) the link lands on the page alone.

import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Navigate, useNavigate } from "react-router";

import { ShopSendOffer } from "@dcl/one-ui";
import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import type { CatalogItem } from "@catalyst-api/market/CatalogItem";
import { isPolygon, type ChainId } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";
import { ItemDetailRoute } from "../../detail/ItemDetail";
import { EnsureQueryClient, LoadFailure } from "../components/kit";
import { itemManaPrice, OfferDialog, type BidSubject } from "../components/OfferDialog";
import { useIsOwner, useToken, useTokenParams } from "../components/TokenAction";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";

/** The dialog with a message in place of the offer, for an item that can't take one. */
function Unavailable({ name, message, onClose }: { name: string; message: ReactNode; onClose: () => void }) {
  return <ShopSendOffer item={{ name }} step={{ kind: "message", message }} onClose={onClose} />;
}

function TokenOffer({ contractAddress, tokenId, onClose }: { contractAddress: string; tokenId: string; onClose: () => void }) {
  const query = useToken(contractAddress, tokenId);
  const owner = useIsOwner(query.data ?? null);
  // The item's page shows its own loading state meanwhile.
  if (query.isPending) return null;
  if (query.isError || !query.data)
    return (
      <Unavailable
        name="This item"
        message={query.isError ? <LoadFailure error={query.error} what="This item" onRetry={() => void query.refetch()} /> : <p role="alert">This item does not exist or is not indexed yet.</p>}
        onClose={onClose}
      />
    );
  const token = query.data;
  const subject: BidSubject = {
    target: { contractAddress: token.contractAddress, chainId: token.chainId as ChainId, tokenId: token.tokenId },
    name: token.name,
    image: token.image,
    owner: token.owner,
    rarity: token.rarity,
    price: token.listing?.price?.kind === "mana" ? token.listing.price.wei : null,
    href: shopPath("tokenDetail", { contractAddress: token.contractAddress, tokenId: token.tokenId }),
  };
  return <OfferDialog subject={subject} isOwner={owner} onClose={onClose} />;
}

function ItemOffer({ contractAddress, itemId, onClose }: { contractAddress: string; itemId: string; onClose: () => void }) {
  const query = useQuery({
    queryKey: ["catalog-item", contractAddress, itemId],
    queryFn: async () => (await shopClient().catalog.items<{ data?: CatalogItem[] }>({ contractAddress, itemId, first: 1 })).data?.[0] ?? null,
  });
  if (query.isPending) return null;
  const item = query.data;
  // A bid names the collection and item it is for, and is signed (by an in-app signer, without a prompt): only on an
  // item the catalogue knows, never on whatever contract a link names.
  if (!item)
    return query.isError ? (
      <Unavailable name="This item" message={<LoadFailure error={query.error} what="This item's details" onRetry={() => void query.refetch()} />} onClose={onClose} />
    ) : (
      <Unavailable
        name="This item"
        message={
          <p role="status" data-testid="shop-item-bid-unknown">
            This item isn&apos;t in the Shop&apos;s catalogue, so it can&apos;t take bids.
          </p>
        }
        onClose={onClose}
      />
    );
  if (!isPolygon(item.chainId as ChainId))
    return (
      <Unavailable
        name={item.name}
        message={
          <p role="status" data-testid="shop-item-bid-unsupported">
            Bids on any copy of an item are only taken for Polygon collections. Bid on a specific token instead.
          </p>
        }
        onClose={onClose}
      />
    );
  const subject: BidSubject = {
    target: { contractAddress, chainId: item.chainId as ChainId, itemId },
    name: item.name,
    image: item.thumbnail ?? "",
    owner: null,
    rarity: item.rarity ?? null,
    creator: item.creator || null,
    price: itemManaPrice(item),
    href: shopPath("itemDetail", { contractAddress, itemId }),
  };
  return <OfferDialog subject={subject} isOwner={false} onClose={onClose} />;
}

function OfferRoute() {
  const ids = useTokenParams();
  const navigate = useNavigate();
  const access = useMarketplaceAccess("mana");
  // A link that names no item: the item's page says so.
  if (!ids) return null;
  const itemHref = ids.tokenId
    ? shopPath("tokenDetail", { contractAddress: ids.contractAddress, tokenId: ids.tokenId })
    : shopPath("itemDetail", { contractAddress: ids.contractAddress, itemId: ids.itemId! });
  const close = () => navigate(itemHref, { replace: true });
  if (access === "pending") return null;
  if (access === "off") return <Navigate to={itemHref} replace />;
  return ids.tokenId ? (
    <TokenOffer contractAddress={ids.contractAddress} tokenId={ids.tokenId} onClose={close} />
  ) : (
    <ItemOffer contractAddress={ids.contractAddress} itemId={ids.itemId!} onClose={close} />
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
