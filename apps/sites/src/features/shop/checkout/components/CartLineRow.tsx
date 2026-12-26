// from: shop@3a322cf9:app/src/pages/Cart.tsx (the cart line card: the rarity tile with its category flap, name,
//       the creator, the Creator tag, quantity stepper, live price with the old one struck through,
//       availability, favourite + remove) and Cart.styles.ts (Card, Thumb, Info, Desc, Foot, Stepper, Price)
import { Button, MarkAsFavorite, QuantityStepper, ShopManaAmount } from "@dcl/one-ui";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";

import { lineAudience, needsMarketplace, useMarketplaceAccess } from "../../market/access";
import Icon from "../../discovery/components/Icon";
import CategoryFlap from "../../discovery/components/CategoryFlap";
import { CreditsAmount } from "../../discovery/components/PriceTag";
import { categoryIcon } from "../../discovery/lib/itemIcons";
import { rarityCardPalette } from "@shop/discovery/lib/rarity";
import { DetailCreator } from "../../detail/components/DetailBadges";
import { shopClient } from "@play/shop/api";
import { fetchCatalogByIds } from "@shop/market/lib/catalog";
import { shopFavorites, useFavorites } from "../../market/store/favorites";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { LineChange } from "@shop/cart/revalidate";
import type { LineRefusal } from "@shop/cart/partition";
import { lineUnits } from "@shop/cart/partition";
import { creditsCeil, creditsFloor, formatMana, mulCents, mulMana, type ManaWei } from "@shop/model/money";
import type { CartLine, PurchaseOffer } from "@shop/model/purchase";
import type { PaymentMethod, Quote } from "@shop/model/settlement";
import type { PaymentPresentation } from "@shop/payment/present";
import { manaChainOf } from "@shop/payment/rule";
import { outageText } from "@shop/payment/copy";
import ManaGuidance, { type ManaGuidanceProps } from "../../wallet/ManaGuidance";
import PaymentChoice from "./PaymentChoice";
import "./cartline.css";

function quoteText(q: Quote): string {
  return q.method === "credits" ? `${creditsCeil(q.quoted)} Credits` : `${formatMana(q.amount, { group: true })} MANA`;
}

function changeText(change: LineChange): string {
  switch (change.kind) {
    case "unavailable":
      return "No longer available: sold or removed.";
    case "priceChanged":
      return `Price changed from ${quoteText(change.before)} to ${quoteText(change.after)}.`;
    case "quoteUnavailable":
      return outageText(change.method, change.missing);
    case "methodWithdrawn":
      return change.allowed.length ? `Can't be paid with ${change.method === "credits" ? "Credits" : "MANA"} any more. Choose another way to pay.` : "Can't be bought right now.";
    case "insufficientStock":
      return `Only ${change.available} left: lower the quantity to continue.`;
  }
}

function refusalText(refusal: LineRefusal): string {
  switch (refusal.code) {
    case "methodNotAllowed":
      return refusal.allowed.length ? "This item can't be paid the way it's set. Choose how to pay." : "This item can't be bought right now.";
    case "quoteUnavailable":
      return outageText(refusal.method ?? "credits", refusal.missing ?? null);
    case "insufficientStock":
      return "Not enough left for this quantity.";
    case "groupTooLarge":
      return "Too many items to pay with Credits in one go. Remove some and buy them separately.";
    case "offerUnavailable":
      return "Checking this item's price…";
    default:
      return "This item can't be bought right now.";
  }
}

/** Why a Marketplace line can't be bought by this visitor. With the Marketplace on (`rollout`) it is what the account pays
 * with: a listed resale on Polygon takes MANA there, and anything else a web3 wallet. */
function offMarketText(line: CartLine, rollout: boolean): string {
  if (!rollout) return "Resales can't be bought in the Shop right now. Remove it to continue.";
  if (lineAudience(line) === "resales" && line.listing.tradeId) return "This is paid in MANA on Polygon, and your account has no MANA to spend. Remove it to continue.";
  return "Paying for this in the cart needs a web3 wallet. Remove it to continue.";
}

export type CartLineRowProps = {
  line: CartLine;
  offer: PurchaseOffer | null;
  view: PaymentPresentation | null;
  changes: LineChange[];
  refusal?: LineRefusal;
  disabled?: boolean;
  onMethod(method: PaymentMethod): void;
  onQuantity(quantity: number): void;
  onRemove(): void;
  onRetry(): void;
  guidance?: Omit<ManaGuidanceProps, "guidance" | "required" | "reasons" | "item">;
  /** A line on the first screen: its picture loads at once, ahead of the other images. */
  priority?: boolean;
};

const CreatorLeaf = () => (
  <svg className="shop-cartline__tag-ico" viewBox="0 0 12 11" aria-hidden="true">
    <path d="M1 10C1 5 4.5 1.5 11 1c-.4 6.2-4 9-9 9H1zm0 0l5-5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

function favoriteKeyOf(line: CartLine): string | null {
  return line.asset.token.kind === "item" ? `${line.asset.contract.toLowerCase()}-${line.asset.token.itemId}` : null;
}

/** A line's heart: whether it is saved, and the last press that didn't save or remove it, for the account that made it. */
function useLineFavorite(favKey: string | null) {
  const { account } = useShopWallet();
  const favorites = useFavorites();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ account: string | null; wanted: boolean; text: string }>();
  const saved = !!favKey && !!favorites.items[favKey];
  useEffect(() => {
    if (favKey) shopFavorites.reloadFor(account);
  }, [account, favKey]);
  async function toggle() {
    if (!favKey) return;
    // What the pressed heart offered. The saved list may arrive while the item is looked up, and already have it so.
    const wanted = !saved;
    setBusy(true);
    setFailure(undefined);
    try {
      const owner = shopFavorites.getState().account;
      const item = shopFavorites.getState().items[favKey] ?? (await fetchCatalogByIds([favKey], shopClient()))[0];
      if (!item) {
        // Pressing again would find it missing again.
        setFailure({ account, wanted, text: "This item can't be added to your favorites right now." });
        return;
      }
      if (shopFavorites.getState().account !== owner || shopFavorites.isFavorite(favKey) === wanted) return;
      if ((await shopFavorites.toggle(item)) === false) throw new Error("The favorites service refused it");
    } catch {
      setFailure({ account, wanted, text: "We couldn't update your favorites. Press the heart to try again." });
    } finally {
      setBusy(false);
    }
  }
  // Only while it still stands: a list read since may have the item as the press wanted it.
  return { saved, busy, failure: failure && failure.account === account && failure.wanted !== saved ? failure.text : undefined, toggle };
}

export default function CartLineRow({ line, offer, view, changes, refusal, disabled = false, onMethod, onQuantity, onRemove, onRetry, guidance, priority = false }: CartLineRowProps) {
  const [showGuidance, setShowGuidance] = useState(false);
  const quantity = lineUnits(line);
  const isMint = line.asset.token.kind === "item";
  const max = offer?.available ?? null;
  // The Creator tag tells a creator's sale from a resale: only drawn where resales show (market/access.tsx).
  const marketplace = useMarketplaceAccess("resales") === "on";
  // A resale saved before, while the Marketplace is off for this visitor: never priced, only removable (useCheckout).
  // While access is pending the line waits, as "Checking the price…". Each line by its own audience (lineAudience).
  const lineAccess = useMarketplaceAccess(lineAudience(line));
  const offMarket = lineAccess === "off" && needsMarketplace(line);
  const rollout = useMarketplaceAccess("everyone") === "on";
  const manaChain = offer ? manaChainOf(offer) : line.asset.chainId;
  const manaQuote = view?.options.find((o) => o.method === "mana")?.quote;
  const required = manaQuote?.method === "mana" ? mulMana(manaQuote.amount, quantity) : null;
  const unavailable = changes.some((c) => c.kind === "unavailable");
  const soldOut = changes.some((c) => c.kind === "insufficientStock" && c.available === 0);
  const namedOutage = (method: PaymentMethod | null) => !!view?.options.some((o) => o.method === (method ?? "credits") && o.state.kind === "unavailable");
  const shownChanges = changes.filter((c) => c.kind !== "unavailable" && (c.kind !== "quoteUnavailable" || !namedOutage(c.method)));
  const gone = changes.find((c) => c.kind === "unavailable");
  const quoteChangeShown = shownChanges.some((c) => c.kind === "quoteUnavailable");
  const shownRefusal =
    refusal && refusal.code !== "offerUnavailable" && !(refusal.code === "quoteUnavailable" && (namedOutage(refusal.method) || quoteChangeShown)) ? refusal : null;

  const current = view ? (line.method ?? view.primary) : null;
  const option = view?.options.find((o) => o.method === current) ?? null;
  const was = changes.find((c): c is Extract<LineChange, { kind: "priceChanged" }> => c.kind === "priceChanged" && c.before.method === current);
  let price: ReactNode = null;
  if (option?.method === "credits" && option.charge !== null) {
    const total = mulCents(option.charge, quantity);
    if (total !== null) {
      const credits = creditsFloor(total);
      price = <CreditsAmount credits={credits} colour className="shop-cartline__amount" coinClassName="shop-cartline__coin" />;
    }
  } else if (option?.method === "mana" && option.quote?.method === "mana") {
    const total = mulMana(option.quote.amount, quantity);
    if (total !== null) price = <ShopManaAmount className="shop-cartline__mana" wei={total} chainId={manaChain} size={24} />;
  }
  // One ready way to pay needs no chooser (upstream shows none). It stays for MANA-only lines (their reasons and
  // guidance), for a real choice, for any option with something to say, and when the line's saved method is no
  // longer offered (a MANA choice kept from a web3 session), so the buyer can pick again, or has no price to show.
  // Upstream's cart line has no chooser: the summary's rail buttons pay the whole cart. A line the rule
  // restricts to MANA keeps it, for its reasons and wallet guidance, as does a line with no price to show.
  const showChoice = !!view && (view.manaOnly || !option || !price);
  const choicePriced = !!view && view.options.length > 1;
  const favKey = favoriteKeyOf(line);
  const favorite = useLineFavorite(favKey);
  // As upstream's rarityTileStyle: a line without a rarity gets the neutral tile and its grey outline.
  const palette = rarityCardPalette(line.display.rarity);
  // The flap names a wearable's or an emote's category; LAND, names and older saved lines have none to show.
  const flapItem = line.display.category ? { category: line.display.category, wearableCategory: line.display.wearableCategory, rarity: line.display.rarity ?? "" } : null;
  const href = line.display.href;
  const picture = line.display.thumbnail ? (
    <img src={line.display.thumbnail} alt={line.display.name} loading={priority ? "eager" : "lazy"} fetchPriority={priority ? "high" : undefined} />
  ) : null;

  return (
    <article className="shop-cartline" data-unavailable={unavailable || undefined} aria-label={line.display.name}>
      <div className="shop-cartline__thumb" data-thumb style={{ "--tile-bg": palette.background, "--tile-stroke": palette.stroke } as CSSProperties}>
        {flapItem && categoryIcon(flapItem) ? <CategoryFlap item={flapItem} size="sm" testId="cart-line-flap" /> : null}
        {href ? (
          <a className="shop-cartline__thumb-link" href={href} aria-label={line.display.name}>
            {picture}
          </a>
        ) : (
          picture
        )}
      </div>
      <div className="shop-cartline__main">
        <div className="shop-cartline__desc" data-desc>
          {href ? (
            <a className="shop-cartline__name" href={href} title={line.display.name}>
              {line.display.name}
            </a>
          ) : (
            <span className="shop-cartline__name" title={line.display.name}>
              {line.display.name}
            </span>
          )}
          {line.display.creator ? <DetailCreator address={line.display.creator} size="sm" className="shop-cartline__creator" /> : null}
          {marketplace && isMint && offer?.sale === "primaryMint" ? (
            <span className="shop-cartline__tag" data-testid="cart-creator-tag">
              <CreatorLeaf />
              Creator
            </span>
          ) : null}
        </div>
        <div className="shop-cartline__foot">
          {unavailable || soldOut || offMarket ? (
            <span className="shop-cartline__unavailable" data-kind={offMarket ? "off-market" : undefined}>
              <Icon name="warning-fill" size={24} className="shop-cartline__warn" />
              {offMarket ? offMarketText(line, rollout) : gone ? changeText(gone) : "Out of stock"}
            </span>
          ) : (
            <>
              {isMint ? (
                <QuantityStepper
                  size="sm"
                  value={quantity}
                  onChange={onQuantity}
                  max={max ?? undefined}
                  disabled={disabled}
                  label={`Quantity of ${line.display.name}`}
                  decreaseLabel={`Fewer ${line.display.name}`}
                  increaseLabel={`More ${line.display.name}`}
                />
              ) : null}
              {price ? (
                <div className="shop-cartline__price">
                  {price}
                  {was ? <s className="shop-cartline__was">{quoteText(was.before)}</s> : null}
                </div>
              ) : !view ? (
                <p className="shop-cartline__pending" role="status">
                  Checking the price…
                </p>
              ) : null}
            </>
          )}
        </div>
        {showChoice && view && !unavailable ? (
          <PaymentChoice view={view} selected={line.method} onSelect={onMethod} quantity={quantity} manaChainId={manaChain} disabled={disabled} onRetry={onRetry} label={line.display.name} hidePrice={!!price && !choicePriced} />
        ) : null}
        {max !== null && isMint && !unavailable && max > 0 && max <= 10 ? <span className="shop-cartline__stock">{max} left</span> : null}
        {shownChanges.map((c, i) => (
          <p key={`${c.kind}-${i}`} className="shop-cartline__change" data-kind={c.kind} role="status">
            {changeText(c)}
          </p>
        ))}
        {favorite.failure ? (
          <p className="shop-cartline__change" data-kind="favorite" role="alert">
            {favorite.failure}
          </p>
        ) : null}
        {shownRefusal ? (
          <p className="shop-cartline__change" data-kind="refused" role="status">
            {refusalText(shownRefusal)}
          </p>
        ) : null}
        {view?.guidance && guidance ? (
          <div className="shop-cartline__guidance">
            <Button variant="text" size="sm" className="shop-cartline__toggle" aria-expanded={showGuidance} onClick={() => setShowGuidance((v) => !v)}>
              {showGuidance ? "Hide how to pay with MANA" : "How to pay with MANA"}
            </Button>
            {showGuidance ? (
              <ManaGuidance
                {...guidance}
                guidance={view.guidance}
                required={required as ManaWei | null}
                reasons={view.reasons}
                item={{ name: line.display.name, href: line.display.href ?? "/shop/cart" }}
                carry={{ asset: line.asset, listing: line.listing, display: line.display, provenance: line.provenance, quantity: line.quantity }}
              />
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="shop-cartline__actions">
        {favKey ? (
          <MarkAsFavorite
            size="md"
            selected={favorite.saved}
            busy={favorite.busy}
            aria-disabled={disabled}
            onClick={() => void favorite.toggle()}
            aria-label={favorite.saved ? `Remove ${line.display.name} from favorites` : `Add ${line.display.name} to favorites`}
          />
        ) : null}
        <Button variant="text" iconOnly round={28} iconSize={20} onClick={onRemove} disabled={disabled} aria-label={`Remove ${line.display.name}`}>
          <Icon name="trash" size={20} />
        </Button>
      </div>
    </article>
  );
}
