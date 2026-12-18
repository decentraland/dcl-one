// from: marketplace@f3956826:webapp/src/components/Bid (the bid row of the account's bids);
//       catalyrst-v2 ui3/src/marketplace/pages/MkMyBids.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// One bid: the item it is on, who made it, the MANA offered and how long it has left. The owner reviews it on the token's bids page (where it
// can be accepted) or archives it locally; the bidder cancels it. Bids are MANA only.

import { useQueryClient } from "@tanstack/react-query";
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
import { bidPrice, cancelBid, isBidExpired, isBidTrade } from "../purchase/bids";
import { archiveBid, unarchiveBid } from "../store/archivedBids";
import { useCancelledOffers } from "../store/cancelledOffers";
import { CancelEthereumOffer } from "./CancelEthereumOffer";
import { distanceToNow } from "../pages/tokenActionUi";
import { ManaAmount, manaNetworkOf, useShopProvider, useWrite, WriteStatus } from "./kit";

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
  const qc = useQueryClient();
  const wallet = useShopWallet();
  // The session itself (marketplaceSession), not the rollout's answer: a web3 bidder still resolving keeps its wallet.
  const web3 = marketplaceSession(wallet.session, wallet.host?.web3Usable !== false).kind === "web3";
  // A web2 bidder placed an off-chain Polygon bid with the in-app signer, and cancels it with it, through the relay only.
  const relayed = !web3 && relayedBid(bid) && isBidTrade(bid);
  const provider = useShopProvider({ managed: relayed });
  const write = useWrite();
  // On Ethereum a cancel is a transaction: an email account pays it from its own address, in a dialog that says its fee.
  const pays = useEthereumByEmail() && !web3 && isBidTrade(bid) && !!bid.tokenId && bid.chainId === landChainId();
  const [cancelling, setCancelling] = useState(false);
  const gone = useCancelledOffers().has(bid.tradeId ?? "");
  const mine = sameAddress(bid.bidder, viewer);
  const price = bidPrice(bid);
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
        price={price === null ? "—" : <ManaAmount wei={price} network={manaNetworkOf(bid.chainId)} />}
        expires={expired ? null : distanceToNow(bid.expiresAt, { addSuffix: true })}
        actions={
          mine && gone ? (
            <span>Cancelled</span>
          ) : mine ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={pays ? false : !provider || write.busy || write.state.kind === "done"}
              onClick={() =>
                pays ? setCancelling(true) : void write.run("Cancelling your bid…", "Bid cancelled.", async (_progress, review) => {
                  const hash = await cancelBid({ provider: provider!, review, bid, mode: relayed ? "gasless-only" : undefined });
                  await qc.invalidateQueries({ queryKey: ["bids-by-address"] });
                  return hash;
                })
              }
            >
              Cancel bid
            </Button>
          ) : (
            <>
              {/* Reviewing (and accepting) a bid received is the owner's, a web3 wallet's, until selling opens to web2. */}
              {bid.tokenId && !expired && web3 ? <ReviewButton to={shopPath("tokenBids", { contractAddress: bid.contractAddress, tokenId: bid.tokenId })} /> : null}
              <Button size="sm" variant="secondary" onClick={() => (archived ? unarchiveBid(viewer, bid.id) : archiveBid(viewer, bid.id))}>
                {archived ? "Unarchive" : "Archive"}
              </Button>
            </>
          )
        }
        status={write.state.kind === "idle" ? null : <WriteStatus state={write.state} />}
      />
      {cancelling ? <CancelEthereumOffer bid={bid} item={{ name, kind: "Offer" }} onClose={() => setCancelling(false)} /> : null}
    </>
  );
}
