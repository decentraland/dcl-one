// What accepting an offer says before it and does after it, whoever sends it: a browser wallet (AcceptOfferDialog) or an
// email account on Ethereum (AcceptEthereumOffer).
import { cardRarity, ShopCollectionBadge, ShopContractLink } from "@dcl/one-ui";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { explorerAddressUrl } from "@shop/checkout/chain/explorer";
import { MANA_BALANCE_QUERY_KEY } from "@shop/credits/mana-balance-query";
import type { Bid } from "@shop/market/lib/api";
import type { ManaWei } from "@shop/model/money";
import { SHOP_BASE } from "@shop/route-aliases";
import { shopPath } from "@shop/route-pages";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { DialogButton } from "../../checkout/components/CheckoutDialog";
import { sawRemoved } from "../../seller/components/listingCancellation";
import { patchManageCaches } from "../../seller/lib/manage-cache";
import { liveTradeId } from "../lib/dead-listings";
import { bounded, READ_TIMEOUT_MS } from "../lib/tx";
import { TokenListedError } from "../purchase/bids";
import { hasListing, showsOnSale } from "../purchase/ownListing";
import { ManaAmount, manaNetworkOf } from "./kit";
import type { TokenRecord } from "./TokenAction";
import { AddressLines, DialogHint, NewTabLink, SummaryRows, tokenName, TokenNameText, type Block } from "./tokenDialog";

/** How long the token is read again for before its removal is offered: past it, the page reads it on its own. */
const REFRESH_MS = 4_000;
/** How often the listings are read again while an offer waits for one to come down. */
const LOOK_MS = 15_000;

/**
 * `seller`'s own listing of `token`, removed before an offer for it is accepted. `block` says so and opens the removal, from
 * the token as the page has it or once `refuseListed` found a listing. `refuseListed` reads the listings again as an offer is
 * accepted: it throws `TokenListedError` when there is one, or the read's own error when that can't be told. While `block` is
 * up they are read again now and then, and as the window is looked at again: once there is none it goes away, and the owner
 * accepts the offer anew. A read that fails keeps it.
 */
export function useOwnListing(token: TokenRecord, seller: string | null): { block: Block | null; refuseListed(): Promise<void> } {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [found, setFound] = useState(false);
  // One with no id was never seen cancelled.
  const dead = (id: string) => !!id && (!liveTradeId(qc, id) || sawRemoved(token, id));
  const at = { contractAddress: token.contractAddress, tokenId: token.tokenId };
  const readToken = () => qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
  const shown = showsOnSale(token, dead);
  // From when the page has it on sale, the page says when it no longer is.
  const [before, setBefore] = useState(shown);
  if (shown !== before) {
    setBefore(shown);
    setFound(false);
  }
  // Read again as the offer opens: a listing removed elsewhere, or that the index still had, doesn't hold it back for good.
  useEffect(() => {
    if (shown) void readToken();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const waits = found || shown;
  const now = useRef({ look: async () => {} });
  now.current.look = async () => {
    // A read that never ends would hold back every later one. Ended here, its late answer changes nothing.
    if (!seller || (await bounded(hasListing(shopClient(), seller, token, dead), READ_TIMEOUT_MS))) return;
    setFound(false);
    if (shown) await bounded(readToken(), REFRESH_MS);
  };
  useEffect(() => {
    if (!waits) return;
    let reading = false;
    const look = async () => {
      // Nobody sees the screen: nothing is read.
      if (reading || document.hidden) return;
      reading = true;
      await now.current.look().catch(() => undefined);
      reading = false;
    };
    const timer = setInterval(look, LOOK_MS);
    window.addEventListener("focus", look);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", look);
    };
  }, [waits]);
  return {
    block:
      waits
        ? {
            text: (
              <>
                <TokenNameText token={token} /> is on sale. Remove the listing to accept this offer.
              </>
            ),
            action: (
              <DialogButton variant="primary" onClick={() => navigate(shopPath("tokenCancel", at))}>
                Remove listing
              </DialogButton>
            ),
          }
        : null,
    async refuseListed() {
      if (!seller || !(await hasListing(shopClient(), seller, token, dead))) return;
      // The removal opens on the token as the page has it: it is read again first, so it has this listing.
      await bounded(readToken(), REFRESH_MS).catch(() => undefined);
      setFound(true);
      throw new TokenListedError();
    },
  };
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
