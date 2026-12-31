// from: shop@2d3bf62:app/src/pages/ItemDetail.tsx, app/src/pages/ItemDetail.styles.ts;
//       marketplace@f3956826:webapp/src/components/Routes/Routes.tsx (`/contracts/:contractAddress/items/:itemId`,
//       `/contracts/:contractAddress/tokens/:tokenId`), webapp/src/modules/{item,nft}/actions.ts (FETCH_ITEM_REQUEST, FETCH_NFT_REQUEST),
//       webapp/src/modules/asset/actions.ts (FETCH_SMART_WEARABLE_REQUIRED_PERMISSIONS_REQUEST, FETCH_SMART_WEARABLE_VIDEO_HASH_REQUEST);
//       v2 ui3/src/marketplace/pages/MkAssetDetailView.tsx, MkAssetPage.tsx (superseded)
// Licence of the Marketplace parts: Apache-2.0, Copyright 2020 Metaverse Holdings Ltd.

import { Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useHref, useLinkClickHandler, useLocation, useNavigate, useParams } from "react-router";

import { Alert, Button, EmptyState, GeneralEdit, GeneralHideUi, GeneralLeftArrow, GeneralRightArrow, GeneralTransfer, ItemThumb, RarityTag, ShopBadgeSkeleton, Skeleton, ShopSale, Tag, TextArrow, Tooltip, ShopIndexNotice as IndexNotice, useShopQuery, ShopGlyph as Icon, type RarityTagRarity } from "@dcl/one-ui";
import { useCart, useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { cartLineId } from "@shop/cart/store";
import { sameAsset, type AssetId } from "@shop/model/asset";
import { isEthereum, isPolygon, type ChainId } from "@shop/model/chain";
import { OfferEntry } from "../market/components/OfferEntry";
import { UntilPressed } from "../market/ReportedGate";
import { useEmailTrading, useTradesAfterSignIn, useTradesOnEthereum } from "../market/emailTrading";
import { parseEvmAddress, shortAddress, sameAddress } from "@shop/model/address";
import { parseManaWei, parseUsdCents, type ManaWei, type UsdCents } from "@shop/model/money";
import { offerQuote, offerSettlementKey, type CartListingRef } from "@shop/model/purchase";
import type { CartAddInput } from "@shop/cart/store";
import type { PaymentMethod } from "@shop/model/settlement";
import { SHOP_BASE } from "@shop/route-aliases";
import { shopPath } from "@shop/route-pages";
import FavoriteButton from "../market/components/FavoriteButton";
import { tokenKey, useAcceptingOffer } from "../market/store/cancelledOffers";
import { fetchCatalogItems, fetchCollection, fetchCollectionItems, fetchRelatedItems, type UnifiedListing } from "@shop/discovery/api";
import { cardEligibility } from "@shop/discovery/cardPrice";
import { cartInputFor } from "../discovery/components/AssetCard";
import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import { DetailCollection, DetailCreator, DetailOwner } from "./components/DetailBadges";

import Rail from "../discovery/components/Rail";
import SuggestedForYouRow, { RAIL_SIZE as SUGGESTED_RAIL_SIZE, useSuggestedForYou } from "../discovery/components/SuggestedForYouRow";
import { suggestedHiddenReason } from "@shop/discovery/lib/suggestionEvents";
import { indexUnavailable } from "@shop/discovery/freshness";
import { useSaleActive } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { useSeo } from "../discovery/catalogue-document";
import { t } from "@shop/discovery/intl";
import { catalogNetwork, type CatalogItem } from "@shop/discovery/lib/catalogItem";
import type { IconName } from "@shop/discovery/lib/iconName";
import { categoryHref, genderHref, rarityHref, smartHref } from "@shop/discovery/lib/chip-links";
import { genderIcon, slotIcon } from "../discovery/lib/itemIcons";
import { listingKey } from "@shop/discovery/lib/listingKey";
import { ManaAmount } from "../discovery/components/PriceTag";
import { detailRouteFor, myItemsRouteFor } from "@shop/discovery/lib/routes";
import { isListingForSale } from "@shop/discovery/lib/pricing";
import { MAX_SUPPLY, rarityLabel } from "@shop/discovery/lib/rarity";
import { recordViewed } from "../discovery/lib/recently-viewed";
import { itemRoute, routeSegment, tokenRoute } from "@shop/discovery/lib/routes";
import { offerStockShown, saleUnitsHint } from "@shop/discovery/lib/sale";
import { mergeSuggestions, SUGGESTIONS_TARGET } from "@shop/discovery/lib/suggestions";

import { invalidateShopQueries, primeShopQuery, rereadShopQueries } from "@shop/discovery/queryCache";
import { useBuysOnEthereum, useEthereumPay, useSendsOnEthereum } from "./lib/useEthereumPay";
import { useEthereumByEmail } from "../market/ethereum/capability";
import { useEthereumAfterSignIn, useSignerAway, useWalletAccount } from "../market/signerAway";
import { landChainId } from "@/data/lib/shop/land-chain";
import { reportItemViewed } from "../market/lib/funnelEvents";
import { isSendable } from "@shop/market/lib/sendable";
import { useReadOnClose } from "./lib/useReadOnClose";
import {
  fetchItemMeta,
  fetchTokenResale,
  fetchOwnedItemCount,
  fetchOwnedToken,
  type OwnedToken,
  fetchTokenById,
  fetchPrimaryListingForItem,
  fetchUnifiedListingForItem,
  itemListingKey,
} from "@shop/detail/api";
import type { LegacyOrderRef } from "@shop/detail/api";
import { fetchItemVideoUrl, fetchSmartWearableRequiredPermissions } from "./builder";
import ItemPreview, { ItemPreviewSession } from "./components/ItemPreview";
import NotifyMe from "./components/NotifyMe";
import { pdpText } from "@shop/detail/lib/copy";
import PaymentPanel, { stockText } from "./components/PaymentPanel";
import ItemActivity, { ownersPage, useItemListings, type ActivityTab } from "./components/ItemActivity";
import { LatestSales } from "./components/TradeHistory";
import { itemIdFromTokenId } from "@shop/detail/lib/token-id";
import { shownListing } from "./lib/ownListing";
import { railIdentity } from "./lib/railIdentity";
import { DialogBoundary, preloadable } from "./lib/preloadable";
import { useNameRecord } from "./lib/useNameRecord";
import { ReviewLoading, useReviewer } from "./lib/reviewer";
import { itemUrn } from "@shop/detail/lib/urn";
import { fetchItemHides, fetchVrmExportBlocked } from "./lib/wearable-rules";
import { purchaseIdentity, purchaseReviewKey } from "./lib/purchaseIdentity";
import { offerQueryKey, useOffers, type OfferQuery } from "./offers";
import { EnsureQueryClient, useShopServices } from "../checkout/services";
import { manaRelayed, shownManaBalance, useManaBalance } from "../credits/hooks";
import { decodeCardPurchases } from "@shop/credits/credits";
import { useBuysInPlace, usePurchaseLauncher } from "./purchase";
import { takeBuyNowReturn, type BuyNowReturn } from "../credits/returns";
import { isResale, listingTypeFor, relayedTransfer } from "@shop/market/access-rule";
import { landCategoryOf, nameRegistrarOn } from "@shop/land/contracts";
import type { TakeRecordOpener } from "../market/components/TakeRecordDialog";
import { serviceBase } from "@web-core/catalyst/client";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { shopReads } from "@/data/lib/shop/reads";
import LandTokenSkeleton from "./components/LandTokenSkeleton";
import { CREATOR_HUB_HREF, MANAGE_IN_CREATOR_HUB } from "../land/links";
import { boughtHere, mintedHere, useCancelledHere, useConfirmed, useItemsListed, usePurchases } from "../market/lib/confirmed-sales";
import { mintedRow, useArrivals, useSentAway } from "../market/lib/arrivals";
import { useReadAgain, useRedraw } from "../market/lib/readAgain";
import { BoughtTokenNote } from "../market/components/BoughtNotice";
import { REPORTED_LINE, useReportedToken } from "./reportedToken";
import "./itemdetail.css";

// The purchase dialogs and the LAND page carry the checkout and LAND code: a visitor needs them only after a buy click
// or on a LAND token, so they load on demand and the item page hydrates without them.
const BuyModal = preloadable(() => import("./components/BuyModal"));
const LegacyOrderBuy = preloadable(() => import("./components/LegacyOrderBuy"));
const SignedResaleBuy = preloadable(() => import("./components/LandTradeBuy"));
const OwnItemActions = preloadable(() => import("./components/OwnItemActions"));
const TakeRecordDialog = preloadable(() => import("../market/components/TakeRecordDialog"));
const LandBranch = preloadable(() => import("./components/LandBranch"));

type IdleWindow = Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number; cancelIdleCallback?: (handle: number) => void };

type RouteState = { item?: CatalogItem } | null;

const PERSONAL_RAIL_SIZE = 8;

/** A listing whose own rows don't agree on what it sells. */
const PURCHASE_REFUSED = "This listing can't be bought right now. Try again later.";
/** The copies its rarity allows, unless the item itself has more left: its collection set another number, which no read gives. */
function rarityMax(rarity: string, left: number | null): number | null {
  const max = MAX_SUPPLY[rarity.toLowerCase()];
  return max && max >= (left ?? 0) ? max : null;
}

function rarityTip(rarity: string, left: number | null): string {
  const max = rarityMax(rarity, left);
  return max ? t("rarity.supply", { rarity: rarityLabel(rarity), max: max.toLocaleString("en-US") }) : t("rarity.plain", { rarity: rarityLabel(rarity) });
}

function genderLabel(gender: CatalogItem["gender"]): string | null {
  if (gender === "male") return t("itemDetail.genderMale");
  if (gender === "female") return t("itemDetail.genderFemale");
  if (gender === "unisex") return t("itemDetail.genderUnisex");
  return null;
}

const TAG_RARITIES = new Set<string>(["base", "common", "uncommon", "rare", "epic", "legendary", "exotic", "mythic", "unique"]);

/** Room left above the resale list when a button scrolls to it: the holiday band's height and a gap. */
const RESALES_SCROLL_GAP = 48;

/** A design-system Button that navigates through the router, as the owner's actions do. */
function LinkButton({ to, variant, icon, testId, children }: { to: string; variant: "secondary" | "dark" | "text"; icon?: ReactNode; testId: string; children: string }) {
  const href = useHref(to);
  const onClick = useLinkClickHandler<HTMLAnchorElement>(to);
  return (
    <Button variant={variant} size="lg" className="shop-detail__manage-action" href={href} onClick={onClick} startIcon={icon} data-testid={testId}>
      {children}
    </Button>
  );
}

/** The rarity the tags and thumbnails have colours for, or undefined for any other. */
function knownRarity(rarity: string | null | undefined): RarityTagRarity | undefined {
  const key = rarity?.toLowerCase();
  return key && TAG_RARITIES.has(key) ? (key as RarityTagRarity) : undefined;
}

/** The rarity tag's colour: the item's rarity, or Common's for one the design has no colour for. */
function tagRarity(rarity: string): RarityTagRarity {
  return knownRarity(rarity) ?? "common";
}

/** Figma's item-category-tag: the item's category, gender or trait with its icon, 26px (24 on one column). */
function ItemTag({ icon, testId, children }: { icon: IconName | null; testId?: string; children: ReactNode }) {
  return (
    <Tag variant="item" viewport="responsive" icon={icon ? <Icon name={icon} size={16} /> : undefined} data-testid={testId}>
      {children}
    </Tag>
  );
}

function categoryLabel(item: Pick<CatalogItem, "category" | "wearableCategory">): string {
  if (item.wearableCategory) return item.wearableCategory.replace(/_/g, " ");
  if (item.category === "ens") return t("itemDetail.categoryName");
  return item.category === "emote" ? t("itemDetail.categoryEmote") : item.category === "wearable" ? t("itemDetail.categoryWearable") : item.category;
}

function stub(contractAddress: string, itemId: string | null, tokenId: string | null, chainId: number): CatalogItem {
  return {
    id: `${contractAddress}-${tokenId ?? itemId}`,
    name: "",
    creator: "",
    contractAddress,
    itemId,
    category: "wearable",
    rarity: "common",
    network: "MATIC",
    chainId,
    thumbnail: "",
    priceCredits: 0,
    gender: null,
    isSmart: false,
    ...(tokenId ? { tokenId } : {}),
  };
}

function balanceCents(body: unknown): UsdCents | null {
  const usd = (body as { usd?: { balanceCents?: unknown } } | null)?.usd?.balanceCents;
  const n = typeof usd === "bigint" ? Number(usd) : typeof usd === "string" ? Number(usd) : usd;
  return parseUsdCents(n);
}

type ReelPhoto = { id: string; url: string; thumbnailUrl: string; userName: string; userAddress: string; place: string; placeId: string; dateTime: string; people: number };
type ReelImage = {
  id: string;
  url: string;
  thumbnailUrl: string;
  metadata?: { userName?: string; userAddress?: string; dateTime?: string; placeId?: string; scene?: { name?: string }; visiblePeople?: Array<{ userName?: string; userAddress?: string; wearables?: string[] }> };
};
const REEL_PAGE = 50;
const REEL_SHOWN = 10;
const REEL_MIN = 2;
const REEL_TEXT = { title: "Spotted in Decentraland", subtitle: "See how the community styles it", prev: "Previous photos", next: "More photos" };

function rankReel(photos: ReelPhoto[]): ReelPhoto[] {
  const byAuthor = new Map<string, number>();
  const byPlace = new Map<string, number>();
  const seen = new Set<string>();
  const out: ReelPhoto[] = [];
  for (const p of [...photos].sort((a, b) => a.people - b.people || Number(b.dateTime) - Number(a.dateTime))) {
    const author = p.userAddress.toLowerCase();
    const place = p.placeId || p.place;
    if (seen.has(`${author}@${place}`) || (byAuthor.get(author) ?? 0) >= 2 || (byPlace.get(place) ?? 0) >= 2) continue;
    seen.add(`${author}@${place}`);
    byAuthor.set(author, (byAuthor.get(author) ?? 0) + 1);
    byPlace.set(place, (byPlace.get(place) ?? 0) + 1);
    out.push(p);
    if (out.length === REEL_SHOWN) break;
  }
  return out;
}

async function fetchItemReel(key: string, signal?: AbortSignal): Promise<ReelPhoto[]> {
  const res = await fetch(`${serviceBase("cameraReel")}/api/wearables/${key}/images?limit=${REEL_PAGE}`, { signal });
  if (!res.ok) throw new Error(`fetchItemReel ${res.status}`);
  const body = (await res.json()) as { images?: ReelImage[] };
  const photos = (body.images ?? []).flatMap((img): ReelPhoto[] => {
    const m = img.metadata;
    if (!m) return [];
    return [{ id: img.id, url: img.url, thumbnailUrl: img.thumbnailUrl, userName: m.userName ?? "", userAddress: m.userAddress ?? "", place: m.scene?.name ?? "", placeId: m.placeId ?? "", dateTime: m.dateTime ?? "", people: m.visiblePeople?.length ?? 0 }];
  });
  return rankReel(photos);
}

function photoDate(dateTime: string): string {
  const seconds = Number(dateTime);
  return Number.isFinite(seconds) && seconds > 0 ? new Intl.DateTimeFormat("en-US", { dateStyle: "medium" }).format(new Date(seconds * 1000)) : "";
}

function PhotoReel({ contractAddress, itemId }: { contractAddress: string; itemId: string | null }) {
  const key = contractAddress && itemId ? `${contractAddress.toLowerCase()}-${itemId}` : null;
  const q = useShopQuery(key ? ["item-reel", key] : null, (signal) => fetchItemReel(key!, signal), { staleMs: 10 * 60_000 });
  const track = useRef<HTMLDivElement>(null);
  const photos = q.data ?? [];
  if (photos.length < REEL_MIN) return null;
  const scroll = (dir: 1 | -1) => track.current?.scrollBy({ left: dir * track.current.clientWidth * 0.8, behavior: "smooth" });
  return (
    <section className="shop-reel" data-testid="photo-reel">
      <div className="shop-reel__head">
        <h2 className="shop-reel__title">{REEL_TEXT.title}</h2>
        <p className="shop-reel__sub">{REEL_TEXT.subtitle}</p>
      </div>
      <div className="shop-reel__strip">
        <div className="shop-reel__track" ref={track} data-testid="photo-reel-track">
          {photos.map((p) => {
            const date = photoDate(p.dateTime);
            return (
              <a key={p.id} className="shop-reel__tile" href={p.url} target="_blank" rel="noopener noreferrer" data-testid="photo-reel-shot" aria-label={`${p.userName} ${p.place}`.trim()}>
                <img src={p.thumbnailUrl} alt="" loading="lazy" />
                <span className="shop-reel__meta">
                  <span className="shop-reel__face" aria-hidden>{(p.userName.trim()[0] || "?").toUpperCase()}</span>
                  <span className="shop-reel__names">
                    <span className="shop-reel__who">{p.userName}</span>
                    <span className="shop-reel__where">
                      {p.place}
                      {date ? ` · ${date}` : ""}
                    </span>
                  </span>
                </span>
              </a>
            );
          })}
        </div>
        {/* over the photos, light or dark: the library's button for a picture */}
        <Button className="shop-reel__nav" variant="translucent" iconOnly round={34} iconSize={20} onClick={() => scroll(-1)} aria-label={REEL_TEXT.prev}>
          <GeneralLeftArrow aria-hidden="true" />
        </Button>
        <Button className="shop-reel__nav" data-side="right" variant="translucent" iconOnly round={34} iconSize={20} onClick={() => scroll(1)} aria-label={REEL_TEXT.next}>
          <GeneralRightArrow aria-hidden="true" />
        </Button>
      </div>
    </section>
  );
}

function ClampedDescription({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      if (!el.hasAttribute("data-expanded")) setOverflows(el.scrollHeight > el.clientHeight + 1);
    };
    if (typeof ResizeObserver === "undefined") {
      measure();
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <>
      <p ref={ref} data-expanded={expanded || undefined}>{text}</p>
      {overflows || expanded ? (
        <Button className="shop-detail__more" variant="text" size="sm" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {expanded ? t("itemDetail.showLess") : t("itemDetail.readMore")}
        </Button>
      ) : null}
    </>
  );
}

/** A copy made here as its page reads a token, with no owner until the server names one. */
function mintedOwned(p: NonNullable<ReturnType<typeof mintedHere>>): OwnedToken {
  const { nft } = mintedRow(p);
  return { id: nft.id, contractAddress: nft.contractAddress, tokenId: nft.tokenId, issuedId: nft.issuedId ?? undefined, itemId: nft.itemId, name: nft.name, category: nft.category, image: nft.image, rarity: p.item.rarity, network: nft.network, chainId: nft.chainId, owner: "", urn: nft.urn, isOnSale: false };
}

export function ItemDetailRoute() {
  const { pathname } = useLocation();
  return (
    <EnsureQueryClient>
      <ItemPreviewSession>
        <ItemDetail key={pathname} />
      </ItemPreviewSession>
    </EnsureQueryClient>
  );
}

export default function ItemDetail() {
  const params = useParams<{ contractAddress: string; itemId?: string; tokenId?: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const wallet = useShopWallet();
  const { session, account } = wallet;
  const launch = usePurchaseLauncher();
  const buysInPlace = useBuysInPlace();
  // Resales, bids, owner actions, LAND, owners and sales are the Marketplace (market/access.tsx), by audience
  // (access-rule.ts): seeing resales and offers is "resales" (who can spend Polygon MANA, or isn't signed in yet), what anyone may see (owners, sales, LAND) is
  // "everyone", and selling or anything on Ethereum is "web3". Off, the page is the old shop's: the item and its sale.
  const publicAccess = useMarketplaceAccess("everyone");
  const marketplacePublic = publicAccess === "on";
  const marketplaceWeb3 = useMarketplaceAccess("web3") === "on";
  const signerAway = useSignerAway();

  const contractAddress = (routeSegment(params.contractAddress) ?? "").toLowerCase();
  const routeItemId = routeSegment(params.itemId) ?? null;
  const routeTokenId = routeSegment(params.tokenId) ?? null;
  const isTokenRoute = !!routeTokenId;
  const pageItemId = routeItemId ?? itemIdFromTokenId(routeTokenId);
  const validContract = !!parseEvmAddress(contractAddress);

  const seed = useMemo<CatalogItem>(() => {
    const passed = (location.state as RouteState)?.item;
    const base = passed && sameAddress(passed.contractAddress, contractAddress) ? passed : stub(contractAddress, pageItemId, routeTokenId, 137);
    return isTokenRoute ? { ...base, tokenId: routeTokenId!, itemId: base.itemId ?? pageItemId } : { ...base, tokenId: undefined, itemId: routeItemId ?? base.itemId };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The navigation's card for this very item or token (a card for another item at the same contract isn't).
  const passedItem = useMemo(() => {
    const passed = (location.state as RouteState)?.item;
    if (!passed || !sameAddress(passed.contractAddress, contractAddress)) return null;
    return (isTokenRoute ? passed.tokenId === routeTokenId : passed.itemId === routeItemId) ? passed : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The page's placeholder alone, for when a row names the item and the card isn't that row's asset.
  const stubSeed = useMemo<CatalogItem>(() => {
    const base = stub(contractAddress, pageItemId, routeTokenId, 137);
    return isTokenRoute ? { ...base, tokenId: routeTokenId!, itemId: pageItemId } : { ...base, tokenId: undefined, itemId: routeItemId };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const tokenRead = { key: isTokenRoute && validContract ? ["token", contractAddress, routeTokenId] : null, fetcher: (signal: AbortSignal) => fetchTokenById(contractAddress, routeTokenId!, shopReads(signal)) };
  const tokenQ = useShopQuery(tokenRead.key, tokenRead.fetcher, { staleMs: 0 });
  // The page of a token on Ethereum counts an email account that can pay for it here as one that holds MANA, and so does
  // an item's, whose copies on sale lead to those pages: by the token's or the item's own row (the metadata's read
  // below), never by the placeholder shown until it is read.
  const itemRead = { key: !isTokenRoute && validContract && routeItemId ? ["item-meta", contractAddress, routeItemId] : null, fetcher: (signal: AbortSignal) => fetchItemMeta(contractAddress, routeItemId!, shopReads(signal)) };
  const itemQ = useShopQuery(itemRead.key, itemRead.fetcher, { staleMs: 5 * 60_000 });
  const onPage = isTokenRoute ? tokenQ.data : itemQ.data;
  const onPageAt = onPage?.chainId != null ? { chainId: onPage.chainId, contractAddress } : null;
  const buysOnEthereum = useBuysOnEthereum(onPageAt);
  // A NAME it buys, and makes no offers on yet.
  const sendsOnEthereum = useSendsOnEthereum(onPageAt);
  // An email account gives a token on Ethereum from its own address (TransferDialog), a NAME too: no buyer's reclaim is involved.
  const sendsNow = useEthereumByEmail();
  const sendsLater = useEthereumAfterSignIn();
  const byEmail = sendsNow || sendsLater;
  const soldOnEthereum = onPage?.chainId != null && isEthereum(onPage.chainId);
  // One nobody knows how it signed in may be an email account: the wallet here is never asked about it.
  const mayBeEmail = wallet.session.kind === "web2" || wallet.signInUnknown;
  // The MANA an email account holds is on Polygon: it buys no token on Ethereum. An item's page shows it what the item's
  // card does (`useEthereumResaleAccess`), the copies on sale, each bought on its own page.
  const marketplaceAccess = useMarketplaceAccess(isTokenRoute && mayBeEmail && soldOnEthereum && !buysOnEthereum ? "ethereumResales" : "resales", { sendsOnEthereum: buysOnEthereum });
  const marketplace = marketplaceAccess === "on";

  // Without the Marketplace the item's price is its creator's primary sale only: never a resale in its place.
  const listingScope = marketplace ? "all" : "primary";
  const listingRead = {
    key: !isTokenRoute && validContract && pageItemId ? itemListingKey(contractAddress, pageItemId, listingScope) : null,
    fetcher: (signal: AbortSignal) => (marketplace ? fetchUnifiedListingForItem : fetchPrimaryListingForItem)(contractAddress, pageItemId!, shopReads(signal)),
  };
  const listingQ = useShopQuery(
    listingRead.key,
    listingRead.fetcher,
    // Pending to on (web3 and signed-out visitors with the rollout on): the primary answer stays on screen until the wider one
    // lands. Never the other way: a resale read under the Marketplace is dropped the moment it is off.
    { staleMs: 0, keepPrevious: marketplace },
  );
  const ownedKey = isTokenRoute && validContract && account ? ["owned-token", contractAddress, routeTokenId, account] : null;
  const ownedRead = { key: ownedKey, fetcher: (signal: AbortSignal) => fetchOwnedToken(account!, contractAddress, routeTokenId!, shopReads(signal)) };
  const ownedQ = useShopQuery(ownedRead.key, ownedRead.fetcher, { staleMs: 0 });
  const collectionQ = useShopQuery(validContract ? ["collection-meta", contractAddress] : null, (signal) => fetchCollection(contractAddress, shopReads(signal)), { staleMs: 5 * 60_000 });
  const ownedCountRead = {
    key: !isTokenRoute && validContract && account && routeItemId ? ["owned-count", contractAddress, routeItemId, account] : null,
    fetcher: (signal: AbortSignal) => fetchOwnedItemCount(account!, contractAddress, routeItemId!, shopReads(signal)),
  };
  const ownedCountQ = useShopQuery(ownedCountRead.key, ownedCountRead.fetcher, { staleMs: 30_000 });

  // An item its creator put on sale or took off here shows so before the reads have it.
  const readListing = isTokenRoute ? null : (listingQ.data ?? null);
  const goneHere = useCancelledHere(readListing?.tradeId);
  const itemsListed = useItemsListed();
  const listedHere = isTokenRoute || !account ? undefined : itemsListed.find((i) => i.itemId === routeItemId && sameAddress(i.contractAddress, contractAddress) && sameAddress(i.account, account));
  const listing = useMemo(() => shownListing(readListing, goneHere, listedHere, stubSeed), [readListing, goneHere, listedHere, stubSeed]);
  // A sale the owner just signed, changed or took down shows before the reads have it, and they are asked again until they do.
  const purchases = usePurchases();
  // A copy made here that the server doesn't know yet: what the page sold it as stands for it, with no owner's actions.
  const minted = isTokenRoute && account ? (mintedHere(purchases, { contractAddress, tokenId: routeTokenId! }, account) ?? null) : null;
  const mintedToken = useMemo(() => (minted?.standing === "done" ? mintedOwned(minted) : null), [minted]);
  const { row: token, changed: saleChanged } = useConfirmed(
    ownedQ.data ?? tokenQ.data ?? mintedToken,
    account ?? null,
    ({ chainId }) => fetchTokenById(contractAddress, routeTokenId!, shopReads(), chainId),
    (row) => {
      if (ownedKey) primeShopQuery(ownedKey, sameAddress(row.owner, account) ? row : null);
      primeShopQuery(["token", contractAddress, routeTokenId], row);
    },
  );
  const owned = ownedQ.data && token?.owner ? token : null;
  // Bought here, and the reads don't say so yet: what others can do with it isn't offered.
  // A LAND's page asks for its own (LandBranch).
  const landPage = isTokenRoute && (token?.category === "parcel" || token?.category === "estate");
  const asked = token ?? minted;
  const { again: lookAgain } = useArrivals(isTokenRoute && asked && !landPage ? account : null, asked, async () => {
    const row = await fetchTokenById(contractAddress, routeTokenId!, shopReads(), asked!.chainId);
    if (!row || tokenKey(row) !== tokenKey(asked!) || !sameAddress(row.owner, account)) return false;
    if (ownedKey) primeShopQuery(ownedKey, row);
    primeShopQuery(["token", contractAddress, routeTokenId], row);
    return true;
  });
  // Sent away here: its owner says whether it still is, after a reload too.
  useSentAway(isTokenRoute && !landPage && account && sameAddress((ownedQ.data ?? tokenQ.data)?.owner, account) ? account : null, token);
  const justBought = isTokenRoute && !owned && !!token && !token.owner && !!account && !!boughtHere(purchases, token, account);
  // The item's resales are read by contract and item ID: at an address Ethereum and Polygon share, one of the same token
  // ID can be the other network's copy. So the token's own read decides: until it has settled, no resale counts, and then
  // only one on the token's chain (or any, when the read found no token).
  // Settled is this read's own answer: a cached empty one while the read is out again doesn't count.
  const tokenSettledEmpty = isTokenRoute && !token && !tokenQ.isLoading && !tokenQ.isFetching && !tokenQ.error;
  // The catalogue item whose sales (resales, classic orders) are read: an item route's own; a token's from its own row once
  // read. A Polygon collections-v2 token ID carries its item, and LAND's sales are listed by that same decoding; an
  // Ethereum collections-v1 token ID doesn't, so without its row's item its sales aren't read under the one it would shift
  // to. With no token row (the read settled empty), the decoded item, whose resales count only on Polygon (below).
  const tokenIsLand = !!token && (token.category === "parcel" || token.category === "estate");
  // The LAND page asks for its own.
  const reported = useReportedToken(isTokenRoute && token && !tokenIsLand ? { chainId: token.chainId, contractAddress, tokenId: token.tokenId } : null);
  const saleItemId = isTokenRoute
    ? token
      ? (token.itemId ?? (isPolygon(token.chainId) || tokenIsLand ? pageItemId : null))
      : tokenSettledEmpty
        ? pageItemId
        : null
    : routeItemId;
  // And the network they are read on: the one the page shows. An item's is its listing's, else its own row's, which the
  // card it was opened from stands in for until they are read.
  const itemRow = listing ?? (listingQ.isLoading ? passedItem : (itemQ.data ?? passedItem));
  const saleNetwork = isTokenRoute
    ? ((token && catalogNetwork(token)) ?? "MATIC")
    : itemRow || !(listingQ.isLoading || itemQ.isLoading || itemQ.error)
      ? ((itemRow && catalogNetwork(itemRow)) ?? "MATIC")
      : null;
  const salesKey = marketplace && validContract && saleItemId && saleNetwork ? ([contractAddress, saleItemId, saleNetwork] as const) : null;
  const bookKey = tokenIsLand ? null : salesKey;
  const listings = useItemListings(bookKey, isTokenRoute ? routeTokenId : null);
  const resaleKey = isTokenRoute && salesKey && routeTokenId ? ([...salesKey, routeTokenId] as const) : null;
  const resaleRead = { key: resaleKey && ["token-resale", ...resaleKey], fetcher: (signal: AbortSignal) => fetchTokenResale(...resaleKey!, shopReads(signal)) };
  const resaleQ = useShopQuery(resaleRead.key, resaleRead.fetcher, { staleMs: 0 });
  const tokenResale: UnifiedListing | null = saleChanged || resaleQ.isFetching || resaleQ.error ? null : (resaleQ.data ?? null);
  // The row that names what the page shows. The card and the item's metadata fill in around it only when they are that
  // asset on its chain: both are passed or read by contract and ID alone.
  const shownRow = token ?? tokenResale ?? listing;
  // The catalogue item the page's details describe (metadata, URN, traits). A token's comes from its own row; only a
  // Polygon (collections-v2) token ID carries its item, and an Ethereum collections-v1 one doesn't, so until a row names
  // it the details stay empty rather than describe the item its ID would shift to.
  const tokenRow = token ?? tokenResale;
  const detailItemId = isTokenRoute ? (tokenRow?.itemId ?? (tokenRow && isPolygon(tokenRow.chainId) ? pageItemId : null)) : routeItemId;
  const metaQ = useShopQuery(validContract && detailItemId ? ["item-meta", contractAddress, detailItemId] : null, (signal) => fetchItemMeta(contractAddress, detailItemId!, shopReads(signal)), { staleMs: 5 * 60_000 });
  const meta = metaQ.data ?? null;
  const shownMeta = meta && (!shownRow || meta.chainId === shownRow.chainId) ? meta : null;

  // With one of the creator's dialogs open, its actions stay for that account and item whatever the reads say, and so does the
  // name the page needs to show them: gone midway, the dialog would leave its write half done.
  const ownKey = !isTokenRoute && account && routeItemId ? `${account}|${contractAddress}|${routeItemId}`.toLowerCase() : null;
  const named = useRef({ name: "", thumbnail: "" });
  const [managing, setManaging] = useState<{ key: string | null; name: string; thumbnail: string } | null>(null);
  const onManaging = useCallback((open: boolean) => setManaging(open ? { key: ownKey, ...named.current } : null), [ownKey]);
  const held = ownKey && managing?.key === ownKey ? managing : null;
  const current: CatalogItem = useMemo(() => {
    let item: CatalogItem = { ...(!shownRow || (passedItem && passedItem.chainId === shownRow.chainId) ? seed : stubSeed) };
    if (listing) item = { ...item, ...listing, tokenId: undefined, itemId: routeItemId ?? listing.itemId };
    if (token) {
      item = {
        ...item,
        id: token.id,
        name: token.name || item.name,
        contractAddress: token.contractAddress,
        // The placeholder's item is the token ID's decoding, which only a Polygon token carries.
        itemId: token.itemId ?? (isPolygon(token.chainId) ? item.itemId : null),
        tokenId: token.tokenId,
        issuedId: token.issuedId ?? item.issuedId,
        category: token.category || item.category,
        rarity: token.rarity ?? item.rarity,
        network: token.network,
        chainId: token.chainId,
        thumbnail: token.image || item.thumbnail,
        urn: token.urn ?? item.urn,
        seller: token.owner,
        tradeId: tokenResale?.tradeId ?? token.tradeId ?? undefined,
        listingType: "secondary",
        manaWei: tokenResale?.manaWei ?? token.orderPriceWei ?? null,
        priceCredits: 0,
        onSale: token.isOnSale || !!tokenResale,
        available: undefined,
      };
    } else if (tokenResale) {
      item = {
        ...item,
        id: tokenResale.id,
        name: tokenResale.name || item.name,
        contractAddress: tokenResale.contractAddress,
        itemId: tokenResale.itemId ?? (isPolygon(tokenResale.chainId) ? item.itemId : null),
        tokenId: routeTokenId!,
        issuedId: tokenResale.issuedId ?? item.issuedId,
        category: tokenResale.category || item.category,
        rarity: tokenResale.rarity ?? item.rarity,
        network: tokenResale.network,
        chainId: tokenResale.chainId,
        thumbnail: tokenResale.thumbnail || item.thumbnail,
        urn: tokenResale.urn ?? item.urn,
        seller: tokenResale.seller,
        tradeId: tokenResale.tradeId,
        listingType: "secondary",
        manaWei: tokenResale.manaWei,
        priceCredits: 0,
        onSale: true,
        available: undefined,
      };
    }
    if (shownMeta) {
      item = {
        ...item,
        name: item.name || shownMeta.name || "",
        thumbnail: item.thumbnail || shownMeta.thumbnail || "",
        isSmart: shownMeta.isSmart || item.isSmart,
        urn: item.urn ?? shownMeta.urn ?? undefined,
        wearableCategory: item.wearableCategory ?? shownMeta.wearableCategory ?? undefined,
        gender: item.gender ?? shownMeta.gender,
        creator: item.creator || shownMeta.creator || "",
        rarity: item.rarity !== "common" ? item.rarity : (shownMeta.rarity ?? item.rarity),
        category: shownMeta.category && item.category === "wearable" && !item.name ? shownMeta.category : item.category,
        // The chain is the shown listing's or token's own; the metadata's only fills in for a page with neither.
        chainId: shownRow ? item.chainId : (shownMeta.chainId ?? item.chainId),
        network: shownRow ? item.network : (shownMeta.network ?? item.network),
        available: isTokenRoute ? undefined : (item.available ?? shownMeta.available ?? undefined),
      };
    }
    if (!item.creator && collectionQ.data?.creator) item = { ...item, creator: collectionQ.data.creator };
    if (!item.name && held) item = { ...item, name: held.name, thumbnail: item.thumbnail || held.thumbnail };
    return item;
  }, [held, seed, stubSeed, passedItem, shownRow, listing, token, tokenResale, shownMeta, collectionQ.data, routeItemId, routeTokenId, isTokenRoute]);
  named.current = { name: current.name, thumbnail: current.thumbnail };

  // What a purchase here buys: the shown listing's or token's own asset (lib/purchaseIdentity). The offer, the cart line,
  // the cart's re-check and the purchase it settles all use it; rows that disagree refuse the sale.
  // A published token order is independently actionable. A different trade invalidates any open review.
  const needsResale = !!resaleKey && !token?.legacyOrder && (!!resaleQ.error || (!token && resaleQ.isFetching));
  const purchase = useMemo(
    () => needsResale ? { kind: "pending" as const } : purchaseIdentity({ contractAddress, itemId: isTokenRoute ? null : routeItemId, tokenId: routeTokenId }, { listing, token, tokenResale }),
    [contractAddress, isTokenRoute, routeItemId, routeTokenId, listing, token, tokenResale, needsResale],
  );
  const asset: AssetId | null = purchase.kind === "ready" ? purchase.asset : null;
  // While no row names the purchase, the reads that would: still out (the panel waits), settled with no row (nothing to
  // sell), or failed (the panel's failed state, whose retry reads them again).
  const identityReads = isTokenRoute ? [tokenQ, ...(marketplace ? [resaleQ] : [])] : [listingQ];
  // A token read out again over a cached empty answer is still reading.
  const identityReading = (needsResale && resaleQ.isFetching) || identityReads.some((q) => q.isLoading) || (isTokenRoute && !token && tokenQ.isFetching);
  const identityFailed = !identityReading && identityReads.some((q) => !!q.error);
  const unidentified = purchase.kind === "pending" && !identityReading && !identityFailed;
  // Meanwhile the panel shows those reads' state whatever the sale flag says (a direct link has no card to say it).
  const awaitingIdentity = purchase.kind === "pending" && (identityReading || identityFailed) && (!isTokenRoute || marketplace);

  // The creator's own item: what they do with it takes the place of buying it. Another person's resale of it is still theirs to buy.
  const ownItem = !isTokenRoute && !!account && !!routeItemId && sameAddress(current.creator, account) && isPolygon(current.chainId);
  const ownSale = ownItem && !isResale(current);
  const showsOwnActions = !!held || (ownItem && !wallet.resolving && !awaitingIdentity && purchase.kind !== "conflict");

  const legacyOrder = isTokenRoute && !tokenResale?.tradeId ? (token?.legacyOrder ?? null) : null;
  const listingRef: CartListingRef = useMemo(
    () => ({
      ...(current.tradeId ? { tradeId: current.tradeId } : {}),
      ...(current.acquisition ? { acquisition: current.acquisition } : {}),
      ...(legacyOrder ? { orderId: legacyOrder.id } : {}),
    }),
    [current.tradeId, current.acquisition, legacyOrder],
  );
  // A token's sale is always a resale (or a LAND order): the Marketplace's, so without it the token is not for sale here.
  // On an Ethereum item's page an email account, or one nobody knows how it signed in, looks through the copies on sale and
  // buys none: each copy's own page decides. By the row's own network, whatever the listing read answered.
  const browsesOnly = !isTokenRoute && mayBeEmail && isEthereum(current.chainId);
  const forSale = (isTokenRoute ? marketplace && !!current.onSale : isListingForSale(current) && (!isResale(current) || (marketplace && !browsesOnly))) && !unidentified && !reported;
  // A token on sale on Ethereum is on sale for an email account that can't send there too: the page shows its price, and
  // no Buy (PaymentPanel); one nobody knows how it signed in is asked to sign in again.
  const priceOnly = mayBeEmail && isTokenRoute && marketplacePublic && soldOnEthereum && !buysOnEthereum && !!current.onSale && !unidentified && !reported;
  const priced = forSale || priceOnly;
  const queries: OfferQuery[] = useMemo(
    () => (asset && priced && !ownSale ? [{ key: offerQueryKey(asset, listingRef), asset, listing: listingRef }] : []),
    [asset, priced, ownSale, listingRef],
  );
  const offers = useOffers(queries, session, wallet.revision);
  const services = useShopServices();
  const offer = queries[0] ? (offers.offers[queries[0].key] ?? null) : null;

  const creditsQ = useShopQuery(account && session.kind !== "signedOut" ? ["credits-balance", account] : null, (signal) => shopClient().credits.balance(account!, { signal }), { staleMs: 30_000 });
  const creditsBalance = creditsQ.data ? balanceCents(creditsQ.data) : null;
  const manaChain = (offer ? offerSettlementKey(offer, "mana")?.chainId : null) ?? current.chainId;
  // The checkout's own read (one key, one cache): Buy now's dialog and the cart then show it without asking again.
  // A web2 account's too: one that holds MANA is offered it (offersMana).
  const manaQ = useManaBalance(session.kind !== "signedOut" ? account : null, manaChain);
  // What decides whether MANA is shown, as in the checkout (with the relay off a web2 account is shown none).
  const manaBalance = shownManaBalance(session, manaQ.data, manaRelayed(services.gasless));

  const urnForTraits = shownMeta?.urn ?? current.urn ?? (isPolygon(current.chainId) ? itemUrn(current) : null);
  const vrmQ = useShopQuery(urnForTraits && current.category === "wearable" ? ["item-vrm", urnForTraits] : null, () => fetchVrmExportBlocked(urnForTraits!), { staleMs: 30 * 60_000 });
  // The same entity the VRM flag reads, so the slots it hides cost no request of their own.
  const hidesQ = useShopQuery(urnForTraits && current.category === "wearable" ? ["item-hides", urnForTraits] : null, () => fetchItemHides(urnForTraits!), { staleMs: 30 * 60_000 });
  const videoQ = useShopQuery(current.isSmart && detailItemId ? ["item-video", contractAddress, detailItemId] : null, (signal) => fetchItemVideoUrl(contractAddress, detailItemId!, signal), { staleMs: 30 * 60_000 });
  const permissionsQ = useShopQuery(current.isSmart && urnForTraits ? ["item-permissions", urnForTraits] : null, (signal) => fetchSmartWearableRequiredPermissions(urnForTraits!, signal), { staleMs: 30 * 60_000 });

  // The anchor: the network and catalogue item ID of what the page shows, from the row that names it (lib/railIdentity).
  // Ethereum and Polygon contracts can share an address, so the rail reads and leaves out this network's item only.
  const { network: railNetwork, itemId: railItemId } = useMemo(
    () =>
      railIdentity({
        routeItemId,
        routeTokenId,
        shown: isTokenRoute ? [token, tokenResale] : [listing],
        passed: passedItem,
        // Read by the item ID a token ID shifts to, which an Ethereum token's isn't.
        meta: isTokenRoute ? null : meta,
      }),
    [routeItemId, routeTokenId, isTokenRoute, token, tokenResale, listing, passedItem, meta],
  );
  const railAnchor = useMemo(
    () => ({ id: current.id, contractAddress, itemId: railItemId, tokenId: routeTokenId ?? undefined, network: railNetwork }),
    [current.id, contractAddress, railItemId, routeTokenId, railNetwork],
  );
  const collectionItemsQ = useShopQuery(validContract ? ["rail-collection", contractAddress] : null, (signal) => fetchCollectionItems(contractAddress, { first: 20 }, shopReads(signal)), { staleMs: 60_000 });
  const siblingsSettled = !!collectionItemsQ.data || !!collectionItemsQ.error;
  const collectionCount = useMemo(() => mergeSuggestions({ collection: collectionItemsQ.data?.items ?? [] }, railAnchor).items.length, [collectionItemsQ.data, railAnchor]);
  const needsPadding = siblingsSettled && collectionCount < SUGGESTIONS_TARGET;
  const railCreator = current.creator || null;
  // A collection known to be too small, itself left out, needs the creator's items whatever its own read brings: both at
  // once. 0 is a size the server didn't give.
  const collectionSize = collectionQ.data?.itemCount ?? 0;
  const smallCollection = collectionSize > 0 && collectionSize - 1 < SUGGESTIONS_TARGET;
  const creatorItemsQ = useShopQuery((needsPadding || (smallCollection && !siblingsSettled)) && railCreator ? ["rail-creator", railCreator.toLowerCase()] : null, (signal) => fetchCatalogItems({ creator: railCreator!, isOnSale: true, first: 30 }, shopReads(signal)), { staleMs: 5 * 60_000 });
  const creatorSettled = !railCreator || !!creatorItemsQ.data || !!creatorItemsQ.error;
  const withCreatorCount = useMemo(
    () => mergeSuggestions({ collection: collectionItemsQ.data?.items ?? [], creator: creatorItemsQ.data?.items ?? [] }, railAnchor).items.length,
    [collectionItemsQ.data, creatorItemsQ.data, railAnchor],
  );
  const relatedQ = useShopQuery(
    // It waits for a row that names the network and the item: the page's placeholder names neither.
    needsPadding && creatorSettled && withCreatorCount < SUGGESTIONS_TARGET && validContract && railItemId && railNetwork
      ? ["rail-related", contractAddress, railItemId, railNetwork, SUGGESTIONS_TARGET, listingScope]
      : null,
    // A resale card is the Marketplace's: without it the rail suggests primary sales only.
    (signal) => fetchRelatedItems(contractAddress, railItemId!, { first: SUGGESTIONS_TARGET, listingType: listingTypeFor(marketplace), network: railNetwork }, shopReads(signal)),
    { staleMs: 60_000 },
  );
  const rail = useMemo(
    // The collection's items come first, so the creator's wait for them rather than move down.
    () => mergeSuggestions({ collection: collectionItemsQ.data?.items ?? [], creator: siblingsSettled ? (creatorItemsQ.data?.items ?? []) : [], related: relatedQ.data ?? [] }, railAnchor),
    [collectionItemsQ.data, siblingsSettled, creatorItemsQ.data, relatedQ.data, railAnchor],
  );

  // Figma pdp-buy-section, type=not-on-sale: three of the related items that are on sale, and the rail's View all.
  const similar = useMemo(
    () =>
      rail.items
        .filter((item) => item.priceCredits > 0 && item.available !== 0)
        .flatMap((item) => {
          const to = detailRouteFor(item);
          return to ? [{ item, to }] : [];
        })
        .slice(0, 3),
    [rail.items],
  );
  // Figma pdp-buy-section, type=secondary: with no creator's sale left (the item page's listing prefers one), its offer is
  // the cheapest resale, MANA only; it reaches whoever sees resales, signed-out visitors included.
  const openResales = () => openActivity("listings");
  const openActivity = (tab: ActivityTab) => {
    setActivityTab(tab);
    requestAnimationFrame(() => {
      const list = document.getElementById("shop-resales");
      if (!list) return;
      // Land the list under the Shop's pinned bars (the site's nav and the Shop's tools row) and the holiday band that hangs
      // from them, not behind them as a plain scrollIntoView would.
      const pinned = document.querySelector(".cs__tools")?.getBoundingClientRect().bottom ?? 0;
      // A visitor who asks for reduced motion lands on it at once.
      const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.scrollTo({ top: list.getBoundingClientRect().top + window.scrollY - pinned - RESALES_SCROLL_GAP, behavior: reduced ? "auto" : "smooth" });
    });
  };
  const resaleOffer = !isTokenRoute && isResale(current) ? { soldOut: shownMeta?.available === 0, onViewAll: openResales } : null;
  // The rail shows items on sale, so its View all opens the same list filtered to what's on sale.
  const similarAllBase = rail.isCollectionOnly ? `${SHOP_BASE}/collection/${contractAddress}` : categoryHref(current);
  const similarAllTo = similarAllBase ? `${similarAllBase}${similarAllBase.includes("?") ? "&" : "?"}status=on_sale` : undefined;

  const excludedItemId = detailItemId ?? pageItemId;
  const personalExclude = useMemo(() => (excludedItemId ? [`${contractAddress}-${excludedItemId}`] : undefined), [contractAddress, excludedItemId]);
  const cardInput = cartInputFor(current, "item_detail");
  const nextContract = cardInput?.asset.contract;
  const nextItemId = cardInput?.asset.token.kind === "item" ? cardInput.asset.token.itemId : null;
  const nextCartItem = useMemo(() => (forSale && nextContract && nextItemId ? { contractAddress: nextContract, itemId: nextItemId } : null), [forSale, nextContract, nextItemId]);
  const personal = useSuggestedForYou(SUGGESTED_RAIL_SIZE, { exclude: personalExclude, show: PERSONAL_RAIL_SIZE, nextCartItem });
  const personalHidden = suggestedHiddenReason({
    enabled: personal.enabled,
    hasSignal: personal.hasSignal,
    isLoading: personal.isLoading,
    isError: personal.isError,
    personalized: personal.result?.personalized,
    rowCount: personal.result?.data?.length ?? 0,
  });

  const cartLines = useCart((s) => s.lines);
  const cartInput = cardInput && asset ? { ...cardInput, asset, listing: listingRef } : null;
  // What a purchase dialog opens on, and is held to: the asset and the listing the buyer reviewed. Once the page moves
  // to another asset or listing, an open dialog asks for review again instead of buying (a payment it already sent
  // keeps being tracked).
  const reviewKey = purchaseReviewKey(asset, { ...listingRef, manaWei: current.manaWei ?? null, orderPrice: legacyOrder?.price ?? null });
  // Buy now's line as the page has it now, with the offer the buyer sees.
  const liveBuyLine = cartInput ? { ...cartInput, seen: offer ?? null } : null;
  const cartLine = cartInput ? cartLines.find((l) => sameAsset(l.asset, cartInput.asset) && (l.listing.tradeId ?? "") === (cartInput.listing.tradeId ?? "")) : undefined;
  const stockCap = isTokenRoute ? 1 : typeof current.available === "number" ? current.available : Infinity;
  const atStockCap = !!cartLine && cartLine.quantity >= stockCap;

  const saleActive = useSaleActive({ priceCredits: current.priceCredits, compareAtCredits: current.compareAtCredits, saleEndsAt: current.saleEndsAt });
  const [rarityAnchor, setRarityAnchor] = useState<HTMLElement | null>(null);
  // The offer dialog opened in place from the Offers tab (below).
  const [offering, setOffering] = useState(false);
  const [availabilityAnchor, setAvailabilityAnchor] = useState<HTMLSpanElement | null>(null);
  const buttonsNoteId = useId();
  // The activity's tab (Figma pdp-activity): Listings unless the visitor picks another; the page's resale links open it.
  const [activityTab, setActivityTab] = useState<ActivityTab>("listings");
  // Each purchase dialog keeps what it opened on (`reviewed`, the page's `reviewKey` then): see `reviewKey`.
  // An email account sells, re-prices and takes down its own Polygon wearable or emote here while the web Shop lets it
  // (`dapps-shop-email-trading`), and accepts offers on it, and on its token on Ethereum; the links of the token's other
  // Marketplace pages stay a web3 wallet's.
  // With its signer gone it sees the same, and so does a wallet account with no wallet here: each dialog says what to do
  // first (market/signerAway.ts).
  const tradesNow = useTradesOnEthereum(isTokenRoute ? current : null);
  const tradesLater = useTradesAfterSignIn(isTokenRoute ? current : null);
  const tradesOnEthereum = tradesNow || tradesLater;
  const emailTrades = useEmailTrading(isTokenRoute ? { chainId: current.chainId, category: current.category } : null) === "on";
  // Each belongs to who opened it: another sign-in, from another tab say, never sees it (lib/reviewer.ts).
  const reviewer = useReviewer();
  const [buyingOrder, setBuyingOrder] = useState<{ openedBy: string; order: LegacyOrderRef; quoted: ManaWei | null; reviewed: string | null } | null>(null);
  // A resale signed on Ethereum, bought from the wallet in its own dialog, as LAND's is.
  const [buyingTrade, setBuyingTrade] = useState<{ openedBy: string; tradeId: string; tokenId: string; quoted: ManaWei; reviewed: string | null } | null>(null);
  const walletReview = buyingOrder ?? buyingTrade;
  // An order that went out (confirmed, or still confirming) has the page read again once its dialog closes, or the page
  // unmounts, not while it shows: the read drops the token until it answers, and would take the dialog with it.
  const { arm: readOrderAgainOnClose, fire: readIfOrdered } = useReadOnClose(invalidateShopQueries);
  const closeOrderBuy = () => {
    setBuyingOrder(null);
    setBuyingTrade(null);
    readIfOrdered();
  };
  const orderQuote = offer ? offerQuote(offer, "mana") : null;
  // The token an email account buys here, as the page prices it: its classic order, or the trade the node quoted.
  const ethereumPrice = orderQuote?.method === "mana" ? orderQuote.amount : null;
  // The order's own price is what is paid; the page shows the node's quote for it. One that can't be read sells nothing.
  const ethereumPays = legacyOrder ? parseManaWei(legacyOrder.price) : ethereumPrice;
  // It would buy it here once it signs in again: an email account whose signer is gone, with the price and the listing its
  // purchase needs already read; or one nobody knows how it signed in.
  const signsInFirst =
    priceOnly &&
    (wallet.signInUnknown || (sendsLater && onPage?.chainId === landChainId() && ethereumPrice !== null && ethereumPays !== null && (!!legacyOrder || !!listingRef.tradeId)));
  // An offer its owner already accepted, and may still go through: it is followed on the offers' page, whatever stops the others.
  const accepting = useAcceptingOffer(tokenKey({ chainId: current.chainId, contractAddress, tokenId: routeTokenId ?? "" }));
  const isName = isTokenRoute && current.category === "ens";
  const nameItem = { name: `${current.name}.dcl.eth`, kind: "NAME", image: current.thumbnail };
  // A web3 account, also with its wallet not here.
  const byWallet = marketplaceWeb3 || (marketplacePublic && signerAway === "web3");
  // A used NAME comes with its ENS record in somebody else's hands until its owner takes it over.
  const takesRecord = isName && nameRegistrarOn(current.chainId, contractAddress) !== null && !!owned && (byWallet || (marketplacePublic && byEmail && current.chainId === landChainId()));
  const { record: ensRecord } = useNameRecord(takesRecord ? { chainId: current.chainId, contractAddress, tokenId: routeTokenId! } : null, account ?? null);
  const [takingRecord, setTakingRecord] = useState<TakeRecordOpener | null>(null);
  const walletAccount = useWalletAccount();
  const onEthereum = useEthereumPay({
    reported,
    // LAND's own page (LandBranch) follows its purchases.
    token: isTokenRoute && !tokenIsLand && tokenQ.data && routeTokenId ? { chainId: tokenQ.data.chainId, contractAddress, tokenId: routeTokenId } : null,
    listing:
      buysOnEthereum && forSale && routeTokenId && ethereumPrice !== null && ethereumPays !== null && (legacyOrder || listingRef.tradeId)
        ? {
            tradeId: legacyOrder ? null : (listingRef.tradeId ?? null),
            chainId: current.chainId,
            contractAddress,
            tokenId: routeTokenId,
            orderId: legacyOrder?.id ?? null,
            price: ethereumPays,
            quoted: ethereumPrice,
            marketplaceAddress: legacyOrder?.marketplaceAddress,
          }
        : null,
    manaQuote: legacyOrder ? null : ethereumPrice,
    subject: isName ? "This NAME" : "This item",
    item: isName ? nameItem : {
      // The copy being bought, as the page's heading names it: no wallet window says which one.
      name: current.issuedId ? `${current.name} #${current.issuedId}` : current.name,
      kind: current.category === "emote" ? "Emote" : "Wearable",
      image: current.thumbnail,
      rarity: knownRarity(current.rarity),
    },
    onRead: invalidateShopQueries,
    onMyItems: () => navigate(myItemsRouteFor([current.category])),
  });
  // Buy now's dialog (upstream's BuyModal); `resume` when the page is back from the credits top-up it started. The query
  // alone opens nothing: only this tab's record of the purchase this account confirmed does (credits/returns.ts).
  // Its line and offer are kept from when it opened (`line`), or, back from a top-up, from when the page first has them.
  // Back from a top-up it opens on the line the buyer confirmed before leaving (`reviewedLineId`), kept after the resume
  // itself is used.
  const [buyNow, setBuyNow] = useState<{ resume: Pick<BuyNowReturn, "account" | "lineId" | "credits"> | null; line?: CartAddInput; reviewed?: string | null; reviewedLineId?: string } | null>(null);
  const redraw = useRedraw();
  // A LAND's page reads its own.
  useReadAgain(account ?? null, landPage ? [] : [tokenRead, ownedRead, resaleRead, listingRead, ownedCountRead], !!buyNow || !!walletReview, redraw);
  // A purchase changes the item's stock and the copies the buyer owns, and a token bought is no longer for sale: the page
  // reads them again once the dialog is gone.
  const closeBuyNow = () => {
    setBuyNow(null);
    readIfOrdered();
  };
  useEffect(() => {
    const search = new URLSearchParams(location.search);
    if (search.get("buy") !== "resume" || session.kind === "signedOut" || !account) return;
    search.delete("buy");
    const rest = search.toString();
    navigate({ pathname: location.pathname, search: rest ? `?${rest}` : "" }, { replace: true, state: location.state });
    // The credits page names the order it credited: only that order's top-up may finish the purchase.
    const order = (location.state as { topUpOrder?: unknown } | null)?.topUpOrder;
    const handoff = takeBuyNowReturn(location.pathname, account, typeof order === "string" ? order : null);
    if (handoff) setBuyNow({ resume: { account: handoff.account, lineId: handoff.lineId, credits: handoff.credits }, reviewedLineId: handoff.lineId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search, session.kind, account]);
  // A LAND token's page is LandBranch: fetch it with the token. Signed in, a buy click opens a dialog over the page:
  // fetch the dialogs once the browser is idle, so the click does not wait for their code.
  const landToken = isTokenRoute && !!landCategoryOf(contractAddress);
  useEffect(() => {
    if (landToken) void LandBranch.preload();
  }, [landToken]);
  const buysOverPage = buysInPlace && session.kind !== "signedOut";
  useEffect(() => {
    if (!buysOverPage) return;
    const preload = () => {
      void BuyModal.preload();
      if (isTokenRoute) {
        void LegacyOrderBuy.preload();
        void SignedResaleBuy.preload();
      }
    };
    const w = window as IdleWindow;
    if (w.requestIdleCallback) {
      const handle = w.requestIdleCallback(preload, { timeout: 3000 });
      return () => w.cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(preload, 1000);
    return () => window.clearTimeout(timer);
  }, [buysOverPage, isTokenRoute]);
  const viewed = useRef<string | null>(null);
  useEffect(() => {
    if (!current.name || viewed.current === current.id) return;
    viewed.current = current.id;
    recordViewed(current);
  }, [current]);
  // Sent once per page, after the reads that decide whether it is on sale.
  const viewReported = useRef(false);
  const saleReading = isTokenRoute ? identityReading : listingQ.isLoading;
  useEffect(() => {
    if (viewReported.current || !current.name || saleReading) return;
    viewReported.current = true;
    void reportItemViewed({
      contract: contractAddress,
      ...(current.itemId ? { itemId: current.itemId } : {}),
      ...(current.tokenId ? { tokenId: current.tokenId } : {}),
      ...(current.tradeId ? { tradeId: current.tradeId } : {}),
      priceCredits: current.priceCredits,
      ...(current.category ? { category: current.category } : {}),
      ...(current.rarity ? { rarity: current.rarity } : {}),
      isSmart: current.isSmart,
      forSale,
      isPrimary: !isTokenRoute && !isResale(current),
    });
  }, [current, saleReading, forSale, contractAddress, isTokenRoute]);

  // The identifying read's failure comes first until it succeeds: metadata that answered (even empty) can't establish the
  // item is gone while the listing couldn't be read. Nor can an empty listing while the metadata, which alone would name
  // the item then, couldn't. A token with no row of its own may still be named by its resale.
  const identityError = isTokenRoute ? (tokenQ.error ?? (current.name || identityReading ? null : identityReads.find((q) => q.error)?.error) ?? null) : (listingQ.error ?? (current.name || listingQ.isLoading ? null : metaQ.error) ?? null);
  const unavailable = indexUnavailable(identityError) ?? indexUnavailable(listingQ.error);
  // With no row of its own, a token may still be named by its resale, which is read once the Marketplace's access is known.
  const stillResolving = (isTokenRoute ? identityReading || minted?.standing === "unchecked" || (tokenSettledEmpty && marketplaceAccess === "pending") : listingQ.isLoading || metaQ.isLoading) && !current.name;
  // Bought here a while ago, and nobody could say whether it is still theirs. Asked again, it is said until somebody can.
  const [askedAgain, setAskedAgain] = useState<string | null>(null);
  const unsaid = minted?.standing === "unchecked" && (minted.late || askedAgain === minted.id) ? minted : null;
  const unread = !!identityError || (!!unsaid && !identityReading);
  const retryIdentity = () => {
    if (!isTokenRoute) return void (listingQ.refetch(), metaQ.refetch());
    identityReads.filter((q) => q.error).forEach((q) => q.refetch());
    if (!unsaid) return;
    setAskedAgain(unsaid.id);
    lookAgain();
  };
  const notFound = !validContract || (!current.name && !stillResolving && !unread);
  useSeo({ title: notFound ? t("itemDetail.notAvailableTitle") : current.name || null });

  const onEthereumNow = isEthereum(current.chainId);
  // Figma pdp-buy-section, type=type8. An item on Ethereum takes no offers of its own: the button leads to its owners, each
  // the way to a copy's page, where its offer is made.
  const picksCopy = !isTokenRoute && onEthereumNow;
  // Signed out, an offer asks to sign in first: what the account can offer with isn't known until then.
  // An email account offers on Ethereum only where it can send there itself; elsewhere it isn't shown the offer, as on LAND.
  const takesOffers = marketplace && (session.kind !== "web2" || !onEthereumNow || sendsOnEthereum);
  // Its owners are who takes one: with none but the viewer, or until they are read, there is no copy to offer on.
  const copies = ownersPage(contractAddress, saleItemId ?? "");
  const ownersQ = useShopQuery(picksCopy && takesOffers && marketplacePublic && validContract && saleItemId ? copies.key : null, copies.read, { staleMs: 60_000 });

  if (notFound) {
    return (
      <div className="shop-page" data-testid="item-not-found">
        <EmptyState
          appearance="shop"
          titleAs="h2"
          icon={<Icon name="cart" size={44} />}
          title={t("itemDetail.notAvailableTitle")}
          subtitle={t("itemDetail.notAvailableBody")}
          actions={<Button size="md" onClick={() => navigate(`${SHOP_BASE}/items`)}>{t("notFound.cta")}</Button>}
        />
      </div>
    );
  }
  if (unread && !current.name) {
    return (
      <div className="shop-pdp-error" data-testid="item-error">
        {unavailable ? (
          <IndexNotice freshness={unavailable} what={t("itemDetail.itemFallback")} onRetry={retryIdentity} />
        ) : (
          <Alert tone="error" actions={<Button variant="secondary" size="sm" onClick={retryIdentity}>{t("loadMore.retry")}</Button>}>
            {t("itemDetail.loadError")}
          </Alert>
        )}
      </div>
    );
  }

  const rarity = current.rarity || "common";
  const gender = genderLabel(current.gender);
  const catIco = slotIcon(current);
  const genderIco = genderIcon(current.gender);
  const itemHref = isTokenRoute ? tokenRoute(contractAddress, routeTokenId!) : itemRoute(contractAddress, pageItemId ?? "");
  const eligibility = cardEligibility(current, session);
  const listingPrice = eligibility
    ? {
        eligibility,
        credits: eligibility.allowed.includes("credits") && current.priceCredits > 0 ? current.priceCredits : null,
        mana: parseManaWei(current.manaWei ?? null),
        chainId: current.chainId,
      }
    : null;
  const showCompareAt = saleActive && !!eligibility?.allowed.includes("credits") && current.compareAtCredits != null;
  // Signed in, an item Credits can pay for is bought over the page, as upstream's, in every host today (the Explorer's
  // native shop included, as upstream's web view). A host that installs its own purchase flow (ShopPurchaseProvider, none
  // does yet) would keep the payment choice on the page. The page offers no split of Credits
  // and MANA (Buy now's dialog does): MANA chosen on the page goes to the launcher as MANA, priced in full.
  const inPlace = buysInPlace && session.kind !== "signedOut" && !!cartInput && !!eligibility?.allowed.includes("credits");
  const supply = isTokenRoute ? null : (current.available ?? null);
  // A resale is a reseller's copy, not the creator's stock: the creator selling out (Figma type=secondary's "Sold out")
  // leaves the resale on sale.
  const outOfStock = !isTokenRoute && supply === 0 && !isResale(current);
  // Figma pdp-buy-section, type=offer: the sale is drawn in the buy section's price row (PaymentPanel), the coupon's
  // scale only when the coupon runs out before the stock.
  const sale = showCompareAt
    ? {
        was: current.compareAtCredits!,
        until: current.saleEndsAt,
        offerStock: offerStockShown(current.coupon?.checks?.uses ? { used: current.coupon.used, uses: Number(current.coupon.checks.uses) } : null, supply),
        unitsLeft: saleUnitsHint(current.saleUnitsLeft),
      }
    : null;
  const owns = isTokenRoute && !!owned;
  // The owner's own listing price (Figma owner-remove), read from the listing whatever the owner may pay with.
  const ownListingMana = owns && owned?.isOnSale ? parseManaWei(current.manaWei ?? null) : null;
  // An owner transfers on Polygon through the relay whatever the account, on Ethereum from a web3 wallet or, with the
  // switch, from an email account's own address; selling and editing are a web3 wallet's, and an email account's where it
  // may trade (`emailTrades`).
  const transfersByEmail = byEmail && current.chainId === landChainId() && isSendable(contractAddress, current.chainId);
  const canTransfer = byWallet || (marketplacePublic && (transfersByEmail || relayedTransfer({ chainId: current.chainId, category: current.category })));
  const canReprice = !reported && (byWallet || emailTrades);
  // On Ethereum an email account takes its listing down and lists it again: each is a step of its own there.
  const canSell = !reported && (canReprice || tradesOnEthereum);
  // On Ethereum an email account takes its listing down from its own address (RemoveEthereumListing), a NAME's too: no buyer's
  // reclaim is involved.
  const canRemove = byWallet || emailTrades || (byEmail && current.chainId === landChainId());
  const ownerActions = owned?.isOnSale ? marketplacePublic : canTransfer || canSell;
  const ownedCount = ownedCountQ.data ?? 0;
  const description = shownMeta?.description ?? "";
  const utility = shownMeta?.utility ?? null;
  const network = current.chainId === 1 || current.chainId === 11_155_111 ? "ethereum" : "polygon";
  const params2 = { contractAddress, tokenId: routeTokenId ?? "" };

  const onBuy = (method: PaymentMethod) => {
    // One at a time: a purchase another sign-in sent from here is followed to its end first (lib/reviewer.ts).
    if (!cartInput || walletReview || browsesOnly) return;
    if (legacyOrder && method === "mana" && offer && offerSettlementKey(offer, "mana")?.call.kind === "one") {
      setBuyingOrder({ openedBy: reviewer, order: legacyOrder, quoted: orderQuote?.method === "mana" ? orderQuote.amount : null, reviewed: reviewKey });
      return;
    }
    // A signed resale is bought here, never through the cart: on Polygon over the page as Buy now is, relayed; on Ethereum
    // from the wallet, whose network and MANA there its own dialog reads.
    const { token } = cartInput.asset;
    if (buysInPlace && method === "mana" && token.kind === "token" && listingRef.tradeId && liveBuyLine) {
      if (isPolygon(current.chainId)) setBuyNow({ resume: null, line: liveBuyLine, reviewed: reviewKey });
      else if (orderQuote?.method === "mana") setBuyingTrade({ openedBy: reviewer, tradeId: listingRef.tradeId, tokenId: token.tokenId, quoted: orderQuote.amount, reviewed: reviewKey });
      return;
    }
    launch({ line: cartInput, method, offer }, (to) => navigate(to));
  };
  const onAddToCart = (method: PaymentMethod | null) => {
    if (!cartInput) return;
    launch({ line: cartInput, method, offer, intent: "add" }, (to) => navigate(to));
  };

  // The item a favorite names: the page's own item (a token's from its row, never an Ethereum v1 ID's decoding).
  const favItemId = detailItemId && current.name && !["parcel", "estate"].includes(current.category) ? detailItemId : null;
  const hasResales = listings.total > 0;
  const isLand = current.category === "parcel" || current.category === "estate";
  const canBuyResale = marketplace && !!pageItemId && !isLand;
  // The activity reads the item its listings are read under (saleItemId): on a token page that is the token row's item,
  // never the token ID's collections-v2 decoding, which names another item for an Ethereum collections-v1 token. A token
  // page whose item can't be named (no item on its row, or a token read that failed) has no item activity to read.
  const activityItemId = saleItemId;
  // The activity is anyone's (its Owners tab); its Listings and Offers only for who sees resales (`marketplace`).
  const showActivity = marketplacePublic && validContract && !isLand && !!activityItemId;
  // Only the whole book can say that the viewer is the only seller.
  const readsResales = canBuyResale && !hasResales && !listings.loaded && !listings.failed;
  const offersResale = canBuyResale && hasResales;
  const onlyOwnResales = offersResale && sameAddress(listings.soleSeller, account);
  const bidHref = isTokenRoute ? shopPath("tokenBid", params2) : shopPath("itemBid", { contractAddress, itemId: pageItemId ?? "" });
  // The offer dialog opens in place from the Offers tab, on a token or on an item of a Polygon collection (an item's
  // offers are only taken there); otherwise Make an offer follows bidHref, whose route says why.
  const offerOn = isTokenRoute ? { tokenId: routeTokenId! } : pageItemId && isPolygon(current.chainId as ChainId) ? { itemId: pageItemId } : null;
  const openOffer = offerOn && takesOffers && !reported ? (session.kind === "signedOut" ? wallet.host?.onSignIn : () => setOffering(true)) : undefined;
  const holders = ownersQ.data;
  const countingOwn = !!account && ownedCountQ.data === undefined;
  // Owners that can't be read may well be someone: the button leads to their tab, which says so and reads them again.
  const othersOwn = holders
    ? holders.data.some((o) => !sameAddress(o.ownerId, account)) || (!countingOwn && holders.total > Math.max(holders.data.length, ownedCount))
    : !!ownersQ.error;
  const hasTaker = picksCopy ? othersOwn : !!openOffer;
  const makeOffer =
    showActivity && takesOffers && !owns && !ownItem && !reported && hasTaker ? (
      <div className="shop-pdp__make-offer">
        <Button variant="secondary" size="lg" startIcon={<GeneralEdit size={24} aria-hidden="true" />} onClick={() => (picksCopy ? openActivity("owners") : openOffer?.())} data-testid="cta-make-offer">
          {pdpText("itemDetail.makeOffer")}
        </Button>
      </div>
    ) : null;
  // Notify me tells of the creator's sale, and an item on Ethereum has none: there, a copy on resale is what one can buy,
  // so it is the main action, and comes first.
  const notifies = !!pageItemId && !isTokenRoute && !ownItem && network !== "ethereum";
  const isEthereumItem = !isTokenRoute && network === "ethereum";
  const resaleLeads = offersResale && isEthereumItem;
  // It goes above Make offer, so its place is kept: a button that came later would push the other from under the pointer.
  const awaitsResales = readsResales && isEthereumItem;
  // LAND and a NAME are one of a kind, not a copy of an item.
  const isCopy = isTokenRoute && !isLand && !isName;
  // Only an item, and so its copies, has one.
  const hasRarity = !isTokenRoute || isCopy;
  const notForSaleHint = (
    isCopy
      ? ["itemDetail.copyNotForSale"]
      : isEthereumItem
        ? ["itemDetail.noNewCopies", ...(offersResale && !onlyOwnResales ? ["itemDetail.fromOwners"] : [])]
        : ["activity.noListingsLine", ...(notifies ? ["itemDetail.notifyHint"] : [])]
  )
    .map((key) => pdpText(key))
    .join(" ");
  const buyResale = offersResale ? (
    <Button
      variant={resaleLeads ? "primary" : "text"}
      size="lg"
      className="shop-pdp__resale"
      startIcon={<ShopSale size={20} aria-hidden="true" />}
      data-testid="buy-resale"
      aria-controls="shop-resales"
      aria-disabled={onlyOwnResales || undefined}
      aria-describedby={onlyOwnResales ? buttonsNoteId : undefined}
      onClick={openResales}
    >
      {pdpText("itemDetail.buyResale")}
    </Button>
  ) : null;
  /** Whether Notify me or a resale goes under Make offer. */
  const hasLinks = notifies || (!!buyResale && !resaleLeads);
  // What the buttons need said, once and under them all: why there is no copy to buy, and where an offer on Ethereum is made.
  const saysOfButtons = [
    onlyOwnResales && listings.singleCopy != null ? pdpText("itemDetail.ownResales", { count: listings.singleCopy ? 1 : listings.total }) : null,
    makeOffer && picksCopy ? pdpText(onlyOwnResales ? "itemDetail.offerOnOther" : "itemDetail.offerOnCopy") : null,
  ].filter(Boolean);
  const buttonsNote =
    saysOfButtons.length > 0 ? (
      <Alert tone="info" id={buttonsNoteId} data-testid="buttons-note">
        {saysOfButtons.join(" ")}
      </Alert>
    ) : null;
  const reportedNotice = reported ? (
    <Alert tone="warning" data-testid="token-reported">
      {REPORTED_LINE}
    </Alert>
  ) : null;
  const stock = supply !== null && MAX_SUPPLY[rarity.toLowerCase()] ? { supply, max: rarityMax(rarity, supply) } : null;
  const siblings = collectionItemsQ.data?.items ?? [];
  const sibling = detailItemId ? siblings.find((s) => s.itemId === detailItemId && s.chainId === current.chainId) : undefined;
  const traitRows = [current, shownMeta, sibling].filter(Boolean) as Array<Pick<CatalogItem, "emoteLoop" | "emoteHasSound" | "emoteHasProps">>;
  const emoteTraits = {
    emoteLoop: traitRows.find((r) => r.emoteLoop != null)?.emoteLoop,
    emoteHasSound: traitRows.find((r) => r.emoteHasSound !== undefined)?.emoteHasSound,
    emoteHasProps: traitRows.find((r) => r.emoteHasProps !== undefined)?.emoteHasProps,
  };
  // Upstream's collectionPending: the collection badge holds its place while the name is on its way; a settled
  // empty answer shows nothing rather than a hanging shimmer.
  const collectionPending = validContract && !collectionQ.data?.name && collectionQ.isLoading;
  const showCreator = !!current.creator && network !== "ethereum" && (!isTokenRoute || isLand);
  // Who holds the copy, from its own row: a resale's seller names no holder.
  const owner = isTokenRoute && !isLand ? (token?.owner || null) : null;
  const showOwner = isTokenRoute && isLand && !!current.seller;

  return (
    <div className="shop-page shop-detail shop-pdp" data-route={isTokenRoute ? "token" : "item"}>
      <nav className="shop-pdp__crumbs" aria-label={t("itemDetail.breadcrumbAria")}>
        <Link to={`${SHOP_BASE}/items`}>{t("nav.collectibles")}</Link>
        <span aria-hidden>/</span>
        <span aria-current="page">{current.name || t("itemDetail.itemFallback")}</span>
      </nav>

      <div className="shop-detail__main">
        <div className="shop-detail__preview" data-testid="item-preview">
          {current.name ? <ItemPreview item={current} /> : <div aria-busy="true" aria-label={t("itemDetail.previewLoading")} />}
          <div className="shop-detail__preview-actions">
            {videoQ.data ? (
              <a className="shop-pdp__pill" href={videoQ.data} target="_blank" rel="noopener noreferrer" data-testid="play-showcase">
                <Icon name="play" size={18} /> {t("itemDetail.playShowcase")}
              </a>
            ) : null}
          </div>
        </div>

        <div className="shop-detail__info" data-testid="item-info">
          {!current.name ? (
            <div className="shop-pdp__skel" aria-hidden>
              <span className="shop-pdp__skel-title" />
              <div className="shop-pdp__skel-chips">
                <span />
                <span />
                <span />
              </div>
              <span className="shop-pdp__skel-line" />
              <span className="shop-pdp__skel-line" />
              <span className="shop-pdp__skel-line" data-short />
              <hr className="shop-detail__divider" />
              <span className="shop-pdp__skel-price" />
              <span className="shop-pdp__skel-btn" />
            </div>
          ) : (
            <>
              {/* Figma pdp-info: the name and its tags, then the description, the utility and the creator, each a section. */}
              <div className="shop-pdp__about">
                <div className="shop-pdp__intro">
                  <div className="shop-pdp__name">
                    <div className="shop-pdp__head">
                      <h1 className="shop-pdp__title">
                        {current.name}
                        {isTokenRoute && current.issuedId ? ` #${current.issuedId}` : ""}
                      </h1>
                      {favItemId ? <FavoriteButton contractAddress={contractAddress} itemId={favItemId} name={current.name} /> : null}
                    </div>
                  </div>
                  <div className="shop-detail__chips" data-testid="detail-tags">
                    {hasRarity ? (
                      <Tooltip anchor={rarityAnchor} label={rarityTip(rarity, supply)} side="top" keepInViewport maxWidth={240} arrow tipClassName="shop-pdp__tip">
                        {rarityHref(rarity) ? (
                          <Link ref={setRarityAnchor} className="shop-pdp__tag" to={rarityHref(rarity)!} data-testid="detail-rarity-link">
                            <RarityTag rarity={tagRarity(rarity)} label={rarityLabel(rarity)} viewport="responsive" />
                          </Link>
                        ) : (
                          <span ref={setRarityAnchor} className="shop-pdp__tag" tabIndex={0}>
                            <RarityTag rarity={tagRarity(rarity)} label={rarityLabel(rarity)} viewport="responsive" />
                          </span>
                        )}
                      </Tooltip>
                    ) : null}
                    {categoryHref(current) ? (
                      <Link className="shop-pdp__tag" to={categoryHref(current)!} title={t("filter.browseByCategory", { category: categoryLabel(current) })} data-testid="detail-category-link">
                        <ItemTag icon={catIco}>{categoryLabel(current)}</ItemTag>
                      </Link>
                    ) : (
                      <ItemTag icon={catIco}>{categoryLabel(current)}</ItemTag>
                    )}
                    {gender && genderHref(current) ? (
                      <Link className="shop-pdp__tag" to={genderHref(current)!} title={t("itemDetail.browseBodyShape", { bodyShape: gender })} data-testid="detail-gender-link">
                        <ItemTag icon={genderIco}>{gender}</ItemTag>
                      </Link>
                    ) : gender ? (
                      <ItemTag icon={genderIco}>{gender}</ItemTag>
                    ) : null}
                    {current.isSmart ? (
                      <Link className="shop-pdp__tag" to={smartHref()} title={t("filter.browseBySmart")} data-testid="detail-smart">
                        <ItemTag icon="smart">{t("itemDetail.smart")}</ItemTag>
                      </Link>
                    ) : null}
                    {emoteTraits.emoteLoop != null ? (
                      <ItemTag icon={emoteTraits.emoteLoop ? "play-loop" : "play-once"} testId="detail-play-mode">
                        {emoteTraits.emoteLoop ? t("itemDetail.playLoop") : t("itemDetail.playOnce")}
                      </ItemTag>
                    ) : null}
                    {emoteTraits.emoteHasSound ? (
                      <ItemTag icon="sound" testId="detail-sound">
                        {t("itemDetail.emoteSound")}
                      </ItemTag>
                    ) : null}
                    {emoteTraits.emoteHasProps ? (
                      <ItemTag icon="props" testId="detail-props">
                        {t("itemDetail.emoteProps")}
                      </ItemTag>
                    ) : null}
                    {vrmQ.data ? (
                      <Tag
                        variant="item"
                        viewport="responsive"
                        className="shop-pdp__tag-blocked"
                        icon={<Icon name="ban" size={16} />}
                        tabIndex={0}
                        title={t("itemDetail.exportBlockedTooltip")}
                        aria-label={t("itemDetail.exportBlockedTooltip")}
                        data-testid="detail-export-blocked"
                      >
                        {t("itemDetail.exportBlocked")}
                      </Tag>
                    ) : null}
                    {utility ? (
                      <ItemTag icon="utility" testId="detail-utility-chip">
                        {t("itemDetail.utility")}
                      </ItemTag>
                    ) : null}
                  </div>
                </div>

                {description ? (
                  <section className="shop-pdp__section" data-testid="detail-description">
                    <h2 className="shop-detail__label">{t("itemDetail.description")}</h2>
                    <ClampedDescription key={description} text={description} />
                  </section>
                ) : null}
                {utility ? (
                  <section className="shop-pdp__section" data-testid="detail-utility">
                    <h2 className="shop-detail__label">{t("itemDetail.utility")}</h2>
                    <p className="shop-pdp__text">{utility}</p>
                  </section>
                ) : null}
                {permissionsQ.data?.length ? (
                  <ul className="shop-detail__permissions" data-testid="detail-permissions">
                    {permissionsQ.data.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                ) : null}

                {showCreator || collectionQ.data?.name || collectionPending || showOwner || owner ? (
                  <div className="shop-detail__meta" data-testid="detail-meta" data-owner={owner ? "" : undefined}>
                    {showCreator ? <DetailCreator address={current.creator} /> : null}
                    {owner ? <DetailOwner address={owner} /> : null}
                    {collectionQ.data?.name ? (
                      <DetailCollection contractAddress={contractAddress} name={collectionQ.data.name} image={current.thumbnail} rarity={knownRarity(current.rarity)} label={(name) => <>{t("itemDetail.collection")} {name}</>} />
                    ) : collectionPending ? (
                      <ShopBadgeSkeleton testId="collection-loading" />
                    ) : null}
                    {showOwner ? (
                      <div className="shop-pdp__col">
                        <h2 className="shop-detail__label">{t("itemDetail.owner")}</h2>
                        <span className="shop-pdp__owner" data-testid="detail-owner">{shortAddress(current.seller!)}</span>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {hidesQ.data?.length ? (
                  <section className="shop-pdp__section" data-testid="detail-hides">
                    <h2 className="shop-detail__label shop-pdp__hides-label">
                      <GeneralHideUi size={20} aria-hidden="true" />
                      {t("itemDetail.hides")}
                    </h2>
                    <ul className="shop-pdp__hides">
                      {hidesQ.data.map((slot) => (
                        <li key={slot}>
                          <ItemTag icon={slotIcon({ category: "wearable", wearableCategory: slot })}>{slot.replace(/_/g, " ")}</ItemTag>
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}
              </div>

              <hr className="shop-detail__divider" />

              {justBought ? (
                <div className="shop-detail__bought">
                  <BoughtTokenNote />
                </div>
              ) : owns ? (
                // Figma pdp-buy-section, types owner-sale (not listed: transfer it or resell it) and owner-remove (listed:
                // its price, edit it or take it off sale). Its offers are reviewed from the Offers tab. A NAME has a third
                // action, so its sale takes the look of owner-remove's first button and that action the text one.
                <section className="shop-detail__manage" data-testid="manage-actions" aria-label={t("itemDetail.ownToken")}>
                  {reportedNotice}
                  {ensRecord === "open" ? (
                    <Alert tone="warning" actions={<Button size="sm" variant="secondary" onClick={() => account && setTakingRecord({ account, byWallet: walletAccount })} data-testid="owner-take-record">Take over ENS record</Button>}>
                      Another account decides where this NAME points.
                    </Alert>
                  ) : null}
                  {ownerActions ? (
                    owned?.isOnSale ? (
                      <>
                        {ownListingMana ? (
                          <div className="shop-pay__row">
                            <div className="shop-pay__pricecol">
                              <span className="shop-pay__caption">{t("itemDetail.price")}</span>
                              <div className="shop-pay__price" data-testid="owner-price">
                                <ManaAmount wei={ownListingMana} network={isPolygon(current.chainId) ? "polygon" : "ethereum"} size="lg" />
                              </div>
                            </div>
                          </div>
                        ) : null}
                        {canReprice ? (
                          <LinkButton to={shopPath("tokenSell", params2)} variant="secondary" icon={<GeneralEdit size={24} />} testId="owner-edit-price">
                            {pdpText("itemDetail.editPrice")}
                          </LinkButton>
                        ) : null}
                        {canRemove ? (
                          <LinkButton to={shopPath("tokenCancel", params2)} variant="dark" testId="owner-remove">
                            {t("itemDetail.manageCancel")}
                          </LinkButton>
                        ) : null}
                      </>
                    ) : (
                      <>
                        {isName && canSell ? (
                          <LinkButton to={shopPath("tokenSell", params2)} variant="secondary" icon={<ShopSale size={24} />} testId="owner-resell">
                            {t("myStore.putOnSale")}
                          </LinkButton>
                        ) : null}
                        {canTransfer ? (
                          <LinkButton to={shopPath("tokenTransfer", params2)} variant="dark" icon={<GeneralTransfer size={24} />} testId="owner-transfer">
                            {t("itemDetail.manageTransfer")}
                          </LinkButton>
                        ) : null}
                        {canSell && !isName ? (
                          <LinkButton to={shopPath("tokenSell", params2)} variant="text" testId="owner-resell">
                            {pdpText("itemDetail.resell")}
                          </LinkButton>
                        ) : null}
                      </>
                    )
                  ) : isName ? null : (
                    <p>{t("itemDetail.ownToken")}</p>
                  )}
                  {/* With the actions above it, never alone and then moved down by them. */}
                  {isName && publicAccess !== "pending" ? (
                    <Button variant="text" size="lg" className="shop-detail__manage-action" href={CREATOR_HUB_HREF} data-testid="owner-creator-hub">
                      {MANAGE_IN_CREATOR_HUB}
                    </Button>
                  ) : null}
                </section>
              ) : awaitingIdentity || (priced && (!outOfStock || ownSale)) ? (
                purchase.kind === "conflict" ? (
                  <div className="shop-pay__block shop-pdp__nfs">
                    <p role="status" data-testid="purchase-refused">
                      {PURCHASE_REFUSED}
                    </p>
                  </div>
                ) : (
                <>
                <PaymentPanel
                  // Until the session is known, nor is it whether this is the visitor's own item.
                  offer={wallet.resolving ? null : offer}
                  status={wallet.resolving ? "loading" : ownSale && asset ? "ready" : purchase.kind === "pending" ? (identityFailed ? "failed" : "loading") : offers.status}
                  own={ownSale}
                  listing={listingPrice}
                  session={session}
                  wallet={{
                    account: wallet.account,
                    walletAccount: wallet.walletAccount,
                    accountMismatch: wallet.accountMismatch,
                    signInUnknown: wallet.signInUnknown,
                    signsInFirst,
                    onSignIn: wallet.host?.onSignIn,
                    onConnectWallet: wallet.host?.onConnectWallet,
                    onSwitchAccount: wallet.host?.onSwitchAccount,
                  }}
                  item={{ name: current.name, href: itemHref }}
                  creditsBalance={creditsBalance}
                  cardPurchases={creditsQ.data ? decodeCardPurchases(creditsQ.data.cardPurchases) : undefined}
                  manaBalance={manaBalance}
                  atStockCap={atStockCap}
                  canAdd={!!cartInput}
                  stock={resaleOffer ? null : stock}
                  sale={sale}
                  resale={resaleOffer}
                  onRetry={purchase.kind === "pending" ? () => identityReads.forEach((q) => q.refetch()) : offers.retry}
                  onBuy={onBuy}
                  onEthereum={onEthereum.offered ? onEthereum : null}
                  buyWaits={!!walletReview && walletReview.openedBy !== reviewer}
                  onAddToCart={isTokenRoute || isResale(current) ? undefined : onAddToCart}
                  onBuyNow={inPlace && liveBuyLine ? () => setBuyNow({ resume: null, line: liveBuyLine, reviewed: reviewKey }) : undefined}
                />
                {isTokenRoute ? makeOffer : null}
                </>
                )
              ) : (
                // Figma pdp-buy-section, type=not-on-sale: "Not for Sale" and why, the stock (or that it is out), then notify me
                // and the resale, then a few similar items on sale.
                <section className="shop-pdp__nfs" data-testid="detail-not-for-sale" aria-label={t("itemDetail.notForSale")}>
                  <div className="shop-pdp__status">
                    <div className="shop-pay__price" data-variant="none" data-testid="item-price">
                      <span>{t("itemDetail.notForSale")}</span>
                      <Tooltip anchor={availabilityAnchor} label={notForSaleHint} side="top" keepInViewport maxWidth={240} arrow tipClassName="shop-pdp__tip">
                        <span ref={setAvailabilityAnchor} className="shop-pay__info" tabIndex={0} role="img" aria-label="Availability information" aria-description={notForSaleHint}>
                          <Icon name="info" size={16} />
                        </span>
                      </Tooltip>
                    </div>
                    {outOfStock ? (
                      <span className="shop-pdp__out" data-testid="out-of-stock">
                        {t("itemDetail.outOfStock")}
                      </span>
                    ) : stock ? (
                      <div className="shop-pay__stockcol" data-testid="detail-stock">
                        <span className="shop-pay__caption">{t("itemDetail.stock")}</span>{" "}
                        <span className="shop-pay__stock">
                          {stockText(stock)}
                        </span>
                      </div>
                    ) : null}
                  </div>
                  {reportedNotice}
                  {onEthereum.underWay ? (
                    // Nothing is on sale any more, and what this account sent for it hasn't ended.
                    <Button size="lg" onClick={onEthereum.open} data-testid="cta-view-purchase">
                      {pdpText("itemDetail.viewPurchase")}
                    </Button>
                  ) : null}
                  {resaleLeads ? buyResale : null}
                  {awaitsResales ? (
                    <div aria-busy="true" data-testid="resales-loading">
                      <Skeleton className="shop-pdp__resale-wait" />
                    </div>
                  ) : null}
                  {makeOffer}
                  {hasLinks ? null : buttonsNote}
                  {hasLinks ? (
                    <div className="shop-pdp__ctas">
                      {/* The alert is the item's: on one copy's page it would not tell of that copy. */}
                      {notifies ? <NotifyMe contractAddress={contractAddress} itemId={pageItemId} chainId={current.chainId} /> : null}
                      {resaleLeads ? null : buyResale}
                      {buttonsNote}
                    </div>
                  ) : null}
                  {similar.length > 0 && !ownItem ? (
                    <div className="shop-pdp__similar" data-testid="detail-similar">
                      <div className="shop-pdp__similar-head">
                        <h2 className="shop-pdp__similar-title">{pdpText("itemDetail.similarOnSale")}</h2>
                        {similarAllTo ? <TextArrow as={Link} to={similarAllTo} label={t("overview.viewAll")} size="sm" /> : null}
                      </div>
                      <ul className="shop-pdp__similar-cards">
                        {similar.map(({ item, to }) => {
                          const glyph = slotIcon(item);
                          return (
                            <li key={listingKey(item)}>
                              <Link to={to} state={{ item }} aria-label={item.name}>
                                <ItemThumb image={item.thumbnail} rarity={knownRarity(item.rarity)} categoryIcon={glyph ? <Icon name={glyph} size={16} /> : undefined} className="shop-pdp__similar-thumb" />
                              </Link>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : null}
                </section>
              )}

              {showsOwnActions && account && routeItemId ? (
                <Suspense
                  fallback={
                    <div className="shop-detail__manage" aria-busy="true">
                      <Skeleton className="shop-pdp__resale-wait" />
                    </div>
                  }
                >
                  <OwnItemActions
                    key={ownKey}
                    account={account}
                    contractAddress={contractAddress}
                    itemId={routeItemId}
                    chainId={current.chainId as ChainId}
                    asset={{ category: current.category, name: current.name, image: current.thumbnail, rarity: current.rarity }}
                    sale={!ownSale || !isListingForSale(current) || !listing ? { kind: "none" } : current.source === "native" && current.tradeId ? { kind: "managed", tradeId: current.tradeId, credits: current.compareAtCredits ?? current.priceCredits } : { kind: "elsewhere" }}
                    stock={supply}
                    listed={listedHere && readListing?.tradeId !== listedHere.tradeId ? listedHere : undefined}
                    behind={goneHere}
                    onRead={() => rereadShopQueries(() => new AbortController(), [listingRead, itemRead]).then((read) => read && redraw())}
                    onManaging={onManaging}
                  />
                </Suspense>
              ) : null}

              {!owns && isLand && marketplaceWeb3 ? (
                <p className="shop-detail__offer">
                  <Link className="shop-pdp__textlink" to={bidHref} data-testid="make-offer">
                    {t("itemDetail.placeBid")}
                  </Link>
                </p>
              ) : null}

              {!isTokenRoute && ownedCount > 0 ? (
                <p className="shop-detail__own" data-testid="you-own-note">
                  {t("itemDetail.youOwnN", { count: ownedCount })} <Link to={`${SHOP_BASE}/my-items`}>{t("nav.myAssets")}</Link>
                </p>
              ) : null}
            </>
          )}
        </div>
      </div>

      {/* A LAND or Estate registry token is a LAND page from the start: its skeleton, in the LAND page's layout, stands
          in while the Marketplace switch is read and the page's code loads, never the item page's. */}
      {isTokenRoute && (landToken || current.category === "parcel" || current.category === "estate") && publicAccess !== "off" ? (
        marketplacePublic ? (
          <Suspense fallback={<LandTokenSkeleton />}>
            <LandBranch contractAddress={contractAddress} tokenId={routeTokenId!} viewer={account} />
          </Suspense>
        ) : landToken ? (
          <LandTokenSkeleton />
        ) : null
      ) : null}

      {/* Figma pdp-activity: the item's listings, owners and offers, with the Marketplace (LAND has its own). */}
      {showActivity ? (
        <ItemActivity
          contractAddress={contractAddress}
          itemId={activityItemId!}
          tokenId={isTokenRoute ? routeTokenId : null}
          listings={listings}
          network={network}
          viewer={account}
          bidHref={reported || justBought || !takesOffers || (picksCopy && !othersOwn) ? undefined : bidHref}
          reviewHref={owns && (canSell || accepting !== null) ? shopPath("tokenBids", params2) : undefined}
          // Signed out, an Ethereum item's offer route would only lead back here.
          onMakeOffer={picksCopy && session.kind === "signedOut" ? () => openActivity("owners") : openOffer}
          tab={activityTab}
          onTab={setActivityTab}
          trades={marketplace}
        />
      ) : null}

      {offering && offerOn ? (
        <UntilPressed ended={reported} instead={() => null}>
          <OfferEntry contractAddress={contractAddress} on={offerOn} owned={owns} creator={current.creator || null} sendsOnEthereum={sendsOnEthereum} onClose={() => setOffering(false)} />
        </UntilPressed>
      ) : null}

      {/* A token route waits for its token: until then the category is the placeholder's, and LAND has its
          own sales table. */}
      {marketplacePublic && validContract && !isLand && (isTokenRoute ? routeTokenId && token : pageItemId) ? (
        <LatestSales contractAddress={contractAddress} tokenId={isTokenRoute ? routeTokenId! : undefined} itemId={isTokenRoute ? undefined : pageItemId!} />
      ) : null}

      <SuggestedForYouRow exclude={personalExclude} title={pdpText("itemDetail.becauseYouOwn")} show={PERSONAL_RAIL_SIZE} />
      {personalHidden !== null && rail.items.length > 0 ? (
        <Rail
          title={rail.isCollectionOnly ? t("itemDetail.moreFromCollection") : t("itemDetail.youMightAlsoLike")}
          items={rail.items}
          source="related"
          // Figma shop-carousel's View all: the collection, or for related items the catalogue at the item's category.
          viewAllTo={similarAllTo}
          testId="detail-rail"
          variant="collection"
          className="shop-pdp__rail"
        />
      ) : null}

      {!isLand ? <PhotoReel contractAddress={contractAddress} itemId={detailItemId} /> : null}

      {onEthereum.dialog}
      {takingRecord && routeTokenId ? (
        <DialogBoundary onClose={() => setTakingRecord(null)}>
          <Suspense fallback={null}>
            <TakeRecordDialog token={{ chainId: current.chainId, contractAddress, tokenId: routeTokenId }} item={nameItem} opener={takingRecord} onClose={() => setTakingRecord(null)} />
          </Suspense>
        </DialogBoundary>
      ) : null}
      <DialogBoundary
        onClose={() => {
          // Through the dialogs' own close: a purchase that went out before the error still has the page read again.
          closeBuyNow();
          closeOrderBuy();
        }}
      >
        <Suspense fallback={<ReviewLoading openedBy={walletReview?.openedBy} onClose={closeOrderBuy} />}>
          {buyNow && (buyNow.line || (inPlace && liveBuyLine)) ? (
            <BuyModal
              line={buyNow.line ?? liveBuyLine!}
              returnPath={itemHref}
              resume={buyNow.resume}
              onResumeUsed={() => setBuyNow((b) => (b ? { ...b, resume: null } : b))}
              onClose={closeBuyNow}
              onSent={readOrderAgainOnClose}
              changed={
                buyNow.line
                  ? buyNow.reviewed !== reviewKey
                  : !!buyNow.reviewedLineId && (!liveBuyLine || cartLineId(liveBuyLine.asset, liveBuyLine.listing) !== buyNow.reviewedLineId)
              }
              reported={reported}
            />
          ) : null}
          {buyingOrder && routeTokenId ? (
            <LegacyOrderBuy
              name={current.name}
              display={cartInput?.display}
              contractAddress={contractAddress}
              tokenId={routeTokenId}
              order={buyingOrder.order}
              quoted={buyingOrder.quoted}
              openedBy={buyingOrder.openedBy}
              changed={buyingOrder.reviewed !== reviewKey}
              reported={reported}
              onClose={closeOrderBuy}
              onDone={readOrderAgainOnClose}
              onPending={readOrderAgainOnClose}
            />
          ) : null}
          {buyingTrade ? (
            <SignedResaleBuy
              name={current.name}
              display={cartInput?.display}
              tradeId={buyingTrade.tradeId}
              quoted={buyingTrade.quoted}
              land={{ contractAddress, tokenId: buyingTrade.tokenId }}
              openedBy={buyingTrade.openedBy}
              changed={buyingTrade.reviewed !== reviewKey}
              reported={reported}
              onClose={closeOrderBuy}
              onDone={readOrderAgainOnClose}
              onPending={readOrderAgainOnClose}
            />
          ) : null}
        </Suspense>
      </DialogBoundary>
    </div>
  );
}
