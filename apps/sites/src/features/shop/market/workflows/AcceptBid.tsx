// from: marketplace@3bf3662f:webapp/src/components/AssetPage/BidsTable (BidsTable.tsx, BidsTable.module.css, utils.tsx,
//       BidsTableContent/BidsTableContent.{tsx,module.css}), webapp/src/components/Table/TableContainer/TableContainer.{tsx,css},
//       webapp/src/components/Table/TableContent/TableContent.css,
//       webapp/src/images/empty-bids.png, webapp/src/components/ConfirmInputValueModal,
//       webapp/src/modules/bid/sagas.ts (ACCEPT_BID, CANCEL_BID); catalyrst-v2 ui3/src/marketplace/workflows/MkAcceptBidWizardView.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { Alert, Button, Dropdown, EmptyState, GeneralLeftArrow, ShopLoadMore, Table, useMediaQuery, type TableColumn } from "@dcl/one-ui";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useHref, useLinkClickHandler, useNavigate, useSearchParams } from "react-router";

import { relayedBid } from "@shop/market/access-rule";
import { sameAddress } from "@shop/model/address";
import { shopPath } from "@shop/route-pages";
import { AccountCell } from "../../components/AccountName";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { fetchBidsByAsset, type Bid } from "@shop/market/lib/api";
import { AcceptEthereumOffer } from "../components/AcceptEthereumOffer";
import { AcceptOfferDialog } from "../components/AcceptOfferDialog";
import { CancelEthereumOffer } from "../components/CancelEthereumOffer";
import { CancelOfferDialog } from "../components/CancelOfferDialog";
import { EarlierAcceptance } from "../components/earlierAcceptance";
import { tokenKind, tokenName } from "../components/tokenDialog";
import { useAcceptingEnds } from "../components/useAcceptingEnds";
import { useSendsOnEthereum } from "../../detail/lib/useEthereumPay";
import { REPORTED_LINE, useReportedToken } from "../../detail/reportedToken";
import { useEmailTrading, useTradesAfterSignIn, useTradesOnEthereum } from "../emailTrading";
import { acceptablePrice, bidPrice, isBidExpired, isBidTrade, relayedAccept } from "../purchase/bids";
import { EnsureQueryClient, LoadFailure, Loading, ManaAmount, manaNetworkOf, useRelaysOnly, useShopProvider } from "../components/kit";
import { useIsOwner, WithRouteToken, type TokenRecord } from "../components/TokenAction";
import { distanceToNow, TokenActionRoot } from "../pages/tokenActionUi";
import { offerKey, tokenKey, useCancelledOffers, useAcceptingOffer, useCancelLockedOffers, useOfferAcceptLocked } from "../store/cancelledOffers";
import emptyBids from "./empty-bids.png";
import "./acceptbid.css";

/** The most bids the server answers at once. */
const BIDS_PAGE = 100;

type SortBy = "most_expensive" | "recently_offered" | "recently_updated";

const SORT_OPTIONS: { value: SortBy; label: string }[] = [
  { value: "most_expensive", label: "Highest" },
  { value: "recently_offered", label: "Recently offered" },
  { value: "recently_updated", label: "Recently updated" },
];

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function dateAndMonth(ms: number): string {
  const d = new Date(ms);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

/** A signed offer on Polygon, whose cancellation the relay sends. */
const cancelsByRelay = (bid: Bid) => relayedBid(bid) && isBidTrade(bid);

/**
 * A bid's MANA and what can be done with it here: its owner accepts it, its bidder cancels it. A cancellation on its way, or
 * that went out or may have, isn't offered again: the row says so until the page is reloaded or the list drops the bid.
 */
function BidOffer({ bid, canAccept, resumes, takes, isMine, pays, onAccept, onCancel }: { bid: Bid; canAccept: boolean; /** Its acceptance is on its way: the button opens it again. */ resumes: boolean; /** Whether this account can accept an offer of this kind. */ takes: boolean; isMine: boolean; /** An email account that cancels it from its own address. */ pays: boolean; onAccept: () => void; onCancel: () => void }) {
  // An email account cancels its signed offer on Polygon through the relay.
  const relaysOnly = useRelaysOnly();
  const provider = useShopProvider({ managed: relaysOnly && cancelsByRelay(bid) });
  const gone = useCancelledOffers().has(offerKey(bid));
  const cancelSent = useCancelLockedOffers().has(offerKey(bid));
  const price = bidPrice(bid);
  // An email account's own offer pays itself: its acceptance would be refused.
  const offered = canAccept && !(relaysOnly && isMine) && (resumes || !isBidExpired(bid));
  const unreadable = offered && acceptablePrice(bid) === null;
  const older = offered && !unreadable && !takes;
  const reasonId = useId();
  return (
    <>
      <div className="shop-bids__offer">
        {price === null ? "—" : <ManaAmount wei={price} network={manaNetworkOf(bid.chainId)} />}
        <span className="shop-bids__actions">
          {isMine && gone ? <span>Cancelled</span> : null}
          {isMine && !gone && cancelSent ? <span>Cancel pending</span> : null}
          {isMine && !gone && !cancelSent ? (
            <Button variant="secondary" size="sm" disabled={!pays && !provider} onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
          {offered ? (
            <Button size="sm" onClick={onAccept} aria-disabled={unreadable || older || undefined} aria-describedby={unreadable || older ? reasonId : undefined}>
              {resumes ? "View status" : "Accept"}
            </Button>
          ) : null}
        </span>
      </div>
      {unreadable ? (
        <p id={reasonId} className="shop-bids__reason">
          {price === null ? "We can't read this offer's price, so it can't be accepted." : "This offer is for 0 MANA, so it can't be accepted."}
        </p>
      ) : older ? (
        <p id={reasonId} className="shop-bids__reason">
          This offer was made with an older version of the Marketplace, so it can&apos;t be accepted from this account.
        </p>
      ) : null}
    </>
  );
}

export function AcceptBidView({ token }: { token: TokenRecord }) {
  const owner = useIsOwner(token);
  const { account } = useShopWallet();
  // An email account accepts offers only where the web Shop lets it trade this token (`useEmailTrading`).
  const relaysOnly = useRelaysOnly();
  const trades = useEmailTrading(token) === "on";
  const navigate = useNavigate();
  // An email account sells it from its own address, or will once it signs in again. Which of the two it is stays as the review
  // opened.
  const sendsNow = useTradesOnEthereum(token);
  const sendsLater = useTradesAfterSignIn(token);
  const sends = sendsNow || sendsLater;
  const [reviewing, open] = useState<{ bid: Bid; sends: boolean } | null>(null);
  const setReviewing = (bid: Bid) => open({ bid, sends });
  // A token reported as stolen isn't sold, by an offer either: its bidders still cancel theirs here.
  const reported = useReportedToken(token);
  const seller = owner && (!relaysOnly || trades || sends);
  const accepts = seller && !reported;
  // The older kind of offer is taken by another contract, from a web3 wallet only.
  const takes = (bid: Bid) => !relaysOnly || (sends ? isBidTrade(bid) : relayedAccept(bid));
  // And it cancels its own offer from there, in a dialog that says what it costs.
  const sendsHere = useSendsOnEthereum(token);
  const pays = (bid: Bid) => sendsHere && isBidTrade(bid);
  const isMine = (bid: Bid) => sameAddress(bid.bidder, account);
  const [cancelling, setCancelling] = useState<Bid | null>(null);
  /**
   * An acceptance of an offer on its token is on its way, or the token went to a bidder, or may have: the lists say so a little
   * later, and no other offer is accepted from this page meanwhile.
   */
  const accepted = useOfferAcceptLocked(tokenKey(token));
  // The one on its way opens again, to see how it ends.
  const accepting = useAcceptingOffer(tokenKey(token));
  useAcceptingEnds(token, account, accepting !== null && !reviewing);
  const [sortBy, setSortBy] = useState<SortBy>("most_expensive");
  const bids = useInfiniteQuery({
    queryKey: ["bids-by-asset", token.contractAddress, token.tokenId, sortBy],
    queryFn: ({ pageParam }) => fetchBidsByAsset(shopClient(), { contractAddress: token.contractAddress, tokenId: token.tokenId }, { sortBy, first: BIDS_PAGE, skip: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const read = pages.reduce((n, page) => n + page.results.length, 0);
      return last.results.length > 0 && read < last.total ? read : undefined;
    },
  });
  // A bid made while the pages are read moves the ones after it down, so a page can repeat one.
  const rows = useMemo(() => [...new Map((bids.data?.pages ?? []).flatMap((page) => page.results).map((bid) => [bid.id, bid])).values()], [bids.data]);
  const [params] = useSearchParams();
  const linkedId = params.get("bid");
  const opened = useRef(false);
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = bids;
  // No row opens the acceptance on its way again: its offer left the list, or the page was reloaded since.
  const followed = seller && rows.some((bid) => accepting === offerKey(bid));
  // The bid a link names can be on any page: the next ones are read until it shows, or there are no more.
  useEffect(() => {
    // One whose acceptance is on its way opens whatever stops the others: a report, or its own lock.
    if (opened.current || !linkedId || !bids.data || !(accepts || (seller && accepting !== null))) return;
    const bid = rows.find((b) => b.id === linkedId);
    if (!bid && hasNextPage) {
      if (!isFetching && !isFetchNextPageError) void fetchNextPage();
      return;
    }
    const resumes = bid !== undefined && seller && accepting === offerKey(bid);
    // While another acceptance on this token may go out, the link waits, found or not: it opens once that lock is released,
    // and never while it lasts.
    if (!resumes && (accepted || !accepts)) return;
    // A bid the list doesn't show yet may come with the read on its way.
    if (!bid && isFetching) return;
    opened.current = true;
    if (bid && (resumes || (!isBidExpired(bid) && acceptablePrice(bid) !== null && takes(bid) && !(relaysOnly && isMine(bid))))) setReviewing(bid);
  }, [accepts, seller, accepting, relaysOnly, sends, accepted, linkedId, bids.data, rows, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);
  // A bid picked by hand settles the link too: its bid, found later, never takes the place of this one or opens after it.
  const review = (bid: Bid) => {
    opened.current = true;
    setReviewing(bid);
  };
  const tokenHref = shopPath("tokenDetail", { contractAddress: token.contractAddress, tokenId: token.tokenId });
  const offerTo = shopPath("tokenBid", { contractAddress: token.contractAddress, tokenId: token.tokenId });
  const offerHref = useHref(offerTo);
  const openOffer = useLinkClickHandler<HTMLAnchorElement>(offerTo);
  const sortId = useId();
  const mobile = useMediaQuery("(max-width: 767px)");
  const columns: TableColumn<Bid>[] = [
    {
      id: "from",
      header: "From",
      cell: (bid) => (
        <span className="shop-bids__from">
          <AccountCell address={bid.bidder} you={isMine(bid)} testId="shop-token-bid" />
        </span>
      ),
      rowHeader: true,
    },
    // A phone keeps who offers and how much.
    ...(mobile
      ? []
      : [
          { id: "published", header: "Published date", cell: (bid: Bid) => dateAndMonth(bid.createdAt) },
          { id: "expires", header: "Expiration date", cell: (bid: Bid) => (isBidExpired(bid) ? "Expired" : distanceToNow(bid.expiresAt, { addSuffix: true })) },
        ]),
    { id: "offer", header: "Offer", cell: (bid) => <BidOffer bid={bid} canAccept={accepting === offerKey(bid) ? seller : accepts && !accepted} resumes={accepting === offerKey(bid)} takes={takes(bid)} isMine={isMine(bid)} pays={pays(bid)} onAccept={() => review(bid)} onCancel={() => setCancelling(bid)} /> },
  ];

  return (
    <TokenActionRoot rarity={token.rarity}>
      <div className="shop-bids">
        <Button variant="text" size="sm" leadingIcon={<GeneralLeftArrow size={16} />} onClick={() => navigate(tokenHref)}>
          Back
        </Button>
        <div className="shop-bids__media">
          {token.image ? <img src={token.image} alt={token.name} /> : <span className="shop-bids__glyph">{token.name.slice(0, 1)}</span>}
        </div>
        <h1 className="shop-bids__title">
          <Link to={tokenHref}>
            {token.name} #{token.tokenId.length > 12 ? `${token.tokenId.slice(0, 6)}…` : token.tokenId}
          </Link>
        </h1>
        {reported ? (
          <div className="shop-bids__notice" data-testid="token-reported">
            <Alert tone="warning" role="status">
              {REPORTED_LINE}
            </Alert>
          </div>
        ) : null}
        {account && !followed && !reviewing && !bids.isPending ? <EarlierAcceptance token={token} account={account} className="shop-bids__notice" /> : null}
        <section className="shop-bids__table" aria-labelledby={`${sortId}-title`}>
          <div className="shop-bids__tabs">
            <h2 id={`${sortId}-title`} className="shop-bids__tab">
              Offers
            </h2>
            <Dropdown variant="secondary" label="Sort by" options={SORT_OPTIONS} value={sortBy} onChange={setSortBy} />
          </div>
          {bids.isPending ? (
            <div className="shop-bids__status">
              <Loading label="Loading bids…" />
            </div>
          ) : bids.isError && !bids.data ? (
            <div className="shop-bids__status">
              <LoadFailure error={bids.error} what="The bids on this item" onRetry={() => void bids.refetch()} />
            </div>
          ) : rows.length === 0 ? (
            <EmptyState
              appearance="shop"
              variant="inline"
              titleAs="p"
              data-testid="shop-empty"
              icon={<img src={emptyBids} alt="" width={100} />}
              title="There are no offers yet"
              actions={
                owner || reported ? null : (
                  <Button variant="secondary" size="md" href={offerHref} onClick={openOffer}>
                    Make an offer
                  </Button>
                )
              }
            />
          ) : (
            <>
              <Table labelledBy={`${sortId}-title`} columns={columns} rows={rows} rowKey={(bid) => bid.id} empty={null} />
              <ShopLoadMore hasNextPage={hasNextPage} isFetching={bids.isFetchingNextPage} isError={isFetchNextPageError} onLoadMore={() => void fetchNextPage()} />
            </>
          )}
        </section>
        {reviewing?.sends ? <AcceptEthereumOffer key={reviewing.bid.id} token={token} bid={reviewing.bid} reported={reported} onClose={() => open(null)} /> : null}
        {reviewing && !reviewing.sends ? <AcceptOfferDialog key={reviewing.bid.id} token={token} bid={reviewing.bid} reported={reported} onClose={() => open(null)} /> : null}
        {cancelling && pays(cancelling) ? <CancelEthereumOffer key={cancelling.id} bid={cancelling} item={{ name: tokenName(token), kind: tokenKind(token) }} onClose={() => setCancelling(null)} /> : null}
        {cancelling && !pays(cancelling) ? <CancelOfferDialog key={cancelling.id} asset={token} bid={cancelling} managed={relaysOnly && cancelsByRelay(cancelling)} onClose={() => setCancelling(null)} /> : null}
      </div>
    </TokenActionRoot>
  );
}

export default function AcceptBid() {
  return (
    <EnsureQueryClient>
      <TokenActionRoot>
        <WithRouteToken title="Bids">{(token) => <AcceptBidView token={token} />}</WithRouteToken>
      </TokenActionRoot>
    </EnsureQueryClient>
  );
}
