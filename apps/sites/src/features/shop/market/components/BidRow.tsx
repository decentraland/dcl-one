// from: marketplace@f3956826:webapp/src/components/Bid (the bid row of the account's bids);
//       catalyrst-v2 ui3/src/marketplace/pages/MkMyBids.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// One bid: the item it is on, who made it, the MANA offered and how long it has left. The owner reviews it on the token's bids page (where it
// can be accepted) or archives it locally; the bidder cancels it. Bids are MANA only; a stored one in dollars shows to its bidder alone.

import { useState } from "react";
import { useHref, useLinkClickHandler } from "react-router";

import { Button, ShopBidItem, ShopCategoryNamesIcon } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { marketplaceSession, relayedBid } from "@shop/market/access-rule";
import { sameAddress } from "@shop/model/address";
import { shopPath } from "@shop/route-pages";
import type { Bid, BidAsset } from "@shop/market/lib/api";
import { landChainId } from "@/data/lib/shop/land-chain";
import { AccountCell } from "../../components/AccountName";
import { ActivityLink } from "../../detail/components/ItemActivity";
import { useEthereumByEmail } from "../ethereum/capability";
import { useEmailTrading, useTradesAfterSignIn, useTradesOnEthereum } from "../emailTrading";
import { useSignerAway } from "../signerAway";
import { bidPrice, bidUsd, isBidExpired, isBidTrade, relayedAccept } from "../purchase/bids";
import { archiveBid, unarchiveBid } from "../store/archivedBids";
import { offerKey, useCancelledOffers, useCancelLockedOffers } from "../store/cancelledOffers";
import { UsdOfferPrice } from "./AssetTile";
import { CancelEthereumOffer } from "./CancelEthereumOffer";
import { CancelOfferDialog } from "./CancelOfferDialog";
import { distanceToNow } from "../pages/tokenActionUi";
import { ManaAmount, manaNetworkOf, useShopProvider } from "./kit";
import { reportBidArchived } from "../lib/funnelEvents";

function ReviewButton({ to }: { to: string }) {
  const href = useHref(to);
  const open = useLinkClickHandler<HTMLAnchorElement>(to);
  return (
    <Button size="sm" href={href} onClick={open}>
      Review
    </Button>
  );
}

/** `asset`: what the bid is on; undefined while it is read, null when the server doesn't know it. */
export default function BidRow({ bid, asset, viewer, archived = false }: { bid: Bid; asset: BidAsset | null | undefined; viewer: string; archived?: boolean }) {
  const wallet = useShopWallet();
  // The session itself (marketplaceSession), not the rollout's answer: a web3 bidder still resolving keeps its wallet.
  const web3 = marketplaceSession(wallet.session, wallet.host?.web3Usable !== false).kind === "web3";
  // A web2 bidder placed an off-chain Polygon bid with the in-app signer, and cancels it with it, through the relay only.
  const relayed = !web3 && relayedBid(bid) && isBidTrade(bid);
  const provider = useShopProvider({ managed: relayed });
  // An email account accepts an offer on its Polygon wearable or emote while the web Shop lets it (`useEmailTrading`).
  const trades = useEmailTrading(asset ? { chainId: bid.chainId, category: asset.category } : null) === "on" && !!asset && relayedAccept(bid);
  // On Ethereum a cancel is a transaction: an email account pays it from its own address, in a dialog that says its fee.
  const pays = useEthereumByEmail() && !web3 && isBidTrade(bid) && !!bid.tokenId && bid.chainId === landChainId();
  // And it accepts a signed one on its token there, once it may sell. One whose signer is gone reviews it too, and so does an
  // account whose wallet isn't here: the review says what to do first (`signerAway.ts`).
  const tradesNow = useTradesOnEthereum(bid);
  const tradesLater = useTradesAfterSignIn(bid);
  const walletAway = useSignerAway() === "web3";
  const reviews = walletAway || ((tradesNow || tradesLater) && !web3 && isBidTrade(bid));
  // The bid its cancellation opened with: a refresh may put another bid in this row (the same row id, another bid on the
  // chain), which the open dialog never takes up.
  const [cancelling, setCancelling] = useState<Bid | null>(null);
  const gone = useCancelledOffers().has(offerKey(bid));
  // A cancellation on its way, or that went out or may have, isn't offered again.
  const cancelSent = useCancelLockedOffers().has(offerKey(bid));
  const mine = sameAddress(bid.bidder, viewer);
  const price = bidPrice(bid);
  const usd = bidUsd(bid);
  const target = bid.tokenId
    ? shopPath("tokenDetail", { contractAddress: bid.contractAddress, tokenId: bid.tokenId })
    : shopPath("itemDetail", { contractAddress: bid.contractAddress, itemId: bid.itemId ?? "0" });
  const expired = isBidExpired(bid);
  const id = bid.tokenId ? `Token #${bid.tokenId}` : `Item ${bid.itemId}`;
  const name = asset ? (asset.category === "ens" ? `${asset.name}.dcl.eth` : asset.name) || id : id;

  return (
    <>
      <ShopBidItem
        testId="shop-bid-row"
        name={asset === undefined ? null : name}
        detail={asset?.issuedId ? `#${asset.issuedId}` : null}
        image={asset?.image}
        rarity={asset?.rarity}
        glyph={asset?.category === "ens" ? <ShopCategoryNamesIcon /> : name.slice(0, 1)}
        href={target}
        Link={ActivityLink}
        account={<AccountCell address={mine ? bid.seller : bid.bidder} />}
        accountLabel={mine ? "To" : "From"}
        price={usd !== null ? <UsdOfferPrice usdWei={usd} /> : price === null ? "—" : <ManaAmount wei={price} network={manaNetworkOf(bid.chainId)} />}
        expires={expired ? null : distanceToNow(bid.expiresAt, { addSuffix: true })}
        actions={
          mine && gone ? (
            <span>Cancelled</span>
          ) : mine && cancelSent ? (
            <span>Cancel pending</span>
          ) : mine ? (
            <Button size="sm" variant="secondary" disabled={!pays && !provider} onClick={() => setCancelling(bid)}>
              Cancel bid
            </Button>
          ) : (
            <>
              {/* Reviewing (and accepting) a bid received is the owner's: a web3 wallet's, or an email account's where it may trade. */}
              {bid.tokenId && !expired && (web3 || trades || reviews) ? <ReviewButton to={shopPath("tokenBids", { contractAddress: bid.contractAddress, tokenId: bid.tokenId })} /> : null}
              <Button size="sm" variant="secondary" onClick={() => {
                if (archived) return unarchiveBid(viewer, bid.id);
                archiveBid(viewer, bid.id);
                void reportBidArchived(bid);
              }}>
                {archived ? "Unarchive" : "Archive"}
              </Button>
            </>
          )
        }
      />
      {cancelling && pays ? <CancelEthereumOffer bid={cancelling} item={{ name, kind: "Offer" }} onClose={() => setCancelling(null)} /> : null}
      {cancelling && !pays ? (
        <CancelOfferDialog bid={cancelling} asset={asset?.name ? asset : { category: "", name: id, image: "", rarity: null, issuedId: null }} managed={relayed} onClose={() => setCancelling(null)} />
      ) : null}
    </>
  );
}
