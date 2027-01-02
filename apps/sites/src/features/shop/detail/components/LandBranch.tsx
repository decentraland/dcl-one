// from: marketplace@3bf3662f:webapp/src/components/AssetPage/{AssetPage.tsx (renderNFTAssetPage),
// BaseDetail/BaseDetail.tsx, ParcelDetail/ParcelDetail.tsx, EstateDetail/EstateDetail.tsx,
// EstateDetail/ParcelCoordinates/ParcelCoordinates.tsx, OnBack/OnBack.tsx, Title/Title.tsx, JumpIn/JumpIn.tsx,
// Description/Description.tsx, Owner/Owner.tsx, ProximityHighlights/ProximityHighlights.tsx,
// Highlight/Highlight.tsx, SaleRentActionBox/SaleRentActionBox.tsx}, webapp/src/components/Coordinate/Coordinate.tsx,
// webapp/src/components/DetailsBox/{DetailsBox.tsx,Info/Info.tsx,DetailsRow/{Type,Expiration}/*.tsx},
// webapp/src/components/BidButton/BidButton.tsx, AssetPage/{BidList/BidList.tsx,
// TransactionHistory/{TransactionHistory,utils}.tsx, RentalHistory/{RentalHistory,utils}.tsx,
// SaleRentActionBox/PeriodsDropdown/PeriodsDropdown.tsx}, components/Bid/Bid.tsx,
// components/Table/{TableContainer,TableContent}/*.tsx; icons vendored from webapp/src/images into landbranch-assets/.
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { Alert, Button, CopyFeedback, EmptyState, GeneralCalendar, GeneralEthereum, GeneralInfoButton, GeneralMapPin, MenusShare, ShopActivityRentals, ShopLatestSales, ShopManaMark, ShopManaText, ShopOffer, Tabs, TabsBar, Tag, useShopQuery } from "@dcl/one-ui";
import { useContext, useEffect, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { REPORTED_LINE, useReportedToken } from "../reportedToken";
import { Link, useNavigate } from "react-router";
import { QueryClientContext } from "@tanstack/react-query";

import type { NftResult } from "@catalyst-api/market/NftResult";
import { pdpText } from "@shop/detail/lib/copy";
import { landTokenId } from "@shop/land/contracts";
import { EstateUpgradeWarning } from "../../land/LandSections";
import { fetchNftResult, indexOutage, landData, landParcels, type LandNftData } from "@shop/land/api";
import { landChainId } from "@/data/lib/shop/land-chain";
import { landCategoryOf, landNetwork } from "@shop/land/contracts";
import { isEstateListingAffectedByUpgrade } from "@shop/land/estate";
import { dateText, epochMs, ManaName, manaNetwork, manaText, periodDays } from "../../land/format";
import { useLandOwner, type LandOwnerTiming } from "../../land/useLandOwner";
import { CREATOR_HUB_HREF, MANAGE_IN_CREATOR_HUB } from "../../land/links";
import { distanceText, estateProximity, parcelProximity, proximityIndex, type Proximity } from "@shop/land/proximity";
import {
  hasRentalEnded,
  isHeldByRentals,
  isOwnedBy,
  isRentalExecuted,
  isRentalOpen,
  maxPriceOfPeriods,
  rentalEndDate,
  type RentalListing,
} from "@shop/land/rentalTerms";
import { fetchRentalListings } from "@shop/land/rentalListings";
import { fetchBidsOnToken } from "@shop/market/lib/api";
import type { Bid, Sale } from "@shop/market/lib/api";
import type { ShopClient } from "@shop/api/shop";
import type { Tiles } from "@shop/land/tiles";
import { fetchTiles, type TilesResult } from "../../land/tiles";
import { sameAddress } from "@shop/model/address";
import { parseManaWei, type ManaWei } from "@shop/model/money";
import { SHOP_BASE } from "@shop/route-aliases";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { shopPath } from "@shop/route-pages";
import { useCreatorProfile, useProfiles } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { useSeo } from "../../discovery/catalogue-document";

import { useManaRate } from "../../credits/hooks";
import { manaWeiToUsdCents } from "@shop/checkout/lib/currency";
import { defaultSleep } from "@dcl/one-ui/apps/shop/checkout/chain/rpc";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { marketplaceSession } from "@shop/market/access-rule";
import LegacyOrderBuy from "./LegacyOrderBuy";
import { useReviewer } from "../lib/reviewer";
import LandAtlas from "./LandAtlas";
import LandLinkButton from "./LandLinkButton";
import LandTradeBuy from "./LandTradeBuy";
import LandNearby from "./LandNearby";
import LandPreview from "./LandPreview";
import LandTokenSkeleton from "./LandTokenSkeleton";
import LandUses from "./LandUses";
import { AccountName } from "../../components/AccountName";
import { accountHref, ActivityLink } from "./ItemActivity";
import { saleType, saleWhen } from "./TradeHistory";
import { landFootprint, nearestPlaza, nearText, roadAccessText, roadSides } from "../../land/landFacts";
import estateTagIcon from "./landbranch-assets/estate-tag.svg";
import plazaPinIcon from "./landbranch-assets/plaza-pin.svg";
import roadLanesIcon from "./landbranch-assets/road-lanes.svg";
import userIcon from "./landbranch-assets/user.svg";
import { CancelEthereumOffer } from "../../market/components/CancelEthereumOffer";
import { offerKey, tokenKey, useAcceptingOffer, useCancelledOffers } from "../../market/store/cancelledOffers";
import { EnsureQueryClient } from "../../market/components/kit";
import { useTradesAfterSignIn, useTradesOnEthereum } from "../../market/emailTrading";
import { useEthereumPay, useSendsOnEthereum } from "../lib/useEthereumPay";
import { useEthereumByEmail } from "../../market/ethereum/capability";
import { BoughtTokenNote } from "../../market/components/BoughtNotice";
import { useArrivals, useRentedHere, useSentAway } from "../../market/lib/arrivals";
import { useReadAgain, useRedraw } from "../../market/lib/readAgain";
import { boughtHere, confirmRented, usePurchases } from "../../market/lib/confirmed-sales";
import { rentMined, rentUnderWay } from "../../market/ethereum/persisted";
import { rentKey } from "../../market/ethereum/venue";
import { useEthereumAfterSignIn, useSignerAway } from "../../market/signerAway";
import { useReadOnClose } from "../lib/useReadOnClose";
import backIcon from "./landbranch-assets/onBack.png";
import pinIcon from "./landbranch-assets/pin-land.svg";
import offerIcon from "./landbranch-assets/make_offer.svg";
import plazaIcon from "./landbranch-assets/plaza.svg";
import roadIcon from "./landbranch-assets/road.svg";
import districtIcon from "./landbranch-assets/district.svg";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { invalidateShopQueries, primeShopQuery, rereadShopQueries } from "@shop/discovery/queryCache";
import { nodeMapImage } from "@web-core/thumbnail";
import "./landbranch.css";
import "./landpdp.css";

export function isLandToken(contractAddress: string | null | undefined, tokenId: string | null | undefined): boolean {
  return !!tokenId && !!contractAddress && !!landCategoryOf(contractAddress);
}

export function jumpInHref(x: number, y: number): string {
  return `/play/?position=${x},${y}`;
}

/** The most parcels the Explorer walls in (its `BOUNDS_MAX_PARCELS`), and the furthest coordinate it takes. */
const BOUNDS_MAX_PARCELS = 4096;
const BOUNDS_MAX_COORD = 32_766;
/** The longest Scene View link offered: well under what servers and CDNs take in a request line. */
const SCENE_HREF_MAX = 4000;

/**
 * A set of parcels as the Explorer's `bounds`: `;`-separated rectangles `x1,y1,x2,y2` (a lone parcel as `x,y`), each
 * row's runs merged with the same run in the rows above it, so an estate of any size that is a rectangle is one entry.
 */
export function boundsParam(parcels: readonly { x: number; y: number }[]): string {
  const rows = new Map<number, Set<number>>();
  for (const { x, y } of parcels) rows.set(y, (rows.get(y) ?? new Set()).add(x));
  type Rect = { x1: number; x2: number; y1: number; y2: number };
  const done: Rect[] = [];
  let open = new Map<string, Rect>();
  for (const y of [...rows.keys()].sort((a, b) => a - b)) {
    const xs = [...rows.get(y)!].sort((a, b) => a - b);
    const next = new Map<string, Rect>();
    for (let i = 0; i < xs.length; ) {
      let j = i;
      while (j + 1 < xs.length && xs[j + 1] === xs[j]! + 1) j++;
      const [x1, x2] = [xs[i]!, xs[j]!];
      const above = open.get(`${x1},${x2}`);
      if (above && above.y2 === y - 1) {
        above.y2 = y;
        next.set(`${x1},${x2}`, above);
        open.delete(`${x1},${x2}`);
      } else next.set(`${x1},${x2}`, { x1, x2, y1: y, y2: y });
      i = j + 1;
    }
    done.push(...open.values());
    open = next;
  }
  done.push(...open.values());
  return done.map((r) => (r.x1 === r.x2 && r.y1 === r.y2 ? `${r.x1},${r.y1}` : `${r.x1},${r.y1},${r.x2},${r.y2}`)).join(";");
}

/** The LAND's north-west parcel, the one its coordinates name: the northernmost row's westernmost parcel. */
export function northWestOf<T extends { x: number; y: number }>(parcels: readonly T[]): T | null {
  return [...parcels].sort((a, b) => b.y - a.y || a.x - b.x)[0] ?? null;
}

/**
 * The web Explorer page Scene View frames: the engine alone (`hud=0`) on the LAND's north-west parcel, the one its
 * coordinates and Jump In name, walled in to its parcels (`bounds`). Always as a guest (`guest=1`), signed in or not: the
 * visitor's own account would join the scene's rooms as them, ending a session they have open elsewhere (a second
 * connection under the same identity), and a page with no HUD has no sign-in screen to fall back on. None for a
 * LAND the Explorer would not wall in (too many parcels, or out of its range) or whose link would be too long: the
 * page then keeps its map rather than offer a view without walls.
 */
export function sceneViewHref(parcels: readonly { x: number; y: number }[]): string | null {
  const first = northWestOf(parcels);
  if (!first) return null;
  const distinct = new Set(parcels.map((p) => `${p.x},${p.y}`));
  if (distinct.size > BOUNDS_MAX_PARCELS) return null;
  if (parcels.some((p) => !Number.isInteger(p.x) || !Number.isInteger(p.y) || Math.abs(p.x) > BOUNDS_MAX_COORD || Math.abs(p.y) > BOUNDS_MAX_COORD)) return null;
  // Written as is, not through URLSearchParams: every value is digits, `-`, `,` and `;`, which a query may hold
  // unencoded, and encoding `,` and `;` (`%2C`, `%3B`) would spend about 40% of the budget on them.
  const href = `/play/?hud=0&position=${first.x},${first.y}&bounds=${boundsParam(parcels)}&guest=1`;
  return href.length > SCENE_HREF_MAX ? null : href;
}

const DESCRIPTION_MAX = 148;
const PARCELS_ONE_ROW = 11;

/**
 * Whether to offer LAND's actions. Anyone may browse a LAND; buying, renting, bidding on and managing it are Ethereum
 * transactions, a web3 wallet's, so an email account (web2) sees none of them, nor does a web3 kind the host only
 * guessed (marketplaceSession). A signed-out visitor keeps them: each starts with signing in.
 */
function useLandActions(): boolean {
  const wallet = useShopWallet();
  return marketplaceSession(wallet.session, wallet.host?.web3Usable !== false).kind !== "web2";
}

type LandBranchProps = {
  contractAddress: string;
  tokenId: string;
  viewer?: string | null;
  client?: ShopClient;
  loadTiles?: (signal: AbortSignal) => Promise<TilesResult>;
  now?: () => number;
  timing?: LandOwnerTiming;
};

export default function LandBranch({ contractAddress: rawContract, tokenId, viewer, client, loadTiles, now, timing }: LandBranchProps) {
  const contractAddress = rawContract.toLowerCase();
  const wallet = useShopWallet();
  const account = viewer === undefined ? wallet.account : viewer;
  const nftRead = { key: ["land-token", contractAddress, tokenId], fetcher: (signal: AbortSignal) => fetchNftResult(contractAddress, tokenId, { client: client ?? shopClient(), signal }) };
  const nft = useShopQuery(nftRead.key, nftRead.fetcher, { staleMs: 0 });
  const listingRead = {
    key: nft.data && !nft.data.order ? ["land-token-order", contractAddress, tokenId, nft.data.nft.owner] : null,
    fetcher: (signal: AbortSignal) =>
      (client ?? shopClient())
        .market.orders<{ data?: NftResult["order"][] }>({ contractAddress, tokenId, status: "open" }, { signal })
        .then((r) => r.data ?? []),
  };
  const listing = useShopQuery(listingRead.key, listingRead.fetcher, { staleMs: 0 });
  // Held while a purchase's dialog is open (SaleRentBox).
  const [held, setHeld] = useState(false);
  const redraw = useRedraw();
  useReadAgain(account ?? null, [nftRead, listingRead], held, redraw);
  // Whether it has no sale is known only once the listings have answered too.
  const unlisted = !!listingRead.key && !!listing.data && !listing.isFetching && !listing.error;
  const read = useMemo(() => withOpenOrder(nft.data ?? null, listing.data ?? null), [nft.data, listing.data]);
  // Read again for its owner, the page keeps what it shows until the answer, and after a failure: a dialog over it may be sending.
  const id = `${contractAddress}-${tokenId}`;
  const [kept, setKept] = useState<{ id: string; result: NftResult } | null>(null);
  const answered = !!nft.data && !listing.isLoading;
  useEffect(() => {
    if (answered) setKept(null);
  }, [answered]);
  // Everything the Shop read may be dropped to be read again (a purchase left elsewhere confirms): its owner's page stays for that too.
  const last = useRef<{ id: string; result: NftResult } | null>(null);
  const dropped = !nft.data && (nft.isLoading || !!nft.error) && last.current?.id === id ? last.current.result : null;
  const latest = (answered ? read : null) ?? (kept?.id === id ? kept.result : read) ?? dropped;
  last.current = latest && isOwnedBy(latest.nft, account, latest.rental) ? { id, result: latest } : null;
  const reload = () => {
    if (latest) setKept({ id, result: latest });
    nft.refetch();
    listing.refetch();
  };
  // Sent away here, and the reads still give it to who sent it: it names nobody, with none of its owner's actions.
  const theirs = !!latest && sameAddress(latest.nft.owner, account);
  const left = useSentAway(theirs ? (account ?? null) : null, latest?.nft ?? null, async () => {
    const moved = await fetchNftResult(contractAddress, tokenId, { client: client ?? shopClient() });
    if (moved && !sameAddress(moved.nft.owner, account)) primeShopQuery(nftRead.key, moved);
  });
  const sent = theirs && left(latest.nft);
  // A rent an email account sent from here, and left before it was told that it confirmed: its records say so, now or later.
  const chainId = latest?.nft.chainId;
  useEffect(() => {
    if (!account || chainId === undefined) return;
    const key = rentKey(chainId, contractAddress, tokenId);
    let told: number | null = null;
    /** Whether one is still on its way. */
    const look = () => {
      const mined = rentMined(account, key);
      if (mined && mined.sentAt !== told) confirmRented({ contractAddress, tokenId, chainId }, { listing: null, days: mined.days, sentAt: mined.sentAt }, account, mined.minedAt);
      told = mined?.sentAt ?? null;
      return rentUnderWay(account, key);
    };
    if (!look()) return;
    const timer = setInterval(() => {
      if (!document.hidden && !look()) clearInterval(timer);
    }, RENT_LOOK_MS);
    return () => clearInterval(timer);
  }, [account, chainId, contractAddress, tokenId]);
  const shown = useRentedHere(latest, account ?? null, async () => {
    if (await rereadShopQueries(() => new AbortController(), [nftRead, listingRead])) redraw();
  });
  const result = useMemo(() => {
    if (!shown) return null;
    if (sent) return { ...shown, nft: { ...shown.nft, owner: "" }, order: null, rental: null };
    // No sale of its owner's can go through while the Rentals contract holds it.
    return shown.order && isHeldByRentals(shown.nft) ? { ...shown, order: null } : shown;
  }, [shown, sent]);
  const tiles = useShopQuery(["atlas-tiles"], (signal) => (loadTiles ? loadTiles(signal) : fetchTiles({ signal })), { staleMs: 5 * 60_000 });
  const category = landCategoryOf(contractAddress)?.category ?? "parcel";
  useSeo({ title: result?.nft.name || (nft.isLoading ? null : category === "estate" ? "Estate" : "Parcel") });

  const backTo = `${SHOP_BASE}/lands?section=${category === "estate" ? "estates" : "parcels"}`;

  if (!result && nft.isLoading) return <LandTokenSkeleton />;
  if (!result) {
    const outage = nft.error ? indexOutage(nft.error) : null;
    return (
      <div className="shop-landtoken" data-testid="land-branch" data-state={nft.error ? "error" : "missing"}>
        <BackLink to={backTo} />
        {nft.error ? (
          <Alert tone={outage ? "warning" : "error"} role="alert" actions={<Button size="sm" variant="secondary" onClick={() => nft.refetch()}>Try again</Button>}>
            {outage ? "This LAND cannot be shown right now. This is a delay in our index." : "This LAND could not be loaded."}
          </Alert>
        ) : (
          <div className="shop-landtoken__notice" role="status">
            <p>This LAND was not found.</p>
            <Link className="shop-landtoken__link" to={backTo}>
              BROWSE LAND
            </Link>
          </div>
        )}
      </div>
    );
  }
  return (
    <LandTokenView
      key={id}
      result={result}
      unlisted={unlisted}
      outdated={!nft.data && !!nft.error}
      onReload={reload}
      client={client}
      now={now}
      timing={timing}
      tiles={tiles.data?.tiles ?? null}
      account={account ?? null}
      backTo={backTo}
      onSignIn={wallet.host?.onSignIn}
      onBuying={setHeld}
      onChanged={() => {
        nft.refetch();
        listing.refetch();
      }}
    />
  );
}

export function withOpenOrder(result: NftResult | null, orders: readonly (NftResult["order"] | null)[] | null, now: number = Date.now()): NftResult | null {
  if (!result || result.order || !orders?.length) return result;
  const open = orders.find((o) => !!o && o.status === "open" && sameAddress(o.owner, result.nft.owner) && epochMs(o.expiresAt) > now && o.tokenId === result.nft.tokenId);
  return open ? { ...result, order: open } : result;
}

export function BackLink({ to }: { to: string }) {
  return (
    <div className="shop-landtoken__top">
      <Link className="shop-landtoken__back" to={to}>
        <img src={backIcon} alt="" aria-hidden />
        Back
      </Link>
    </div>
  );
}

type ViewProps = { result: NftResult; /** The server says it has no sale. */ unlisted: boolean; tiles: Tiles | null; account: string | null; backTo: string; onSignIn?: () => void; onBuying(open: boolean): void; onChanged(): void; outdated: boolean; onReload(): void } & Pick<LandBranchProps, "client" | "now" | "timing">;

function LandTokenView({ result, unlisted, tiles, account, backTo, onSignIn, onBuying, onChanged, outdated, onReload, client, now, timing }: ViewProps) {
  const land = landData(result);
  const { nft } = result;
  const parcels = useMemo(() => landParcels(result), [result]);
  const isEstate = land.kind === "estate";
  const dissolved = land.kind === "estate" && land.size === 0;
  const description = land.kind === "parcel" || land.kind === "estate" ? land.description : null;
  // A parcel's own coordinates; an estate's north-west parcel.
  const coordinates = useMemo(() => (land.kind === "parcel" ? { x: land.x, y: land.y } : northWestOf(parcels)), [land, parcels]);
  const sceneHref = useMemo(() => (dissolved ? null : sceneViewHref(parcels)), [dissolved, parcels]);
  const ownEstateId = land.kind === "estate" ? nft.tokenId : land.kind === "parcel" ? (land.estate?.tokenId ?? null) : null;
  const estateId = isEstate ? nft.tokenId : null;
  // The estate as the map draws it, so the Near and Road access rows and the nearby cards describe what it highlights.
  const footprint = useMemo(() => landFootprint(tiles, parcels, estateId), [tiles, parcels, estateId]);
  // While the Rentals contract holds the LAND the page has no proof of whose it is, so it names nobody: the owner
  // row says where it is, and the offers' empty state invites no one.
  const { owner: holder, heldByRentals } = useLandHolder(nft, land);
  // Nor its last owner, once the account bought it here and the reads don't say so yet.
  const purchases = usePurchases();
  const bought = !!account && !sameAddress(nft.owner, account) && !!boughtHere(purchases, nft, account);
  const owner = bought ? null : holder;
  const isOwner = !!owner && !!account && sameAddress(owner, account);
  const reported = useReportedToken(nft);
  const mine = useLandOwner({ result, account, reported, outdated, reload: onReload, client, now, timing });

  return (
    <div className={`shop-landtoken shop-landpdp${isEstate ? " shop-landtoken--estate" : ""}`} data-testid="land-branch" data-kind={land.kind}>
      <nav className="shop-landpdp__crumbs" aria-label="Breadcrumb">
        <Link to={SHOP_BASE}>Shop</Link>
        <span aria-hidden="true">›</span>
        <Link to={backTo}>Land</Link>
        <span aria-hidden="true">›</span>
        <span aria-current="page">{nft.name}</span>
      </nav>
      <div className="shop-landpdp__hero">
        <LandPreview
          tiles={tiles}
          parcels={parcels}
          estateId={estateId}
          chainId={nft.chainId}
          name={nft.name}
          coordinates={dissolved ? null : coordinates}
          jumpInHref={coordinates && !dissolved ? jumpInHref(coordinates.x, coordinates.y) : null}
          sceneHref={sceneHref}
          dissolved={dissolved}
        />
        <div className="shop-landpdp__info">
          {mine.notices}
          <div className="shop-landpdp__title-row">
            <h1 className="shop-landtoken__title shop-landpdp__title">{nft.name}</h1>
            <ShareButton name={nft.name} />
          </div>
          <div className="shop-landpdp__tags">
            <Tag variant="item" icon={<img src={estateTagIcon} alt="" />} data-testid="land-kind-tag">
              {land.kind === "estate" ? `Estate · ${land.size.toLocaleString("en-US")} ${land.size === 1 ? "parcel" : "parcels"}` : "Parcel"}
            </Tag>
            <Tag variant="item" icon={<GeneralEthereum />}>
              {nft.network === "MATIC" ? "Polygon" : "Ethereum"}
            </Tag>
          </div>
          {description?.trim() ? <Description text={description} /> : null}
          <LandAttributes result={result} land={land} owner={owner} isOwner={isOwner} heldByRentals={heldByRentals} tiles={tiles} footprint={footprint} coordinates={coordinates} />
          <hr className="shop-landpdp__divider" />
          {reported ? (
            <Alert tone="warning" data-testid="token-reported">
              {REPORTED_LINE}
            </Alert>
          ) : null}
          <SaleRentBox result={result} unlisted={unlisted} land={land} reported={reported} account={account} ownerActions={mine.isOwner ? mine.actions : null} onSignIn={onSignIn} onBuying={onBuying} onChanged={onChanged} />
          {mine.dialogs}
        </div>
      </div>
      <LandNearby tiles={tiles} parcels={footprint} ownEstateId={ownEstateId} chainId={nft.chainId} />
      <LandUses />
      {land.kind === "estate" && land.size > 0 ? <ParcelCoordinates parcels={land.parcels} total={land.size} /> : null}
      <LandActivity chainId={nft.chainId} contractAddress={nft.contractAddress} tokenId={nft.tokenId} account={account} owner={isOwner ? "you" : heldByRentals || bought ? "unknown" : "someone-else"} partOfEstate={partOfEstateOf(land)} reported={reported} name={nft.name} onSignIn={onSignIn} />
      <TransactionHistory contractAddress={nft.contractAddress} tokenId={nft.tokenId} />
    </div>
  );
}

/**
 * Who holds the LAND, as the owner row names it. A parcel inside an estate is held by the Estate registry, so its
 * holder is the estate's: that NFT is read on its own, and named only once it answers and still lists the parcel
 * among its members. A registry-held parcel that names no estate, or whose estate no longer lists it, names nobody:
 * the two reads disagree, and the page has no proof of whose it is. While the Rentals contract holds the LAND, or its
 * estate, it names nobody either.
 */
function useLandHolder(nft: NftResult["nft"], land: LandNftData): { owner: string | null; heldByRentals: boolean } {
  const registry = estateContract(nft.chainId);
  const inRegistry = land.kind === "parcel" && sameAddress(nft.owner, registry);
  const estateId = inRegistry && land.kind === "parcel" && land.estate ? land.estate.tokenId : null;
  const estate = useShopQuery(estateId ? ["land-parcel-estate", registry, estateId] : null, (signal) => fetchNftResult(registry, estateId!, { client: shopClient(), signal }));
  let holder: NftResult["nft"] | null = nft;
  if (inRegistry) {
    const read = estate.data ? landData(estate.data) : null;
    const lists = land.kind === "parcel" && read?.kind === "estate" && read.parcels.some((p) => p.x === land.x && p.y === land.y);
    holder = estateId && lists ? (estate.data?.nft ?? null) : null;
  }
  if (!holder) return { owner: null, heldByRentals: false };
  const heldByRentals = isHeldByRentals(holder);
  return { owner: heldByRentals ? null : holder.owner || null, heldByRentals };
}

/** Figma land-info's share button: the system share sheet where there is one, else (or when it refuses) the link copied. */
function ShareButton({ name }: { name: string }) {
  const url = typeof window === "undefined" ? "" : window.location.href;
  const share = (copy: () => void) => {
    if (typeof navigator.share !== "function") return copy();
    // closing the sheet (AbortError) is the visitor's answer; any other refusal falls back to the copy
    navigator.share({ title: name, url }).catch((error: unknown) => {
      if ((error as { name?: string } | null)?.name !== "AbortError") copy();
    });
  };
  return (
    <CopyFeedback value={url} copiedLabel="Link copied" successAnnouncement="Link copied" errorAnnouncement="Could not copy the link">
      {(copy) => (
        <Button variant="text" iconOnly round={34} iconSize={20} aria-label={`Share ${name}`} title="Share" onClick={() => share(copy)}>
          <MenusShare aria-hidden="true" />
        </Button>
      )}
    </CopyFeedback>
  );
}

/** Figma land-attribute rows: owner, coordinates, the estate a parcel belongs to, the nearest plaza and road access. */
function LandAttributes({
  result,
  land,
  owner,
  isOwner,
  heldByRentals,
  tiles,
  footprint,
  coordinates,
}: {
  result: NftResult;
  land: LandNftData;
  owner: string | null;
  isOwner: boolean;
  heldByRentals: boolean;
  tiles: Tiles | null;
  footprint: readonly { x: number; y: number }[];
  coordinates: { x: number; y: number } | null;
}) {
  const { nft } = result;
  const plaza = useMemo(() => (tiles && footprint.length ? nearestPlaza(tiles, footprint) : null), [tiles, footprint]);
  const road = useMemo(() => (tiles && footprint.length ? roadAccessText(roadSides(tiles, footprint)) : null), [tiles, footprint]);
  return (
    <dl className="shop-landpdp__attributes" data-testid="land-attributes">
      {owner || heldByRentals ? (
        <div className="shop-landpdp__attribute">
          <dt>
            <img src={userIcon} alt="" width={16} height={16} />
            Owner
          </dt>
          <dd>
            {owner ? (
              <Link className="shop-landpdp__owner" to={`${SHOP_BASE}/accounts/${owner}`} title={owner}>
                <Avatar address={owner} size={24} />
                {isOwner ? "You" : <AccountName address={owner} />}
              </Link>
            ) : (
              "In the Rentals contract"
            )}
          </dd>
        </div>
      ) : null}
      {coordinates ? (
        <div className="shop-landpdp__attribute">
          <dt>
            <GeneralMapPin size={16} aria-hidden="true" />
            Coordinates
          </dt>
          <dd>{`${coordinates.x}, ${coordinates.y}`}</dd>
        </div>
      ) : null}
      {land.kind === "parcel" && land.estate ? (
        <div className="shop-landpdp__attribute">
          <dt>
            <img src={estateTagIcon} alt="" width={16} height={16} />
            Estate
          </dt>
          <dd>
            <Link className="shop-landpdp__link" to={`${SHOP_BASE}/token/${estateContract(nft.chainId)}/${land.estate.tokenId}`}>
              {land.estate.name || "Estate"}
            </Link>
          </dd>
        </div>
      ) : null}
      {plaza ? (
        <div className="shop-landpdp__attribute">
          <dt>
            <img src={plazaPinIcon} alt="" width={16} height={16} />
            Near
          </dt>
          <dd>{nearText(plaza)}</dd>
        </div>
      ) : null}
      {road ? (
        <div className="shop-landpdp__attribute">
          <dt>
            <img src={roadLanesIcon} alt="" width={16} height={16} />
            Road access
          </dt>
          <dd>{road}</dd>
        </div>
      ) : null}
    </dl>
  );
}

/** Figma pdp-activity on the LAND page: the open offers, and the LAND's rentals. */
function LandActivity({
  chainId,
  contractAddress,
  tokenId,
  account,
  owner,
  partOfEstate,
  reported,
  name,
  onSignIn,
}: {
  chainId: number;
  contractAddress: string;
  tokenId: string;
  account: string | null;
  /** Whose LAND it is to the visitor, as the owner row reads it: unknown while the Rentals contract holds it. */
  owner: "you" | "someone-else" | "unknown";
  partOfEstate: boolean;
  reported: boolean;
  name: string;
  onSignIn?: () => void;
}) {
  const [tab, setTab] = useState<"offers" | "rentals">("offers");
  const params = { contractAddress, tokenId };
  const actions = useLandActions();
  const offersHere = useSendsOnEthereum({ chainId, contractAddress });
  const invite = (actions || offersHere) && !partOfEstate && !reported && owner === "someone-else";
  const offersLine = reported
    ? REPORTED_LINE
    : partOfEstate
      ? "This parcel is part of an Estate and can't receive offers on its own."
      : owner === "you"
        ? "Offers made for your LAND will show here."
        : owner === "unknown"
          ? HELD_OFFERS_LINE
          : "Be the first one to make an offer for this LAND.";
  return (
    <section className="shop-landpdp__activity" aria-label="Activity" data-testid="land-activity">
      <TabsBar label="Activity" variant="compact" className="shop-landpdp__activity-tabs">
        <Tabs variant="compact" label="Offers" id="land-activity-offers" aria-controls="land-activity-panel" selected={tab === "offers"} onClick={() => setTab("offers")} />
        <Tabs variant="compact" label="Rentals" id="land-activity-rentals" aria-controls="land-activity-panel" selected={tab === "rentals"} onClick={() => setTab("rentals")} />
      </TabsBar>
      <div className="shop-landpdp__activity-panel" role="tabpanel" id="land-activity-panel" aria-labelledby={`land-activity-${tab}`}>
        {tab === "offers" ? (
          <BidList
            chainId={chainId}
            contractAddress={contractAddress}
            tokenId={tokenId}
            account={account}
            name={name}
            owned={owner === "you"}
            locked={reported || owner === "unknown" || partOfEstate}
            empty={
              <ActivityEmpty
                icon={<ShopOffer size={32} aria-hidden="true" />}
                title="There are no offers yet"
                subtitle={offersLine}
                action={
                  !invite ? null : account ? (
                    <SpaButtonLink to={shopPath("tokenBid", params)}>Make an offer</SpaButtonLink>
                  ) : (
                    <Button size="md" variant="secondary" onClick={() => onSignIn?.()}>
                      Make an offer
                    </Button>
                  )
                }
              />
            }
            failed={(retry) => <ActivityFailed what="offers" onRetry={retry} />}
          />
        ) : (
          <RentalHistory
            contractAddress={contractAddress}
            tokenId={tokenId}
            empty={<ActivityEmpty icon={<GeneralCalendar size={32} aria-hidden="true" />} title="No rentals yet" subtitle="This LAND has no public rentals on record." action={null} />}
            failed={(retry) => <ActivityFailed what="rentals" onRetry={retry} />}
          />
        )}
      </div>
    </section>
  );
}

/** An Estate with no parcels. The registry doesn't transfer one: a purchase or an offer on it can only fail. */
const hasNoLand = (land: LandNftData): boolean => land.kind === "estate" && land.size === 0;
const NO_LAND_LINE = "This Estate has no parcels, so it can't be bought or receive offers.";

/** How often an open page looks at the records of a rent on its way. They are this browser's: nothing is asked of the network. */
const RENT_LOOK_MS = 3_000;

/** Why a LAND the Rentals contract holds takes no offers, in the sale box and the activity alike. */
const HELD_OFFERS_LINE = "Offers open again once this LAND is back from its rental.";

/** A parcel inside an estate takes no offers or rentals on its own. */
function partOfEstateOf(land: LandNftData): boolean {
  return land.kind === "parcel" && !!land.estate;
}

/** A list that could not be read: said so, with another try, never shown as an empty history. */
function ActivityFailed({ what, onRetry }: { what: string; onRetry(): void }) {
  return <EmptyState appearance="shop" variant="inline" tone="error" role="alert" title={`The ${what} could not be loaded`} actions={[{ label: "Try again", onClick: onRetry, variant: "outline" }]} />;
}

/** Figma empty-state inside pdp-activity: the icon in its wash, a title, a line and an action. */
function ActivityEmpty({ icon, title, subtitle, action }: { icon: ReactNode; title: string; subtitle: string; action: ReactNode }) {
  return <EmptyState appearance="shop" variant="inline" icon={icon} iconWash title={title} subtitle={subtitle} actions={action ?? undefined} />;
}

/** The design system's button as a link, followed in the app (a modified or middle click opens it as a link does). */
function SpaButtonLink({ to, children }: { to: string; children: string }) {
  const navigate = useNavigate();
  return (
    <Button
      size="md"
      variant="secondary"
      href={to}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigate(to);
      }}
    >
      {children}
    </Button>
  );
}

function Coordinate({ x, y }: { x: number; y: number }) {
  return (
    <span className="shop-landtoken__badge">
      <img className="shop-landtoken__pin" src={pinIcon} alt="" aria-hidden />
      {`${x},${y}`}
    </span>
  );
}

function Description({ text }: { text: string | null }) {
  const [more, setMore] = useState(false);
  const long = !!text && text.length > DESCRIPTION_MAX;
  return (
    <div className="shop-landtoken__description">
      <h2 className="shop-landtoken__subheader">Description</h2>
      <div className="shop-landtoken__description-text">{text ? (long && !more ? `${text.substring(0, DESCRIPTION_MAX)}...` : text) : "No description"}</div>
      {long ? (
        <Button className="shop-landtoken__more" variant="text" size="sm" onClick={() => setMore((m) => !m)} aria-expanded={more}>
          {more ? "Read less" : "Read more"}
        </Button>
      ) : null}
    </div>
  );
}

/** The face of an account, from the same read as its name (`AccountName`). */
function Avatar({ address, size }: { address: string; size: number }) {
  const { profile } = useCreatorProfile(address);
  return profile?.picture ? (
    <img className="shop-landtoken__avatar" src={profile.picture} alt="" width={size} height={size} />
  ) : (
    <span className="shop-landtoken__avatar shop-landtoken__avatar--blank" style={{ width: size, height: size }} aria-hidden />
  );
}

const HIGHLIGHT: { kind: keyof Proximity; name: string; icon: string }[] = [
  { kind: "plaza", name: "Plaza", icon: plazaIcon },
  { kind: "road", name: "Road", icon: roadIcon },
  { kind: "district", name: "District", icon: districtIcon },
];

export function LandTokenHighlights({ result, tiles }: { result: NftResult; tiles: Tiles | null }) {
  const proximity = useMemo<Proximity | undefined>(() => {
    if (!tiles) return undefined;
    const land = landData(result);
    const index = proximityIndex(tiles);
    if (land.kind === "parcel") return parcelProximity({ x: land.x, y: land.y }, index, tiles[`${land.x},${land.y}`]);
    if (land.kind === "estate") return estateProximity(land.parcels, index);
    return undefined;
  }, [tiles, result]);
  return proximity ? <Highlights proximity={proximity} /> : null;
}

export function LandTokenDetails({ result }: { result: NftResult }) {
  return <DetailsBox result={result} land={landData(result)} rental={result.rental} order={result.order} />;
}

export function LandTokenMap({ result, tiles }: { result: NftResult; tiles: Tiles | null }) {
  const parcels = useMemo(() => landParcels(result), [result]);
  const land = landData(result);
  return (
    <div className="shop-landtoken__header">
      {tiles ? (
        <LandAtlas
          className="shop-landtoken__map"
          tiles={tiles}
          selection={parcels}
          estateId={land.kind === "estate" ? result.nft.tokenId : null}
          chainId={result.nft.chainId}
          label={`Map of ${result.nft.name}`}
        />
      ) : null}
    </div>
  );
}

function Highlights({ proximity }: { proximity: Proximity }) {
  const shown = HIGHLIGHT.filter((h) => proximity[h.kind] !== undefined);
  if (!shown.length) return null;
  return (
    <div className="shop-landtoken__highlights" data-testid="land-highlights">
      <h2 className="shop-landtoken__subheader">Highlights</h2>
      <div className="shop-landtoken__highlight-row">
        {shown.map((h) => (
          <div key={h.kind} className="shop-landtoken__highlight" data-kind={h.kind}>
            <span className="shop-landtoken__highlight-icon">
              <img src={h.icon} alt="" aria-hidden />
            </span>
            <span className="shop-landtoken__highlight-text">
              <span className="shop-landtoken__highlight-name">{h.name}</span>
              <span className="shop-landtoken__highlight-desc">{distanceText(proximity[h.kind]!)}</span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function FiatPrice({ wei }: { wei: string }) {
  return useContext(QueryClientContext) ? <FiatPriceRead wei={wei} /> : null;
}

function FiatPriceRead({ wei }: { wei: string }) {
  const rate = useManaRate();
  if (!rate.data) return null;
  let cents: number;
  try {
    cents = manaWeiToUsdCents(wei, rate.data);
  } catch {
    return null;
  }
  if (!Number.isFinite(cents)) return null;
  return (
    <span className="shop-landtoken__fiat">
      ({(cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" })})
    </span>
  );
}

type SaleRentBoxProps = { result: NftResult; unlisted: boolean; land: LandNftData; reported: boolean; account: string | null; ownerActions: ReactNode; onSignIn?: () => void; onBuying(open: boolean): void; onChanged(): void };

function SaleRentBox({ result, unlisted, land, reported, account, ownerActions, onSignIn, onBuying, onChanged }: SaleRentBoxProps) {
  const web3 = useLandActions();
  // An email account that can send on Ethereum rents it from its own address.
  const byEmail = useEthereumByEmail();
  const navigate = useNavigate();
  const { nft } = result;
  const asset = { chainId: nft.chainId, contractAddress: nft.contractAddress, tokenId: nft.tokenId, owner: nft.owner };
  // The LAND as its buy dialog shows it: its name, its map picture (from the node, as its card draws it) and whether it
  // is a parcel or an Estate.
  const landDisplay = { name: nft.name ?? "", thumbnail: nodeMapImage(nft.image), category: nft.category ?? undefined };
  // The order the buyer opened Buy on: its network, LAND, listing and price. The dialog it opened buys only that one; when
  // the page shows another (a replaced trade, a new price), the dialog is told (`changed`) and its token is revoked.
  const [buyingFor, setBuyingFor] = useState<{ key: string | null; order: NftResult["order"] } | null>(null);
  const buying = buyingFor !== null;
  useEffect(() => {
    onBuying(buying);
    return () => onBuying(false);
  }, [buying, onBuying]);
  // Bought here, and the reads don't say so yet: its last owner's sale is over. Not under the dialog that bought it, which
  // goes with the order.
  const purchases = usePurchases();
  const justBought = !buying && !!account && !sameAddress(nft.owner, account) && !!boughtHere(purchases, nft, account);
  useArrivals(buying ? null : account, nft, async () => {
    // Put in place of what the page shows, which reading it again would empty.
    const [contract, tokenId] = [nft.contractAddress.toLowerCase(), nft.tokenId];
    const read = await fetchNftResult(contract, tokenId, { client: shopClient() });
    if (!read || tokenKey(read.nft) !== tokenKey(nft) || !sameAddress(read.nft.owner, account)) return false;
    primeShopQuery(["land-token", contract, tokenId], read);
    return true;
  });
  const order = justBought ? null : result.order;
  const rental = justBought && isRentalOpen(result.rental) ? null : result.rental;
  const rentalOpen = isRentalOpen(rental);
  const isOwner = isOwnedBy(asset, account, rental);
  // Offers are locked while the Rentals contract holds the LAND (rented, or waiting to be claimed back): the activity's
  // empty state says the same.
  const noLand = hasNoLand(land);
  const offersLocked = reported || noLand || partOfEstateOf(land) || isHeldByRentals(asset);
  const lockedReason = reported ? REPORTED_LINE : noLand ? NO_LAND_LINE : partOfEstateOf(land) ? "This parcel is part of an Estate and can't receive offers on its own." : HELD_OFFERS_LINE;
  const lockedReasonId = useId();
  const isTenant = !!rental?.tenant && !!account && sameAddress(rental.tenant, account);
  const brokenListing = isEstateListingAffectedByUpgrade(land.kind === "estate" ? land.size : 0, order?.createdAt);
  const maxPrice = rental ? maxPriceOfPeriods(rental) : null;
  const [picked, setView] = useState<"sale" | "rent" | null>(null);
  // And who opened it: another sign-in never sees it (lib/reviewer.ts).
  const reviewer = useReviewer();
  const [openedBy, setOpenedBy] = useState<string | undefined>(undefined);
  // One at a time: a purchase another sign-in sent from here is followed to its end first, and Buy waits for it.
  const buyWaits = web3 && !!account && buying && openedBy !== reviewer;
  const openBuy = () => {
    if (buying) return;
    setOpenedBy(reviewer);
    setBuyingFor({ key: orderReviewKey, order });
  };
  // A sale that went out (confirmed, or still confirming) has this LAND and its order read again once its dialog
  // closes, or this box unmounts, not while it shows (refetch drops the token and would take the dialog with it).
  const { arm: readAgainOnClose, fire: readIfBought } = useReadOnClose(onChanged);
  const closeBuy = () => {
    setBuyingFor(null);
    readIfBought();
  };
  const viewsId = useId();
  const partOfEstate = partOfEstateOf(land);
  const executed = isRentalExecuted(rental);
  const endDate = executed && rental ? rentalEndDate(rental) : null;
  const ended = executed && rental ? hasRentalEnded(rental) : false;
  const params = { contractAddress: nft.contractAddress, tokenId: nft.tokenId };
  const assetType = land.kind === "estate" ? "estate" : "parcel";
  const priceWei = order ? parseManaWei(order.price) : null;
  const buyable = !!order && !!priceWei && !brokenListing && !noLand && !reported;
  const orderReviewKey = order ? [nft.chainId, nft.contractAddress.toLowerCase(), nft.tokenId, order.tradeId ?? "", order.id, order.price].join("|") : null;
  const buyChanged = buying && buyingFor.key !== orderReviewKey;
  // The dialog outlives its order: one the page no longer has is said there, and not by the dialog going away.
  const gone = buying && !order && unlisted;
  const buyingOrder = buying ? (order ?? buyingFor.order) : null;
  const buyingPrice = buyingOrder ? parseManaWei(buyingOrder.price) : null;
  // An email account buys it here too, and makes offers on it, from its own address, where it can send on Ethereum.
  const offersHere = useSendsOnEthereum(nft);
  const sendsLater = useEthereumAfterSignIn() && nft.chainId === landChainId();
  const onEthereum = useEthereumPay({
    reported,
    token: web3 ? null : { chainId: nft.chainId, contractAddress: nft.contractAddress, tokenId: nft.tokenId },
    listing:
      buyable && !web3
        ? { tradeId: order.tradeId ?? null, chainId: order.chainId, contractAddress: nft.contractAddress, tokenId: nft.tokenId, orderId: order.tradeId ? null : order.id, price: priceWei as ManaWei, quoted: priceWei as ManaWei, marketplaceAddress: order.marketplaceAddress, parcels: land.kind === "estate" ? land.parcels : undefined }
        : null,
    subject: land.kind === "estate" ? "This Estate" : "This LAND",
    item: { name: nft.name ?? "", kind: land.kind === "estate" ? "Estate" : "LAND", image: landDisplay.thumbnail },
    onRead: onChanged,
    onMyItems: () => navigate(myItemsRouteFor([nft.category ?? undefined])),
  });

  // An email account whose signer is gone would buy it here once it signs in again.
  const signsInFirst = buyable && !web3 && !onEthereum.offered && sendsLater && !!onSignIn;
  // An email account whose signer is gone would rent it from there once it signs in again. Never an Estate with no
  // parcels, which nobody can rent.
  const signsInToRent = sendsLater && !web3 && !byEmail && !reported && !partOfEstate && !noLand && !!onSignIn;

  // Sale comes first while there is something in it: an order, or a purchase this account sent and hasn't seen end. A LAND
  // only listed for rent shows the rent alone, with no tabs.
  const onSale = !!order || onEthereum.underWay;
  const tabs = rentalOpen && !!maxPrice && onSale;
  // What was picked counts while there are tabs to pick from: once only one of the two is left, that one shows.
  const view = (tabs ? picked : null) ?? (onSale || !rentalOpen ? "sale" : "rent");
  const offerButton =
    justBought ? <BoughtTokenNote /> : !web3 && !offersHere ? null : offersLocked ? (
      // A button that does nothing, so no menu or new tab reaches the bid page, yet it takes the focus and
      // its reason is read with it.
      <>
        <Button
          className="shop-landtoken__wide"
          variant="secondary"
          contentLayout="center"
          startIcon={<img src={offerIcon} alt="" width={24} height={24} />}
          aria-disabled="true"
          aria-describedby={lockedReasonId}
          data-testid="make-offer"
          title={lockedReason}
        >
          Make an offer
        </Button>
        {/* hidden: read once, as the button's description, not again in the reading order */}
        <span id={lockedReasonId} hidden>
          {lockedReason}
        </span>
      </>
    ) : !account ? (
      <Button
        className="shop-landtoken__wide"
        variant="secondary"
        contentLayout="center"
        startIcon={<img src={offerIcon} alt="" width={24} height={24} />}
        onClick={() => onSignIn?.()}
        data-testid="make-offer"
      >
        Make an offer
      </Button>
    ) : (
      <LandLinkButton to={shopPath("tokenBid", params)} testId="make-offer" variant="secondary" icon={<img src={offerIcon} alt="" width={24} height={24} />}>
        Make an offer
      </LandLinkButton>
    );

  return (
    <>
      <div className="shop-landtoken__action-box">
        <div className="shop-landtoken__sale" data-testid="land-sale-box">
          {order ? <EstateUpgradeWarning result={result} listingCreatedAt={order.createdAt} isOwnListing={isOwner} className="shop-landtoken__sale-note" /> : null}
          {ownerActions ? (
            <div className="shop-landtoken__actions">{ownerActions}</div>
          ) : (
            <>
              {tabs ? (
                <TabsBar className="shop-landtoken__views" variant="pill" label="Sale or rent">
                  <Tabs variant="pill" id={`${viewsId}-sale`} aria-controls={viewsId} label="Sale" selected={view === "sale"} onClick={() => setView("sale")} />
                  <Tabs variant="pill" id={`${viewsId}-rent`} aria-controls={viewsId} label="Rent" selected={view === "rent"} onClick={() => setView("rent")} />
                </TabsBar>
              ) : null}
              <div className="shop-landtoken__actions" {...(tabs ? { id: viewsId, role: "tabpanel", tabIndex: 0, "aria-labelledby": `${viewsId}-${view}` } : {})}>
                {view === "rent" && rentalOpen && maxPrice ? (
                  <>
                    <div className="shop-landtoken__price">
                      <div className="shop-landtoken__price-title">Rent price</div>
                      <div className="shop-landtoken__price-value" data-testid="land-rent-price">
                        <ShopManaMark size={18} network="ethereum" />
                        <span className="shop-landtoken__price-mana">{manaText(maxPrice)}</span>
                        <ManaName network="ethereum" />
                        <span className="shop-landtoken__per-day">/ day</span>
                        {rental ? <span className="shop-landtoken__rent-days">{`(${periodDays(rental.periods)})`}</span> : null}
                      </div>
                    </div>
                    <div className="shop-landtoken__sale-buttons">
                      {/* An email account that can send on Ethereum rents it from its own address, on the rent page, where the
                          period is chosen. */}
                      {(web3 || byEmail) && !reported ? (
                        <LandLinkButton
                          to={shopPath("tokenRent", params)}
                          testId="land-rent"
                          icon={<ShopManaMark size={24} network="ethereum" />}
                          unavailable={partOfEstate}
                          title={partOfEstate ? "This parcel is part of an Estate and can't be rented on its own." : undefined}
                        >
                          Rent
                        </LandLinkButton>
                      ) : signsInToRent ? (
                        <>
                          <Alert tone="warning" role="alert" data-testid="land-rent-sign-in-again">
                            {pdpText("itemDetail.signInAgain")}
                          </Alert>
                          <Button className="shop-landtoken__wide" contentLayout="center" onClick={onSignIn} data-testid="land-rent-sign-in">
                            Sign in
                          </Button>
                        </>
                      ) : null}
                      {offerButton}
                    </div>
                  </>
                ) : (
                  <>
                    {order && priceWei ? (
                      <div className="shop-landtoken__price">
                        <div className="shop-landtoken__price-title">Price</div>
                        <div className="shop-landtoken__price-value" data-testid="land-price">
                          <ShopManaMark size={18} network={order.network === "MATIC" ? "polygon" : "ethereum"} />
                          <span className="shop-landtoken__price-mana">{manaText(order.price)}</span>
                          <ManaName network={order.network === "MATIC" ? "polygon" : "ethereum"} />
                          <FiatPrice wei={order.price} />
                        </div>
                      </div>
                    ) : isTenant && endDate && !ended ? (
                      <div className="shop-landtoken__upper">
                        You are renting this {assetType} until <strong>{dateText(endDate.getTime())}</strong>.
                      </div>
                    ) : isTenant && endDate && ended ? (
                      <div className="shop-landtoken__upper">
                        The rent of this {assetType} ended on <strong>{dateText(endDate.getTime())}</strong>.
                      </div>
                    ) : justBought ? null : (
                      <div className="shop-landtoken__upper" data-testid="land-not-for-sale">
                        Currently not listed for sale
                      </div>
                    )}
                    {isTenant && !ended ? (
                      <Button className="shop-landtoken__wide shop-landtoken__builder" contentLayout="center" href={CREATOR_HUB_HREF}>
                        {MANAGE_IN_CREATOR_HUB}
                      </Button>
                    ) : null}
                    <div className="shop-landtoken__sale-buttons">
                      {signsInFirst ? (
                        <Alert tone="warning" role="alert" data-testid="land-sign-in-again">
                          {pdpText("itemDetail.signInAgain")}
                        </Alert>
                      ) : null}
                      {buyable && buyWaits ? (
                        <Alert tone="info" role="status" data-testid="land-buy-waits">
                          {pdpText("itemDetail.buyWaits")}
                        </Alert>
                      ) : null}
                      {signsInFirst ? (
                        <Button className="shop-landtoken__wide" contentLayout="center" onClick={onSignIn} data-testid="land-sign-in">
                          Sign in
                        </Button>
                      ) : null}
                      {(buyable && web3) || onEthereum.offered ? (
                        <Button
                          className="shop-landtoken__wide"
                          contentLayout="center"
                          startIcon={<ShopManaMark size={24} network="ethereum" />}
                          onClick={!web3 ? onEthereum.open : () => (account ? openBuy() : onSignIn?.())}
                          loading={buyWaits}
                          data-testid="land-buy"
                        >
                          {onEthereum.underWay ? "View purchase" : "Buy with MANA"}
                        </Button>
                      ) : null}
                      {offerButton}
                    </div>
                  </>
                )}
              </div>
            </>
          )}
          {executed && endDate && !ended && !isTenant && !isOwner ? (
            <div className="shop-landtoken__message">
              This LAND is rented until <span className="shop-landtoken__rented-until">{dateText(endDate.getTime())}</span>
            </div>
          ) : null}
          {onEthereum.dialog}
          {buyingOrder && buyingPrice && buyingOrder.tradeId ? (
            <LandTradeBuy
              name={nft.name}
              display={landDisplay}
              tradeId={buyingOrder.tradeId}
              quoted={buyingPrice as ManaWei}
              land={{ contractAddress: nft.contractAddress.toLowerCase(), tokenId: nft.tokenId }}
              parcels={land.kind === "estate" ? land.parcels : undefined}
              openedBy={openedBy}
              changed={buyChanged}
              gone={gone}
              reported={reported}
              onClose={closeBuy}
              onDone={readAgainOnClose}
              onPending={readAgainOnClose}
            />
          ) : null}
          {buyingOrder && buyingPrice && !buyingOrder.tradeId ? (
            <LegacyOrderBuy
              name={nft.name}
              display={landDisplay}
              contractAddress={nft.contractAddress}
              tokenId={nft.tokenId}
              order={{ id: buyingOrder.id, marketplaceAddress: buyingOrder.marketplaceAddress, price: buyingOrder.price, chainId: buyingOrder.chainId }}
              quoted={buyingPrice as ManaWei}
              parcels={land.kind === "estate" ? land.parcels : undefined}
              openedBy={openedBy}
              changed={buyChanged}
              gone={gone}
              reported={reported}
              onClose={closeBuy}
              onDone={readAgainOnClose}
              onPending={readAgainOnClose}
            />
          ) : null}
        </div>
      </div>
      {reported || justBought || ownerActions ? null : (
        <p className="shop-landpdp__note">
          <GeneralInfoButton size={16} aria-hidden="true" />
          {noLand ? (
            NO_LAND_LINE
          ) : view === "rent" && rentalOpen && maxPrice ? (
            <span>
              Rentals are paid in <ShopManaText network="ethereum" /> on Ethereum.
            </span>
          ) : (
            <span>
              LAND can only be purchased with <ShopManaText network="ethereum" /> on Ethereum.
            </span>
          )}
        </p>
      )}
    </>
  );
}

function Info({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="shop-landtoken__row">
      <div className="shop-landtoken__row-title">{title}</div>
      <div className="shop-landtoken__row-content">{children}</div>
    </div>
  );
}

function estateContract(chainId: number): string {
  try {
    return landNetwork(chainId).estate;
  } catch {
    return landNetwork(landChainId()).estate;
  }
}

function DetailsBox({ result, land, rental, order }: { result: NftResult; land: LandNftData; rental: RentalListing | null; order: NftResult["order"] }) {
  const { nft } = result;
  // A LAND somebody rented: when that rental ends, not when the listing it came from would have.
  const activeRental = !!rental && (rental.status === "open" || rental.status === "executed");
  const rentalEnds = !activeRental ? null : isRentalExecuted(rental) ? (rentalEndDate(rental)?.getTime() ?? null) : epochMs(rental.expiration);
  // the lessor of a rental under way, else whoever the page's owner row names: a parcel inside an estate names the
  // estate's owner, never the Estate registry, and a LAND or estate the Rentals contract holds names nobody
  const holder = useLandHolder(nft, land);
  const owner = activeRental && rental?.lessor ? rental.lessor : holder.owner;
  return (
    <div className="shop-landtoken__box" data-testid="land-details">
      <div className="shop-landtoken__box-header">Item details</div>
      <div className="shop-landtoken__box-content">
        <Info title="Type">
          {land.kind === "estate" ? (
            `Estate (${land.size})`
          ) : land.kind === "parcel" && land.estate ? (
            <>
              Parcel (part of <Link to={`${SHOP_BASE}/token/${estateContract(nft.chainId)}/${land.estate.tokenId}`}>{land.estate.name || "Estate"}</Link>)
            </>
          ) : (
            "Parcel"
          )}
        </Info>
        <Info title="Network">{nft.network}</Info>
        {order ? <Info title="Order expiration">{relativeTime(epochMs(order.expiresAt))}</Info> : null}
        {rentalEnds ? <Info title="Rental expiration">{relativeTime(rentalEnds)}</Info> : null}
        {owner ? (
          <Info title="Owner">
            <Link className="shop-landtoken__inline-profile" to={`${SHOP_BASE}/accounts/${owner}`} title={owner}>
              <Avatar address={owner} size={20} />
              <AccountName address={owner} />
            </Link>
          </Info>
        ) : null}
      </div>
    </div>
  );
}

function ParcelCoordinates({ parcels: unsorted, total }: { parcels: { x: number; y: number }[]; total: number }) {
  const [open, setOpen] = useState(false);
  const parcels = useMemo(() => [...unsorted].sort((a, b) => a.y - b.y || a.x - b.x), [unsorted]);
  const landContract = useMemo(() => landNetwork(landChainId()).land, []);
  return (
    <div className="shop-landtoken__parcels" data-testid="land-parcels">
      <h2 className="shop-landtoken__subheader">Parcels</h2>
      <div className={`shop-landtoken__coordinates${open ? "" : " shop-landtoken__coordinates--collapsed"}`}>
        {parcels.map((p) => (
          <Link key={`${p.x},${p.y}`} to={`${SHOP_BASE}/token/${landContract}/${landTokenId(p.x, p.y)}`}>
            <Coordinate x={p.x} y={p.y} />
          </Link>
        ))}
        {parcels.length < total ? (
          <span className="shop-landtoken__more-text">
            and <strong>{total - parcels.length}</strong> more
          </span>
        ) : null}
      </div>
      {parcels.length > PARCELS_ONE_ROW ? (
        <div className="shop-landtoken__show-more">
          <Button variant="text" size="sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            {open ? "Show less" : "Show more"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}


function LinkedProfile({ address }: { address: string }) {
  return (
    <Link className="shop-landtoken__inline-profile" to={`${SHOP_BASE}/accounts/${address}`} title={address}>
      <Avatar address={address} size={24} />
      <AccountName address={address} />
    </Link>
  );
}

function InlineMana({ wei, network }: { wei: string; network?: string }) {
  const chain = manaNetwork(network);
  return (
    <span className="shop-landtoken__inline-mana">
      <ShopManaMark size={14} network={chain} />
      {manaText(wei)}
      <ManaName network={chain} />
    </span>
  );
}

const SALES_PER_PAGE = 5;

/** The cache prefix of every page of one history: its query key without the page. */
const historyPrefix = (key: readonly unknown[]) => `${JSON.stringify(key).slice(0, -1)},`;

/**
 * A later page of a history that came back empty (its total shrank under it, to nothing perhaps): every cached page
 * of that history is dropped, so no later mount reads the old total either, and the table goes back to the last page
 * that holds rows (the first, if none does), read afresh. Only the current page's own answer counts, never the previous
 * page's that `keepPrevious` shows meanwhile.
 */
function useStayInRange(read: { data: unknown; isPlaceholder?: boolean }, rows: number, total: number, page: number, perPage: number, history: readonly unknown[], setPage: (page: number) => void) {
  const answered = read.data !== undefined && !read.isPlaceholder;
  const last = Math.max(1, Math.ceil(total / perPage));
  const prefix = historyPrefix(history);
  useEffect(() => {
    if (!answered || rows > 0 || last >= page) return;
    setPage(last);
    invalidateShopQueries(prefix);
  }, [answered, rows, total, last, page, prefix, setPage]);
}

/** The page the rows on screen belong to: while `keepPrevious` shows the previous page's rows, that page, not the one asked for. */
function useShownPage(read: { data: unknown; isPlaceholder?: boolean }, page: number): number {
  const shown = useRef(page);
  if (read.data !== undefined && !read.isPlaceholder) shown.current = page;
  return shown.current;
}

function TransactionHistory({ contractAddress, tokenId }: { contractAddress: string; tokenId: string }) {
  const [page, setPage] = useState(1);
  const sales = useShopQuery(
    ["land-sales", contractAddress, tokenId, page],
    (signal) => shopClient().market.sales<{ data?: Sale[]; total?: number }>({ contractAddress, tokenId, first: SALES_PER_PAGE, skip: (page - 1) * SALES_PER_PAGE }, { signal }),
    { keepPrevious: true },
  );
  const rows = sales.data?.data ?? [];
  const total = sales.data?.total ?? 0;
  useStayInRange(sales, rows.length, total, page, SALES_PER_PAGE, ["land-sales", contractAddress, tokenId], setPage);
  const shownPage = useShownPage(sales, page);
  const profiles = useProfiles(rows.flatMap((sale) => [sale.seller, sale.buyer]));
  // Figma's pdp-sales-table stands under the activity for every LAND: once read, a history with no sales at all says so.
  if (!rows.length && !sales.error && (!sales.data || total > 0)) return null;
  return (
    <div className="shop-landtoken__history" data-testid="land-sales">
      <ShopLatestSales
        rows={rows.map((sale) => ({
          key: sale.id,
          seller: sale.seller,
          buyer: sale.buyer,
          type: saleType(sale.type),
          when: saleWhen(sale.timestamp),
          mana: parseManaWei(sale.price),
          network: manaNetwork(sale.network),
        }))}
        empty={
          rows.length ? undefined : sales.error ? (
            <ActivityFailed what="sales" onRetry={sales.refetch} />
          ) : (
            <ActivityEmpty icon={<ShopManaMark size={32} network="ethereum" tip={false} />} title="No sales yet" subtitle="This LAND's sales will show here." action={null} />
          )
        }
        page={shownPage - 1}
        pageSize={SALES_PER_PAGE}
        total={Math.max(total, (shownPage - 1) * SALES_PER_PAGE + rows.length)}
        onPage={(p) => setPage(p + 1)}
        failed={null}
        Link={ActivityLink}
        accountHref={accountHref}
        profiles={profiles}
      />
    </div>
  );
}

// Five rows, as Figma's tables hold, so a page fits the activity's fixed height.
const RENTALS_PER_PAGE = 5;

function RentalHistory({
  contractAddress,
  tokenId,
  empty = null,
  failed,
}: {
  contractAddress: string;
  tokenId: string;
  /** Shown once a read answers with no rentals. */
  empty?: ReactNode;
  /** Shown when the read fails, given another try. */
  failed?: (retry: () => void) => ReactNode;
}) {
  const [page, setPage] = useState(1);
  const history = useShopQuery(
    ["land-rental-history", contractAddress, tokenId, page],
    (signal) =>
      fetchRentalListings(
        // every rental of this LAND (`history`), newest first, paged by offset as the rentals service reads it
        { contractAddresses: [contractAddress], tokenId, status: ["executed", "claimed"], history: true, sortDirection: "desc", limit: RENTALS_PER_PAGE, offset: (page - 1) * RENTALS_PER_PAGE },
        { client: shopClient(), signal },
      ),
    { keepPrevious: true },
  );
  const rows = history.data?.results ?? [];
  const total = history.data?.total ?? 0;
  useStayInRange(history, rows.length, total, page, RENTALS_PER_PAGE, ["land-rental-history", contractAddress, tokenId], setPage);
  const shownPage = useShownPage(history, page);
  const profiles = useProfiles(rows.flatMap((r) => [r.lessor, r.tenant]));
  if (!rows.length) {
    if (history.error) return failed ? <>{failed(history.refetch)}</> : null;
    return history.data && total === 0 ? <>{empty}</> : null;
  }
  return (
    <ShopActivityRentals
      testId="land-rentals"
      rows={rows.map((r) => {
        const chosen = r.periods.find((p) => p.maxDays === r.rentedDays) ?? r.periods[0];
        return {
          key: r.id,
          lessor: r.lessor ?? null,
          tenant: r.tenant ?? null,
          started: r.startedAt ? saleWhen(r.startedAt) : "—",
          days: `${r.rentedDays ?? 0} days`,
          mana: chosen ? parseManaWei(chosen.pricePerDay) : null,
          network: manaNetwork(r.network),
        };
      })}
      page={shownPage - 1}
      pageSize={RENTALS_PER_PAGE}
      total={Math.max(total, (shownPage - 1) * RENTALS_PER_PAGE + rows.length)}
      onPage={(p) => setPage(p + 1)}
      Link={ActivityLink}
      accountHref={accountHref}
      profiles={profiles}
    />
  );
}

function BidList({
  chainId,
  contractAddress,
  tokenId,
  account,
  owned,
  locked = false,
  empty = null,
  failed,
  name,
}: {
  chainId: number;
  contractAddress: string;
  tokenId: string;
  account: string | null;
  /** The LAND is the account's now. An offer it accepted can stay in the list for a while after the sale. */
  owned: boolean;
  /** The LAND's name, for the dialog that cancels an offer on it. */
  name: string;
  /** Offers are locked (the LAND was reported as stolen, the Rentals contract holds it, or a parcel is inside an estate): a bidder can still cancel, but not update or accept. */
  locked?: boolean;
  /** Shown once a read answers with no open offers. */
  empty?: ReactNode;
  /** Shown when the read fails, given another try. */
  failed?: (retry: () => void) => ReactNode;
}) {
  const bids = useShopQuery(["land-bids", contractAddress, tokenId], (signal) => fetchBidsOnToken(shopClient(), contractAddress, tokenId, { signal, sleep: defaultSleep }));
  // Updating, accepting and cancelling a LAND bid are Ethereum transactions (useLandActions).
  const actions = useLandActions();
  // An email account cancels its own from its address, in a dialog that says what it costs.
  const pays = useSendsOnEthereum({ chainId, contractAddress });
  // And it accepts the ones it gets, once it may sell. With its signer gone it still sees them, and so does an account whose
  // wallet isn't here: the review says what to do first (market/signerAway.ts).
  const tradesNow = useTradesOnEthereum({ chainId, contractAddress });
  const tradesLater = useTradesAfterSignIn({ chainId, contractAddress });
  const walletAway = useSignerAway() === "web3";
  const [cancelling, setCancelling] = useState<Bid | null>(null);
  const cancelled = useCancelledOffers();
  const accepting = useAcceptingOffer(tokenKey({ chainId, contractAddress, tokenId }));
  const rows: Bid[] = bids.data ?? [];
  if (!rows.length) {
    if (bids.error) return failed ? <>{failed(bids.refetch)}</> : null;
    return bids.data ? <>{empty}</> : null;
  }
  const params = { contractAddress, tokenId };
  return (
    <div className="shop-landtoken__bids" data-testid="land-bids">
      <h2 className="shop-landpdp__sr">Offers</h2>
      <div className="shop-landtoken__bid-list">
        {rows.map((bid) => {
          const isBidder = !!account && sameAddress(account, bid.bidder);
          const isSeller = !!account && sameAddress(account, bid.seller);
          const accepts = isSeller && owned && !locked;
          // While offers are locked a bidder can still withdraw, but nobody updates or accepts.
          const canUpdate = actions && isBidder && !bid.tradeId && !locked;
          const cancels = !actions && pays && isBidder && !!bid.tradeId;
          const gone = cancels && cancelled.has(bid.tradeId!);
          // An acceptance on its way is followed on that page, whatever locks the others.
          const answer = isSeller && accepting === offerKey(bid) ? "View status" : !actions ? ((walletAway || ((tradesNow || tradesLater) && !!bid.tradeId)) && accepts ? "Accept" : null) : accepts ? "Accept" : isBidder ? "Cancel" : null;
          return (
            <div key={bid.id} className="shop-landtoken__bid-row">
              <div className="shop-landtoken__stat">
                <div className="shop-landtoken__stat-sub">From</div>
                <LinkedProfile address={bid.bidder} />
              </div>
              <div className="shop-landtoken__stat">
                <div className="shop-landtoken__stat-sub">Created</div>
                <div className="shop-landtoken__stat-value">{relativeTime(epochMs(bid.createdAt))}</div>
              </div>
              <div className="shop-landtoken__stat">
                <div className="shop-landtoken__stat-sub">Price</div>
                <div className="shop-landtoken__stat-value">
                  <InlineMana wei={bid.price} network={bid.network} />
                </div>
              </div>
              <div className="shop-landtoken__stat">
                <div className="shop-landtoken__stat-sub">Time Left</div>
                <div className="shop-landtoken__stat-value">{relativeTime(epochMs(bid.expiresAt)).replace(/^in /, "")}</div>
              </div>
              {canUpdate || answer || cancels ? (
                <div className="shop-landtoken__bid-actions">
                  {canUpdate ? (
                    <Link className="shop-landtoken__small shop-landtoken__small--primary" to={shopPath("tokenBid", params)}>
                      Update
                    </Link>
                  ) : null}
                  {answer ? (
                    <Link className="shop-landtoken__small" to={`${shopPath("tokenBids", params)}?bid=${encodeURIComponent(bid.id)}`}>
                      {answer}
                    </Link>
                  ) : null}
                  {gone ? <span className="shop-landtoken__stat-sub">Cancelled</span> : null}
                  {cancels && !gone ? (
                    <Button size="sm" variant="secondary" onClick={() => setCancelling(bid)}>
                      Cancel
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {cancelling ? (
        <EnsureQueryClient>
          <CancelEthereumOffer bid={cancelling} item={{ name, kind: landCategoryOf(contractAddress)?.category === "estate" ? "Estate" : "LAND" }} onClose={() => setCancelling(null)} />
        </EnsureQueryClient>
      ) : null}
    </div>
  );
}

export function relativeTime(ms: number, now: number = Date.now()): string {
  const future = ms >= now;
  const minutes = Math.round(Math.abs(ms - now) / 60_000);
  let words: string;
  if (minutes < 1) words = "less than a minute";
  else if (minutes < 45) words = `${minutes} minute${minutes === 1 ? "" : "s"}`;
  else if (minutes < 90) words = "about 1 hour";
  else if (minutes < 1440) words = `about ${Math.round(minutes / 60)} hours`;
  else if (minutes < 2520) words = "1 day";
  else if (minutes < 43200) words = `${Math.round(minutes / 1440)} days`;
  else if (minutes < 86400) {
    const m = Math.round(minutes / 43200);
    words = `about ${m} month${m === 1 ? "" : "s"}`;
  } else {
    const months = Math.floor(minutes / 43200);
    if (months < 12) words = `${months} months`;
    else {
      const years = Math.floor(months / 12);
      const rest = months % 12;
      const y = `${years} year${years === 1 ? "" : "s"}`;
      words = rest < 3 ? `about ${y}` : rest < 9 ? `over ${y}` : `almost ${years + 1} years`;
    }
  }
  return future ? `in ${words}` : `${words} ago`;
}
