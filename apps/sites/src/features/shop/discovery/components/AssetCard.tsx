// from: shop@3a322cf9:app/src/components/AssetCard/AssetCard.tsx, app/src/components/AssetCard/AssetCard.styles.ts,
//       app/src/components/CreatorBadge/CreatorBadge.tsx;
//       shop@2d3bf62:app/src/hooks/useFavoriteCount.ts, app/src/components/CreatorName/CreatorName.tsx

import { lazy, Suspense, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { rarityDescription, rarityLabel } from "@shop/discovery/lib/rarity";
import { Button, ShopCard, ShopCardFavorite, ShopCart, ShopCreatorBadge, ShopView, Skeleton, shopCreditsCoinUrl, useShopQuery, useThumbnailPublicBase } from "@dcl/one-ui";

import { initialPreviewDecision } from "../../detail/lib/previewDevice";
import { CardLink, DetailItem, DetailPlace } from "./CardLink";
import { reportCartAdd } from "../../market/lib/funnelEvents";
import { shopCartDrawer } from "@shop/cart/drawer";
import { cartLineId } from "@shop/cart/store";
import { shopCart, useCart, useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { shopClient } from "@play/shop/api";
import { fetchCatalogByIds } from "@shop/market/lib/catalog";
import { fetchFavoriteStats } from "../../market/lib/favoriteStats";
import { favoriteKey } from "@shop/market/lib/favorites";
import { shopFavorites, useFavorites } from "../../market/store/favorites";
import { itemAsset, tokenAsset, type AssetId } from "@shop/model/asset";
import { parseEvmAddress, shortAddress } from "@shop/model/address";
import { cardPrice, type CardPrice } from "@shop/discovery/cardPrice";
import { useAfterHydration, useCreatorProfile, useSaleActive } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { t } from "@shop/discovery/intl";
import type { CatalogItem } from "@shop/discovery/lib/catalogItem";
import { useEthereumResalePrice } from "../lib/ethereumResales";
import { categoryIcon, genderIcon } from "../lib/itemIcons";
import { isListingForSale } from "@shop/discovery/lib/pricing";
import { addressAvatarColor, avatarInitial } from "@web-core/profile/avatarColor";
import { detailRouteFor } from "@shop/discovery/lib/routes";
import { saleDiscountPct } from "@shop/discovery/lib/sale";
import Icon from "./Icon";
import PriceTag, { formatCredits, formatCreditsFull } from "./PriceTag";
import SaleTag from "./SaleTag";


import { publicThumbnail, publicThumbnailSet } from "@web-core/thumbnail";
import { sameOriginContentUrl } from "@web-core/catalyst/profile";
import styles from "./AssetCard.module.css";
import accessibility from "../../ShopAccessibility.module.css";

const CardPreview = lazy(() =>
  import("../../detail/components/ItemPreview").then(({ CardPreview }) => ({ default: CardPreview }), () => ({ default: () => null })),
);
const HOVER_DELAY_MS = 180;
const pendingPreview = <span hidden data-card-preview="loading" />;

export type CardSource =
  "grid" | "trending" | "deals" | "new_creations" | "suggested" | "related" | "recently_viewed" | "collection" | "creator" | "search" | "campaign";

export type AssetCardProps = {
  item: CatalogItem;
  mode?: "shop" | "view";
  source?: CardSource;
  position?: number;
  creatorName?: string | null;
  /** Why the card is shown (a suggestion's reason): the card's note, under the creator. */
  note?: ReactNode;
  /** Reading the grid again failed: what the item's row says its owners resell it for isn't shown as today's. */
  outdated?: boolean;
};

/** What the cart reads of an item: its asset, its listing and how the cart shows it. */
export type CartSource = Pick<CatalogItem, "contractAddress" | "chainId" | "itemId" | "name" | "thumbnail" | "category" | "rarity" | "creator" | "priceCredits"> &
  Partial<Pick<CatalogItem, "tokenId" | "tradeId" | "acquisition" | "wearableCategory" | "urn" | "available" | "isSmart">>;

export function assetOf(item: Pick<CatalogItem, "contractAddress" | "chainId" | "itemId" | "tokenId">): AssetId | null {
  const contract = parseEvmAddress(item.contractAddress);
  if (!contract) return null;
  try {
    if (item.tokenId) return tokenAsset(item.chainId, contract, item.tokenId);
    if (item.itemId != null) return itemAsset(item.chainId, contract, item.itemId);
  } catch {
    return null;
  }
  return null;
}

export function cartInputFor(item: CartSource, source?: string) {
  const asset = assetOf(item);
  if (!asset) return null;
  const listing = { ...(item.tradeId ? { tradeId: item.tradeId } : {}), ...(item.acquisition ? { acquisition: item.acquisition } : {}) };
  return {
    asset,
    listing,
    display: {
      name: item.name,
      thumbnail: item.thumbnail || undefined,
      category: item.category,
      ...(item.wearableCategory ? { wearableCategory: item.wearableCategory } : {}),
      rarity: item.rarity,
      creator: item.creator || undefined,
      urn: item.urn,
      href: detailRouteFor(item) ?? undefined,
      ...(item.priceCredits > 0 ? { priceCredits: item.priceCredits } : {}),
      ...(typeof item.isSmart === "boolean" ? { isSmart: item.isSmart } : {}),
    },
    provenance: source ? { source } : {},
    available: item.tokenId ? 1 : (item.available ?? null),
  };
}

function CardFav({ item }: { item: CatalogItem }) {
  const { account } = useShopWallet();
  const favorites = useFavorites();
  const key = favoriteKey(item);
  const faved = !!key && !!favorites.items[key];
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    shopFavorites.reloadFor(account ?? null);
  }, [account]);
  const stats = useShopQuery(
    key ? ["favorite-count", key, account?.toLowerCase() ?? null] : null,
    () => fetchFavoriteStats(key!, account),
    { staleMs: 5 * 60_000 },
  );
  if (!key) return null;
  const hydrating = favorites.status === "loading";
  const count = stats.data
    ? hydrating || faved === stats.data.pickedByUser
      ? stats.data.count
      : Math.max(0, stats.data.count + (faved ? 1 : -1))
    : undefined;
  const label = `${faved ? "Remove from favorites" : "Add to favorites"}${count !== undefined ? `, ${count} saved` : ""}`;
  const toggle = async (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (busy || hydrating) return;
    setBusy(true);
    try {
      const owner = shopFavorites.getState().account;
      const saved = shopFavorites.getState().items[key] ?? (await fetchCatalogByIds([key], shopClient()))[0];
      if (saved && shopFavorites.getState().account === owner) await shopFavorites.toggle(saved);
    } catch {
    } finally {
      setBusy(false);
    }
  };
  return <ShopCardFavorite saved={faved} count={count} label={label} testId="card-fav" onClick={toggle} />;
}

// Held blank while the profile loads, so a fresh grid does not flash every creator's address first; a feed that
// carries the profile paints it at once and asks for none (its face after hydration: the same-origin face URL is
// the browser's). Upstream shows the name with no "By"; a screen reader still hears it.
export function CardCreator({
  address,
  name,
  carried,
}: {
  address: string;
  name?: string | null;
  carried?: CatalogItem["creatorProfile"];
}) {
  const asked = useCreatorProfile(carried ? null : address);
  const hydrated = useAfterHydration();
  const { profile, loading } = carried
    ? { profile: { name: carried.name, picture: hydrated && carried.face ? sameOriginContentUrl(carried.face) : null }, loading: false }
    : asked;
  const face = profile?.picture ?? null;
  if (loading && !name) return <span className={styles.sub}>&nbsp;</span>;
  const own = profile?.name?.trim();
  const shown = name || (own ? own.charAt(0).toUpperCase() + own.slice(1) : shortAddress(address));
  return <ShopCreatorBadge size="card" name={shown} picture={face} fallback={{initial: avatarInitial(name || own, address), color: addressAvatarColor(address)}} accessibleLabel={t("search.byCreator", {name: shown})}/>;
}

export default function AssetCard({ item, mode = "shop", source = "grid", position, creatorName, note, outdated }: AssetCardProps) {
  const thumbnailBase = useThumbnailPublicBase();
  const { session } = useShopWallet();
  const lines = useCart((s) => s.lines);
  const [hover, setHover] = useState<{ id: string; started: boolean } | null>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const leave = () => {
    window.clearTimeout(hoverTimer.current);
    setHover(null);
  };
  useEffect(() => () => window.clearTimeout(hoverTimer.current), [item.id]);
  useEffect(() => {
    if (!hover) return;
    const hide = () => {
      if (document.hidden) setHover(null);
    };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, [hover]);
  const [thumbFailures, setThumbFailures] = useState(0);
  const thumbSource = item.thumbnail ? (thumbFailures ? item.thumbnail : publicThumbnail(item.thumbnail, 320, thumbnailBase)) : undefined;
  const early = position !== undefined && position < 10;
  const place = useMemo(() => ({ source, position }), [source, position]);
  // A browse card, in either mode (a creator's unlisted items and the off-catalogue grids are view cards), says
  // NOT FOR SALE for a mint with no copies left, as upstream's AssetCard: to a buyer the two mean the same.
  // The outfit pages, which read cardPrice directly, keep upstream's SOLD OUT.
  const fromFeed = cardPrice(item, session);
  // An item on Ethereum is only sold by its owners, one copy each: its card says what the cheapest costs.
  const unpriced = fromFeed.kind === "soldOut" || fromFeed.kind === "notForSale";
  const resold = useEthereumResalePrice(item, unpriced, outdated);
  const price: CardPrice = resold.wei ? { kind: "mana", mana: resold.wei, reasons: ["secondarySale"] } : unpriced ? { kind: "notForSale" } : fromFeed;
  const onSale = useSaleActive({ priceCredits: item.priceCredits, compareAtCredits: item.compareAtCredits, saleEndsAt: item.saleEndsAt });
  const resale = !!item.tokenId || item.listingType === "secondary";
  // A flash sale is a native listing's (upstream applies it to fixed-price listings only). Resales are priced
  // in MANA today, so cardPrice never gives them a was-price; this keeps the sale badge off the Resale tag
  // should a resale ever be priced in Credits.
  const showSale = onSale && !resale && price.kind === "credits" && price.compareAt != null;
  const detailPath = detailRouteFor(item);
  const input = cartInputFor(item, source);
  const lineId = input ? cartLineId(input.asset, input.listing) : null;
  const line = lineId ? lines.find((l) => l.id === lineId) : undefined;
  const stockCap = item.tokenId ? 1 : typeof item.available === "number" ? item.available : Infinity;
  const cartFull = !!line && line.quantity >= stockCap;
  // A resale is bought on its own page: it is paid in MANA, and the cart doesn't take it.
  const buyable = mode === "shop" && !!input && !resale && isListingForSale(item) && price.kind !== "notForSale";
  // Nothing to buy, a view card included: as upstream's, VIEW stands where Add to cart would (revealed the same
  // way, with Add to cart's hover) and the compact card shows a dark round arrow for the + button. As upstream's
  // ViewCtaLink and ViewRoundLink, both are links to the detail page above the card's overlay link, hidden from
  // assistive tech and out of the tab order: the overlay link is the one announced navigation.
  const viewPath = buyable ? null : detailPath;
  const genderIco = genderIcon(item.gender);
  const flapIco = categoryIcon(item);

  const network = item.chainId === 1 || item.chainId === 11155111 ? "ethereum" : "polygon";

  const add = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!input || cartFull) return;
    const before = line?.quantity ?? 0;
    const held = shopCart.add(input);
    const after = held.quantity;
    if (after > before) reportCartAdd(shopCart, held, source);
    if (after > before) shopCartDrawer.added();
    else shopCartDrawer.open();
  };

  // A card shows the Credits price only, a web3 session's too: MANA is offered as a way to pay at checkout. The one exception is an
  // item on Ethereum, which only its owners sell: it shows what its cheapest copy costs, in MANA.
  const priceNode =
    price.kind === "credits" ? (
      showSale && price.compareAt ? (
        <span className={styles.price} data-variant="sale">
          <span className={styles.pricenow} data-testid="card-price-now" title={formatCreditsFull(price.credits)}>
            <img className={styles.coin} src={shopCreditsCoinUrl} alt="" aria-hidden />
            <span aria-hidden>{formatCredits(price.credits)}</span>
            <span className={accessibility.visuallyHidden}>{t("assetCard.credits", { count: price.credits })}</span>
          </span>
          <span className={styles.pricewas} data-testid="card-price-was" title={formatCreditsFull(price.compareAt)}>
            <span aria-hidden>{formatCredits(price.compareAt)}</span>
            <span className={accessibility.visuallyHidden}>{t("assetCard.wasCredits", { count: price.compareAt })}</span>
          </span>
        </span>
      ) : (
        <span className={styles.price} data-testid="card-price" title={formatCreditsFull(price.credits)}>
          <img className={styles.coin} src={shopCreditsCoinUrl} alt="" aria-hidden />
          <span aria-hidden>{formatCredits(price.credits)}</span>
          <span className={accessibility.visuallyHidden}>{t("assetCard.credits", { count: price.credits })}</span>
        </span>
      )
    ) : resold.unknown ? (
      // Not said to be out of sale until the read of its copies answers, nor when it fails.
      <span className={styles.price}>&nbsp;</span>
    ) : (
      <PriceTag price={price} network={network} />
    );

  // The links preload the detail page's code once the card is in view, so a click does not wait for its
  // chunks one import level at a time.
  return (
    <DetailItem.Provider value={item}>
      <DetailPlace.Provider value={place}>
      <ShopCard
        variant="catalogue"
        onPointerEnter={(event) => {
          if (event.pointerType !== "mouse" || !detailPath || (item.category !== "wearable" && item.category !== "emote") || outdated) return;
          if (!["grid", "collection", "creator", "search", "campaign"].includes(source)) return;
          if (window.dclAvatarPreview || window.dclAvatarPreviewExpected || !window.matchMedia?.("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)").matches) return;
          if (initialPreviewDecision().renderer !== "full") return;
          const card = event.currentTarget;
          setHover({ id: item.id, started: false });
          window.clearTimeout(hoverTimer.current);
          hoverTimer.current = window.setTimeout(() => {
            setHover(!document.hidden && card.matches(":hover") ? { id: item.id, started: true } : null);
          }, HOVER_DELAY_MS);
        }}
        onPointerLeave={leave}
        onPointerCancel={leave}
        data-testid="card"
        data-mode={mode}
        data-position={position}
        data-sale={showSale || undefined}
        name={item.name}
        note={note}
        href={detailPath ?? undefined}
        linkComponent={CardLink}
        favorite={<CardFav item={item} />}
        // The design system's item-card flap (size=large), in the rarity's colour, with the category's glyph.
        categoryIcon={flapIco ? <Icon name={flapIco} data-testid="card-flap-icon" /> : <span />}
        mediaBadges={
          <>
            {showSale && price.kind === "credits" && price.compareAt ? (
              <SaleTag pct={saleDiscountPct(price.compareAt, price.credits)} testId="card-sale-badge" />
            ) : null}
            {resale ? (
              <span className={styles.resale} data-testid="card-resale">
                {t("assetCard.resale")}
              </span>
            ) : null}
            {item.listingCount && item.listingCount > 1 ? (
              <span className={styles.count} data-testid="card-listing-count">
                {t("assetCard.listings", { count: item.listingCount })}
              </span>
            ) : null}
          </>
        }
        artwork={
          <>
            {thumbSource && thumbFailures < 2 ? (
              <img
                className={styles.img}
                src={thumbSource}
                alt=""
                loading={early ? "eager" : "lazy"}
                decoding="async"
                fetchPriority={early && source === "grid" && position! < 5 ? "high" : undefined}
                srcSet={thumbFailures ? undefined : publicThumbnailSet(item.thumbnail, [320, 640], thumbnailBase)}
                sizes="(max-width: 640px) 45vw, 240px"
                onError={() => setThumbFailures((n) => (thumbSource === item.thumbnail ? 2 : n + 1))}
              />
            ) : null}
            {hover?.id === item.id && !outdated && (
              <>
                <Suspense fallback={pendingPreview}>
                  {hover.started ? <CardPreview key={item.id} item={item} pending={pendingPreview} /> : pendingPreview}
                </Suspense>
                <Skeleton tone="band" className={styles.previewLoader} data-testid="card-skeleton" />
              </>
            )}
          </>
        }
        subtitle={
          item.issuedId ? (
            <span className={styles.sub} data-issued data-testid="card-issued">
              #{item.issuedId}
            </span>
          ) : item.creator ? (
            <span className={styles.creator} data-testid="card-author">
              <CardCreator address={item.creator} name={creatorName} carried={item.creatorProfile} />
            </span>
          ) : (
            <span className={styles.sub}>&nbsp;</span>
          )
        }
        rarity={item.rarity}
        rarityLabel={rarityLabel(item.rarity)}
        rarityDescription={rarityDescription(item.rarity)}
        badges={
          <>
            {item.isSmart ? (
              <span className={styles.chip} data-variant="smart" data-testid="chip-smart">
                <Icon name="smart" size={13} />
                {t("assetCard.smart")}
              </span>
            ) : null}
            {genderIco ? (
              <span className={styles.chip} data-testid="chip-gender" data-variant="icon">
                <Icon name={genderIco} />
              </span>
            ) : null}
            {item.emoteLoop != null ? (
              <span
                className={styles.chip}
                data-variant="icon"
                data-testid="chip-play-mode"
                title={item.emoteLoop ? t("itemDetail.playLoop") : t("itemDetail.playOnce")}
              >
                <Icon name={item.emoteLoop ? "play-loop" : "play-once"} />
              </span>
            ) : null}
          </>
        }
        price={priceNode}
        // An amount of MANA may run too long for the tags' row: the cards beside it then keep theirs on the same line.
        priceAlign={resold.wei ? "bottom" : undefined}
        compactAction={
          buyable ? (
            <Button
              className={styles.addround}
              variant="translucent"
              iconOnly
              square="sm"
              data-testid="card-add-round"
              onClick={add}
              disabled={cartFull}
              aria-label={cartFull ? `${t("itemDetail.inCart")}: ${item.name}` : `${t("itemDetail.addToCart")}: ${item.name}`}
            >
              <Icon name="plus" size={18} />
            </Button>
          ) : viewPath ? (
            <Link
              className={styles.viewround}
              data-testid="card-view-round"
              to={viewPath}
              state={{ item }}
              prefetch="viewport"
              aria-hidden
              tabIndex={-1}
            >
              <Icon name="arrow-right" size={18} />
            </Link>
          ) : null
        }
        actions={
          buyable ? (
            <Button
              className={styles.add}
              variant="secondaryLight"
              size="md"
              contentLayout="center"
              startIcon={<ShopCart size={20} />}
              data-testid="card-cart"
              onClick={add}
              disabled={cartFull}
              aria-label={cartFull ? `${t("itemDetail.inCart")}: ${item.name}` : `${t("itemDetail.addToCart")}: ${item.name}`}
            >
              {cartFull ? t("itemDetail.inCart") : t("itemDetail.addToCart")}
            </Button>
          ) : viewPath ? (
            <CardViewLink to={viewPath} state={{ item }} />
          ) : null
        }
      />
      </DetailPlace.Provider>
    </DetailItem.Provider>
  );
}

/**
 * VIEW on a card with nothing to buy, standing where Add to cart would: a link to the item's page with Add to
 * cart's look, as upstream's ViewCtaLink. Hidden from assistive tech and out of the tab order, since the card's
 * own link is the announced one.
 */
export function CardViewLink({ to, state }: { to: string; state?: unknown }) {
  return (
    <Link className={styles.cart} data-variant="view" data-testid="card-view" to={to} state={state} prefetch="viewport" aria-hidden tabIndex={-1}>
      <ShopView size={20} aria-hidden="true" />
      <span>{t("assetCard.view")}</span>
    </Link>
  );
}
