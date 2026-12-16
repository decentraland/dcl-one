// from: marketplace@3bf3662f:webapp/src/components/AssetPage/BidsTable (BidsTable.tsx, BidsTable.module.css, utils.tsx,
//       BidsTableContent/BidsTableContent.{tsx,module.css}), webapp/src/components/Table/TableContainer/TableContainer.{tsx,css},
//       webapp/src/components/Table/TableContent/TableContent.css, 
//       webapp/src/images/empty-bids.png, webapp/src/components/ConfirmInputValueModal,
//       webapp/src/modules/bid/sagas.ts (ACCEPT_BID, CANCEL_BID); catalyrst-v2 ui3/src/marketplace/workflows/MkAcceptBidWizardView.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { Button, Dropdown, EmptyState, GeneralLeftArrow, Table, useMediaQuery, type TableColumn } from "@dcl/one-ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { formatEther } from "viem";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useHref, useLinkClickHandler, useNavigate, useSearchParams } from "react-router";

import { sameAddress } from "@shop/model/address";
import { MANA_BALANCE_QUERY_KEY } from "@shop/credits/mana-balance-query";
import { isPolygon } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";
import { patchManageCaches } from "../../seller/lib/manage-cache";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { fetchBidsByAsset, type Bid } from "@shop/market/lib/api";
import { acceptBid, bidPrice, cancelBid, isBidExpired } from "../purchase/bids";
import { EnsureQueryClient, LoadFailure, Loading, ManaAmount, manaNetworkOf, NetworkNotice, shortAddr, useShopProvider, useWrite, WalletGate, WriteStatus } from "../components/kit";
import { useIsOwner, WithRouteToken, type TokenRecord } from "../components/TokenAction";
import { ConfirmValueModal, distanceToNow, TokenActionRoot } from "../pages/tokenActionUi";
import emptyBids from "./empty-bids.png";
import "./acceptbid.css";

function AcceptConfirm({ token, bid, onDone, onBack }: { token: TokenRecord; bid: Bid; onDone: () => void; onBack: () => void }) {
  const qc = useQueryClient();
  const { account } = useShopWallet();
  const provider = useShopProvider();
  const write = useWrite();
  const price = bidPrice(bid);
  const network = manaNetworkOf(bid.chainId);
  return (
    <WalletGate what="Accepting a bid">
      <ConfirmValueModal
        testId="shop-accept-confirm"
        value={price !== null ? formatEther(price) : null}
        mana={network}
        busy={write.busy}
        content={
          <>
            <p>
              You are about to accept a bid on <b>{token.name}</b> for {price !== null ? <ManaAmount wei={price} network={network} /> : "the bid's MANA"}.
            </p>
            <p className="shop-ta-confirm__hint">
              {token.name} goes to {shortAddr(bid.bidder)} and you receive the MANA. This cannot be undone.
            </p>
            {token.isOnSale ? <p className="shop-ta-confirm__hint">Your open listing for this item stops working once it is sold.</p> : null}
            {token.openRentalId ? <p className="shop-ta-confirm__hint">This LAND has an open rental listing; accepting ends it.</p> : null}
            {price !== null ? <p>Please re-enter the price to confirm:</p> : null}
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
            const hash = await acceptBid({ provider: provider!, review, bid, onSubmitted: () => progress("Waiting for the network to confirm…") });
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
  return (
    <>
      <div className="shop-bids__offer">
        {price === null ? "—" : <ManaAmount wei={price} network={manaNetworkOf(bid.chainId)} />}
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
        {canAccept && !isBidExpired(bid) ? (
          <Button size="sm" onClick={onAccept}>
            Accept
          </Button>
        ) : null}
      </div>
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
  const bids = useQuery({
    queryKey: ["bids-by-asset", token.contractAddress, token.tokenId, sortBy],
    queryFn: () => fetchBidsByAsset(shopClient(), { contractAddress: token.contractAddress, tokenId: token.tokenId }, { sortBy }),
  });
  const [params] = useSearchParams();
  const linkedId = params.get("bid");
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || !owner || !linkedId || !bids.data) return;
    opened.current = true;
    const bid = bids.data.results.find((b) => b.id === linkedId);
    if (bid && !isBidExpired(bid)) setReviewing(bid);
  }, [owner, linkedId, bids.data]);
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
          {isMine(bid) ? "You" : shortAddr(bid.bidder)}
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
    { id: "offer", header: "Offer", cell: (bid) => <BidOffer bid={bid} canAccept={owner} isMine={isMine(bid)} onAccept={() => setReviewing(bid)} /> },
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
          ) : bids.isError ? (
            <div className="shop-bids__status">
              <LoadFailure error={bids.error} what="The bids on this item" onRetry={() => void bids.refetch()} />
            </div>
          ) : bids.data.results.length === 0 ? (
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
            <Table labelledBy={`${sortId}-title`} columns={columns} rows={bids.data.results} rowKey={(bid) => bid.id} empty={null} />
          )}
        </section>
        {reviewing && !accepted ? <AcceptConfirm token={token} bid={reviewing} onBack={() => setReviewing(null)} onDone={() => setAccepted(true)} /> : null}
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
