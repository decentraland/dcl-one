// What accepting an offer says before it and does after it, whoever sends it: a browser wallet (AcceptOfferDialog) or an
// email account on Ethereum (AcceptEthereumOffer).
import { cardRarity, ShopCollectionBadge, ShopContractLink } from "@dcl/one-ui";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

import { explorerAddressUrl } from "@shop/checkout/chain/explorer";
import { MANA_BALANCE_QUERY_KEY } from "@shop/credits/mana-balance-query";
import type { Bid } from "@shop/market/lib/api";
import type { ManaWei } from "@shop/model/money";
import { SHOP_BASE } from "@shop/route-aliases";
import { useSellerListings } from "../../seller/components/ActiveListings";
import { patchManageCaches } from "../../seller/lib/manage-cache";
import { liveTradeId } from "../lib/dead-listings";
import { isBidExpired } from "../purchase/bids";
import { liveOrders } from "../purchase/ownListing";
import { ManaAmount, manaNetworkOf } from "./kit";
import type { TokenRecord } from "./TokenAction";
import { AddressLines, DialogHint, NewTabLink, SummaryRows, tokenName } from "./tokenDialog";

/**
 * An email account's own listing of the token, which accepting the offer doesn't remove: said whenever there is one, or it
 * can't be told that there is none.
 */
function OwnListingNotice({ token }: { token: TokenRecord }) {
  const qc = useQueryClient();
  const listings = useSellerListings(token);
  // One this page saw cancelled is down, whatever the index still says of it; one past its date sells nothing.
  const live = liveOrders(listings.data ?? [], (tradeId) => !liveTradeId(qc, tradeId)).filter((order) => order.expiresAt === null || !isBidExpired({ expiresAt: order.expiresAt }));
  if (listings.isSuccess && live.length === 0) return null;
  return (
    <DialogHint testId="shop-accept-listed">
      {listings.isSuccess
        ? "This item is also for sale. Accepting the offer doesn't remove that listing: if you get this item back before it expires, it can be bought at that price."
        : "If this item is also for sale, accepting the offer doesn't remove that listing."}
    </DialogHint>
  );
}

type Props = { token: TokenRecord; bid: Bid; price: ManaWei; collectionName: string | null; contract: { name: string; address: string } | null; /** An email account accepts it. */ managed: boolean };

/** The offer, a row each, and what a sale takes along with it. */
export function OfferReview({ token, bid, price, collectionName, contract, managed }: Props) {
  return (
    <>
      <SummaryRows
        testId="shop-accept-summary"
        rows={[
          { label: "You send", value: tokenName(token) },
          { label: "Offer amount", value: <ManaAmount wei={price} network={manaNetworkOf(bid.chainId)} />, testId: "shop-accept-price" },
          // Anyone can pick a name, so who gets the token is also said by their whole address, which no name can change.
          { label: "To", value: <AddressLines address={bid.bidder} testId="shop-accept-bidder" /> },
          // The collection the token is from, apart from the contract that takes it: two collections can share a name.
          {
            label: "Collection",
            value: <ShopCollectionBadge linkComponent={NewTabLink} href={`${SHOP_BASE}/collection/${bid.contractAddress}`} name={collectionName ?? bid.contractAddress} image={token.image || null} rarity={cardRarity(token.rarity)} />,
            testId: "shop-accept-collection",
            centered: true,
          },
          ...(contract ? [{ label: "Marketplace", value: <ShopContractLink name={contract.name} href={explorerAddressUrl(bid.chainId, contract.address)} />, testId: "shop-accept-contract" }] : []),
        ]}
      />
      <DialogHint>Fees and royalties, if any, are taken from the offer amount before it reaches your {managed ? "account" : "wallet"}.</DialogHint>
      {managed ? <OwnListingNotice token={token} /> : null}
      {token.isOnSale && !managed ? <DialogHint>Your open listing for this item stops working once it is sold.</DialogHint> : null}
      {token.openRentalId ? <DialogHint>This LAND has an open rental listing, and accepting ends it.</DialogHint> : null}
    </>
  );
}

/** What the page knew of a token that `address` sold to an offer: gone from its lists at once, and read again. */
export function forgetSold(qc: QueryClient, address: string, token: { contractAddress: string; tokenId: string }): void {
  try {
    patchManageCaches(qc, { address, contractAddress: token.contractAddress, tokenId: token.tokenId }, { kind: "gone" });
  } catch {
    // The sale is confirmed: a list of this page that can't be updated says nothing about it, and the reads below still go.
  }
  void qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
  void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
  // The offer's MANA reaches the seller's wallet: the header's balances read it again.
  void qc.invalidateQueries({ queryKey: [MANA_BALANCE_QUERY_KEY] });
}
