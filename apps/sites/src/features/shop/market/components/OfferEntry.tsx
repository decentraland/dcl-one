// from: marketplace@3bf3662f:webapp/src/components/BidPage (BidPage.tsx); catalyrst-v2
//       ui3/src/marketplace/pages/{MkBidPage,MkBidPage2}.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Who may make an offer, and on what: the one way into the offer dialog, for the item's page and for the offer links. It
// reads the token or the catalogue's item itself rather than trust what the page shows, and it goes away with the
// Marketplace's offers (the "mana" audience): the dialog unmounts, which revokes a write under way.

import { useQuery } from "@tanstack/react-query";
import { useEffect, type ReactNode } from "react";

import { ShopSendOffer } from "@dcl/one-ui";
import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { CreditCatalogItem } from "@catalyst-api/market/CreditCatalogItem";
import { sameAddress } from "@shop/model/address";
import { isPolygon, type ChainId } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { EthereumOffer } from "./EthereumOffer";
import { LoadFailure } from "./kit";
import { itemPrice, OfferDialog, type BidSubject } from "./OfferDialog";
import { useIsOwner, useToken } from "./TokenAction";

export type OfferEntryProps = {
  contractAddress: string;
  /** The token the offer is on, or the item when it is on any copy. */
  on: { tokenId: string } | { itemId: string };
  /** The page already knows this account owns the token, which the token's own read may not say yet. */
  owned?: boolean;
  /** The token's creator, for the card: a token's own read doesn't name it. */
  creator?: string | null;
  /** The page counts this account as a holder of MANA because it can pay for the token on Ethereum (access-rule.ts). */
  sendsOnEthereum?: boolean;
  onClose: () => void;
};

/** The dialog with a message in place of the offer, for an item that can't take one. */
function Unavailable({ name = "This item", message, onClose }: { name?: string; message: ReactNode; onClose: () => void }) {
  return <ShopSendOffer item={{ name }} step={{ kind: "message", message }} onClose={onClose} />;
}

function Reading({ onClose }: { onClose: () => void }) {
  return <Unavailable message={<p role="status">Loading the item…</p>} onClose={onClose} />;
}

/** One dialog per bidder and asset: another account, chain or item starts over, and ends what was under way. */
function OfferFor({ sendsOnEthereum = false, ...props }: { subject: BidSubject; isOwner: boolean; sendsOnEthereum?: boolean; onClose: () => void }) {
  const { account } = useShopWallet();
  const { target } = props.subject;
  // An email account pays for an offer on Ethereum from its own address, and has no wallet to ask it anything.
  if (sendsOnEthereum && "tokenId" in target)
    return <EthereumOffer key={[account, target.chainId, target.contractAddress, target.tokenId].join(":")} {...props} subject={{ ...props.subject, target }} />;
  return <OfferDialog key={[account, target.chainId, target.contractAddress, "tokenId" in target ? `token ${target.tokenId}` : `item ${target.itemId}`].join(":")} {...props} />;
}

function TokenOffer({ contractAddress, tokenId, owned, creator, sendsOnEthereum, onClose }: { contractAddress: string; tokenId: string; owned: boolean; creator: string | null; sendsOnEthereum: boolean; onClose: () => void }) {
  const query = useToken(contractAddress, tokenId);
  const owner = useIsOwner(query.data ?? null);
  if (query.isPending) return <Reading onClose={onClose} />;
  const token = query.data;
  // A later read that fails keeps the last answer: the dialog stays on it, and so does an offer being sent.
  if (!token || !sameAddress(token.contractAddress, contractAddress) || token.tokenId !== tokenId)
    return (
      <Unavailable
        message={query.isError && !token ? <LoadFailure error={query.error} what="This item" onRetry={() => void query.refetch()} /> : <p role="alert">This item does not exist or is not indexed yet.</p>}
        onClose={onClose}
      />
    );
  const subject: BidSubject = {
    target: { contractAddress: token.contractAddress, chainId: token.chainId as ChainId, tokenId: token.tokenId },
    name: token.name,
    image: token.image,
    owner: token.owner,
    rarity: token.rarity,
    category: token.category,
    creator,
    price: token.listing?.price?.kind === "mana" ? token.listing.price : null,
    href: shopPath("tokenDetail", { contractAddress: token.contractAddress, tokenId: token.tokenId }),
  };
  return <OfferFor subject={subject} isOwner={owned || owner} sendsOnEthereum={sendsOnEthereum && !isPolygon(subject.target.chainId)} onClose={onClose} />;
}

/** The catalogue's item an offer is for, as the offer dialog reads it. */
export function useOfferItem(contractAddress: string, itemId: string, enabled = true) {
  return useQuery({
    queryKey: ["catalog-item", contractAddress, itemId],
    queryFn: async () => (await shopClient().catalog.items<{ data?: CreditCatalogItem[] }>({ contractAddress, itemId, first: 1 })).data?.[0] ?? null,
    enabled,
  });
}

function ItemOffer({ contractAddress, itemId, onClose }: { contractAddress: string; itemId: string; onClose: () => void }) {
  const query = useOfferItem(contractAddress, itemId);
  if (query.isPending) return <Reading onClose={onClose} />;
  // As for a token: only a read with no answer yet is a failure to show.
  if (query.isError && !query.data) return <Unavailable message={<LoadFailure error={query.error} what="This item's details" onRetry={() => void query.refetch()} />} onClose={onClose} />;
  const item = query.data;
  // A bid names the collection and item it is for, and is signed (by an in-app signer, without a prompt): only on an
  // item the catalogue knows, never on whatever contract a link names.
  if (!item || !sameAddress(item.contractAddress, contractAddress) || item.itemId !== itemId)
    return (
      <Unavailable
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
    category: item.category,
    creator: item.creator || null,
    price: itemPrice(item),
    href: shopPath("itemDetail", { contractAddress, itemId }),
  };
  return <OfferFor subject={subject} isOwner={false} onClose={onClose} />;
}

export function OfferEntry({ contractAddress, on, owned = false, creator = null, sendsOnEthereum = false, onClose }: OfferEntryProps) {
  const access = useMarketplaceAccess("mana", { sendsOnEthereum });
  const refused = access === "off";
  // Offers that stop being open to this account close the dialog for good: it doesn't come back with them.
  useEffect(() => {
    if (refused) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a change of access closes it, not a new onClose.
  }, [refused]);
  if (refused) return null;
  // Not known yet, as while the wallet changes account: no form, so nothing under way goes on, and it opens again after.
  if (access === "pending") return <Reading onClose={onClose} />;
  return "tokenId" in on ? (
    <TokenOffer contractAddress={contractAddress} tokenId={on.tokenId} owned={owned} creator={creator} sendsOnEthereum={sendsOnEthereum} onClose={onClose} />
  ) : (
    <ItemOffer contractAddress={contractAddress} itemId={on.itemId} onClose={onClose} />
  );
}
