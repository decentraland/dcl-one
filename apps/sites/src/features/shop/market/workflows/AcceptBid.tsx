// from: marketplace@3bf3662f:webapp/src/components/AssetPage/BidsTable (BidsTable.tsx, BidsTable.module.css, utils.tsx,
//       BidsTableContent/BidsTableContent.{tsx,module.css}), webapp/src/components/Table/TableContainer/TableContainer.{tsx,css},
//       webapp/src/components/Table/TableContent/TableContent.css,
//       webapp/src/images/empty-bids.png, webapp/src/components/ConfirmInputValueModal,
//       webapp/src/modules/bid/sagas.ts (ACCEPT_BID, CANCEL_BID); catalyrst-v2 ui3/src/marketplace/workflows/MkAcceptBidWizardView.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { Button, Dropdown, EmptyState, GeneralLeftArrow, ShopLoadMore, Table, useMediaQuery, type TableColumn } from "@dcl/one-ui";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { formatEther } from "viem";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useHref, useLinkClickHandler, useNavigate, useSearchParams } from "react-router";

import { sameAddress } from "@shop/model/address";
import { MANA_BALANCE_QUERY_KEY } from "@shop/credits/mana-balance-query";
import { explorerAddressUrl } from "@shop/checkout/chain/explorer";
import { marketplaceVersion } from "@shop/market/lib/contracts";
import { chainLabel, isPolygon } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";
import { AccountName } from "../../components/AccountName";
import { patchManageCaches } from "../../seller/lib/manage-cache";
import { useCreatorProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { fetchBidsByAsset, type Bid } from "@shop/market/lib/api";
import { acceptablePrice, acceptBid, bidPrice, cancelBid, isBidExpired, isBidTrade, OfferClosedError, OfferMismatchError } from "../purchase/bids";
import { EnsureQueryClient, LoadFailure, Loading, ManaAmount, manaNetworkOf, NetworkNotice, shortAddr, useShopProvider, useWrite, WalletGate, WriteStatus } from "../components/kit";
import { useIsOwner, WithRouteToken, type TokenRecord } from "../components/TokenAction";
import { ConfirmValueModal, distanceToNow, TokenActionRoot } from "../pages/tokenActionUi";
import emptyBids from "./empty-bids.png";
import "./acceptbid.css";

/**
 * What a signed offer may ask its owner first: to let the marketplace it was signed for take the token. That covers the whole
 * collection and outlives the sale, so it is said before the wallet asks. A legacy offer takes the token straight away.
 */
function ApprovalNotice({ bid }: { bid: Bid }) {
  const contract = isBidTrade(bid) ? (bid.tradeContractAddress ?? null) : null;
  const version = contract && marketplaceVersion({ contract, chainId: bid.chainId });
  if (!contract || !version) return null;
  const name = `Decentraland Marketplace ${version}`;
  const explorer = explorerAddressUrl(bid.chainId, contract);
  return (
    <p className="shop-ta-confirm__hint" data-testid="shop-accept-approval">
      This offer uses{" "}
      {explorer ? (
        <a href={explorer} target="_blank" rel="noopener noreferrer" aria-label={`${name} (opens in a new tab)`}>
          {name}
        </a>
      ) : (
        name
      )}{" "}
      on {chainLabel(bid.chainId)}. If you haven&apos;t approved it, you&apos;ll be asked to let it transfer all your tokens in this collection until you revoke that permission.
    </p>
  );
}

/** Who gets the token: the name of their profile and, as anyone can pick one, their address too. */
function Buyer({ address }: { address: string }) {
  const name = useCreatorProfile(address).profile?.name.trim();
  return (
    <span title={address}>
      {name ? `${name} (${shortAddr(address)})` : shortAddr(address)}
    </span>
  );
}

function AcceptConfirm({ token, bid, onDone, onBack }: { token: TokenRecord; bid: Bid; onDone: () => void; onBack: () => void }) {
  const qc = useQueryClient();
  const { account } = useShopWallet();
  const provider = useShopProvider();
  const write = useWrite();
  const price = acceptablePrice(bid);
  const network = manaNetworkOf(bid.chainId);
  // Its row says why. Without a price to type again there is nothing to confirm.
  if (price === null) return null;
  return (
    <WalletGate what="Accepting a bid">
      <ConfirmValueModal
        testId="shop-accept-confirm"
        value={formatEther(price)}
        mana={network}
        busy={write.busy}
        content={
          <>
            <p>
              You are about to accept a bid on <b>{token.name}</b> for <ManaAmount wei={price} network={network} />.
            </p>
            <p className="shop-ta-confirm__hint">
              {token.name} goes to <Buyer address={bid.bidder} /> and you receive the MANA. This cannot be undone.
            </p>
            {token.isOnSale ? <p className="shop-ta-confirm__hint">Your open listing for this item stops working once it is sold.</p> : null}
            {token.openRentalId ? <p className="shop-ta-confirm__hint">This LAND has an open rental listing; accepting ends it.</p> : null}
            <ApprovalNotice bid={bid} />
            <p>Please re-enter the price to confirm:</p>
          </>
        }
        footer={
          <>
            {!isPolygon(bid.chainId) ? <NetworkNotice chainId={bid.chainId} /> : null}
            <WriteStatus state={write.state} />
          </>
        }
        onCancel={onBack}
        onConfirm={() =>
          void write.run("Confirm in your wallet…", "Bid accepted. The MANA is on its way to your wallet.", async (progress, review) => {
            const hash = await acceptBid({ provider: provider!, review, bid, token, onSubmitted: () => progress("Waiting for the network to confirm…") }).catch((e: unknown) => {
              // The list is read again, so going back shows the offer as it is now.
              if (e instanceof OfferMismatchError || e instanceof OfferClosedError) void qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
              throw e;
            });
            patchManageCaches(qc, { address: account ?? undefined, contractAddress: token.contractAddress, tokenId: token.tokenId }, { kind: "gone" });
            await qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
            await qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
            // The bid's MANA reaches the seller's wallet: the header's balances read it again.
            void qc.invalidateQueries({ queryKey: [MANA_BALANCE_QUERY_KEY] });
            onDone();
            return hash;
          })
        }
      />
    </WalletGate>
  );
}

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

/** A bid's MANA and what can be done with it here: its owner accepts it, its bidder cancels it. */
function BidOffer({ bid, canAccept, isMine, onAccept }: { bid: Bid; canAccept: boolean; isMine: boolean; onAccept: () => void }) {
  const qc = useQueryClient();
  const provider = useShopProvider();
  const write = useWrite();
  const price = bidPrice(bid);
  const offered = canAccept && !isBidExpired(bid);
  const unreadable = offered && acceptablePrice(bid) === null;
  const reasonId = useId();
  return (
    <>
      <div className="shop-bids__offer">
        {price === null ? "—" : <ManaAmount wei={price} network={manaNetworkOf(bid.chainId)} />}
        <span className="shop-bids__actions">
          {isMine ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={!provider || write.busy || write.state.kind === "done"}
              onClick={() =>
                void write.run("Cancelling your bid…", "Bid cancelled.", async (_progress, review) => {
                  const hash = await cancelBid({ provider: provider!, review, bid });
                  await qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
                  return hash;
                })
              }
            >
              Cancel
            </Button>
          ) : null}
          {offered ? (
            <Button size="sm" onClick={onAccept} aria-disabled={unreadable || undefined} aria-describedby={unreadable ? reasonId : undefined}>
              Accept
            </Button>
          ) : null}
        </span>
      </div>
      {unreadable ? (
        <p id={reasonId} className="shop-bids__reason">
          {price === null ? "We can't read this offer's price, so it can't be accepted." : "This offer is for 0 MANA, so it can't be accepted."}
        </p>
      ) : null}
      <WriteStatus state={write.state} />
    </>
  );
}

export function AcceptBidView({ token }: { token: TokenRecord }) {
  const owner = useIsOwner(token);
  const { account } = useShopWallet();
  const navigate = useNavigate();
  const [reviewing, setReviewing] = useState<Bid | null>(null);
  const [accepted, setAccepted] = useState(false);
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
  // The bid a link names can be on any page: the next ones are read until it shows, or there are no more.
  useEffect(() => {
    if (opened.current || !owner || !linkedId || !bids.data) return;
    const bid = rows.find((b) => b.id === linkedId);
    if (!bid && hasNextPage) {
      if (!isFetching && !isFetchNextPageError) void fetchNextPage();
      return;
    }
    opened.current = true;
    if (bid && !isBidExpired(bid) && acceptablePrice(bid) !== null) setReviewing(bid);
  }, [owner, linkedId, bids.data, rows, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);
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
  const isMine = (bid: Bid) => sameAddress(bid.bidder, account);
  const columns: TableColumn<Bid>[] = [
    {
      id: "from",
      header: "From",
      cell: (bid) => (
        <Link className="shop-bids__from" to={shopPath("account", { address: bid.bidder })} title={bid.bidder} data-testid="shop-token-bid">
          {isMine(bid) ? "You" : <AccountName address={bid.bidder} />}
        </Link>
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
    { id: "offer", header: "Offer", cell: (bid) => <BidOffer bid={bid} canAccept={owner} isMine={isMine(bid)} onAccept={() => review(bid)} /> },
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
        <section className="shop-bids__table" aria-labelledby={`${sortId}-title`}>
          <div className="shop-bids__tabs">
            <h2 id={`${sortId}-title`} className="shop-bids__tab">
              Offers
            </h2>
            <Dropdown variant="secondary" label="Sort by" options={SORT_OPTIONS} value={sortBy} onChange={setSortBy} />
          </div>
          {accepted ? (
            <div className="shop-ta-done shop-bids__done" data-testid="shop-accept-done">
              <p role="status">
                Bid accepted. <b>{token.name}</b> is going to its new owner.
              </p>
              <Link to={shopPath("myItems")}>Back to My items</Link>
            </div>
          ) : bids.isPending ? (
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
                owner ? null : (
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
        {reviewing && !accepted ? <AcceptConfirm key={reviewing.id} token={token} bid={reviewing} onBack={() => setReviewing(null)} onDone={() => setAccepted(true)} /> : null}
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
