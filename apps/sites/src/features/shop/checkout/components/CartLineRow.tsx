// from: shop@3a322cf9:app/src/pages/Cart.tsx (the cart line card: the rarity tile with its category flap, name,
//       the creator, the Creator tag, quantity stepper, live price with the old one struck through,
//       availability, favourite + remove) and Cart.styles.ts (Card, Thumb, Info, Desc, Foot, Stepper, Price)
import { Alert, Button, MarkAsFavorite, QuantityStepper, ShopManaAmount, ShopManaText } from "@dcl/one-ui";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";

import { useMarketplaceAccess } from "../../market/access";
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
import { isEthereumItemLine } from "@shop/market/access-rule";
import { chainLabel, isPolygon } from "@shop/model/chain";
import { creditsCeil, creditsFloor, formatMana, mulCents, mulMana } from "@shop/model/money";
import type { CartLine, PurchaseOffer } from "@shop/model/purchase";
import type { PaymentMethod, Quote } from "@shop/model/settlement";
import type { PaymentOptionView, PaymentPresentation } from "@shop/payment/present";
import { manaChainOf } from "@shop/payment/rule";
import { outageText, reasonText } from "@shop/payment/copy";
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
      return change.allowed.length ? `Can't be paid with ${change.method === "credits" ? "Credits" : "MANA"} any more.` : "Can't be bought right now.";
    case "insufficientStock":
      return `Only ${change.available} left: lower the quantity to continue.`;
  }
}

function refusalText(refusal: LineRefusal): string {
  switch (refusal.code) {
    case "methodNotAllowed":
      return refusal.allowed.length ? "This item can't be paid the way it's set." : "This item can't be bought right now.";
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

/**
 * A line the cart doesn't sell, saved before. A resale is bought on its own page, where the line leads; without the
 * Marketplace, nowhere. An item on Ethereum (`unsold`) isn't sold at all.
 */
function OffMarketNote({ href, rollout, unsold }: { href?: string; rollout: boolean; unsold: boolean }) {
  if (unsold) return <>This item can&apos;t be bought in the Shop. Remove it to continue.</>;
  if (!rollout) return <>Resales can&apos;t be bought in the Shop right now. Remove it to continue.</>;
  return (
    <>
      This is bought on its own page, not in the cart. {href ? <><a href={href}>Go to its page</a>, or remove it to continue.</> : "Remove it to continue."}
    </>
  );
}

/**
 * What a line has to say about how it is paid: a line sold in MANA only (a bundle) says so and why, then what the buyer
 * lacks for it; a method whose price is out says that, with the check again.
 */
function PaymentNote({ view, option, chainId, disabled, onRetry }: { view: PaymentPresentation; option: PaymentOptionView | null; chainId: number; disabled: boolean; onRetry(): void }) {
  const state = option?.state.kind;
  const lacks =
    option && option.state.kind === "unavailable"
      ? outageText(option.method, option.state.missing, option.state.withheld)
      : view.manaOnly && state === "walletRequired"
        ? `You need MANA on ${chainLabel(chainId)} to pay for it.`
        : view.manaOnly && state === "insufficientMana"
          ? "Your balance doesn't cover it."
          : null;
  if (!view.manaOnly && !lacks) return null;
  return (
    <Alert tone={lacks ? "warning" : "info"} className="shop-cartline__note" data-testid="cart-line-payment">
      {view.manaOnly ? (
        <>
          Paid in <ShopManaText network={isPolygon(chainId) ? "polygon" : "ethereum"} /> on {chainLabel(chainId)}. {view.reasons.map(reasonText).join(" ")}{" "}
        </>
      ) : null}
      {lacks}
      {state === "unavailable" ? (
        <Button variant="text" size="sm" className="shop-cartline__retry" onClick={onRetry} disabled={disabled}>
          Check the price again
        </Button>
      ) : null}
    </Alert>
  );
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
  /** The cart doesn't sell this line (`CheckoutView.offMarket`): never priced, only removable. */
  offMarket?: boolean;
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

export default function CartLineRow({ line, offer, view, changes, refusal, disabled = false, onMethod, onQuantity, onRemove, onRetry, offMarket = false, priority = false }: CartLineRowProps) {
  const quantity = lineUnits(line);
  const isMint = line.asset.token.kind === "item";
  const max = offer?.available ?? null;
  // The Creator tag tells a creator's sale from a resale: only drawn where resales show (market/access.tsx).
  const marketplace = useMarketplaceAccess("resales") === "on";
  const rollout = useMarketplaceAccess("everyone") !== "off";
  const manaChain = offer ? manaChainOf(offer) : line.asset.chainId;
  const unavailable = changes.some((c) => c.kind === "unavailable");
  const soldOut = changes.some((c) => c.kind === "insufficientStock" && c.available === 0);
  const namedOutage = (method: PaymentMethod | null) => !!view?.options.some((o) => o.method === (method ?? "credits") && o.state.kind === "unavailable");
  // A line that can't be bought at all says only that.
  const over = unavailable || soldOut;
  const shownChanges = over ? [] : changes.filter((c) => c.kind !== "quoteUnavailable" || !namedOutage(c.method));
  const gone = changes.find((c) => c.kind === "unavailable");
  const quoteChangeShown = shownChanges.some((c) => c.kind === "quoteUnavailable");
  const stockChangeShown = shownChanges.some((c) => c.kind === "insufficientStock");
  const alreadySaid =
    (refusal?.code === "quoteUnavailable" && (namedOutage(refusal.method) || quoteChangeShown)) || (refusal?.code === "insufficientStock" && stockChangeShown);
  const shownRefusal = refusal && !over && refusal.code !== "offerUnavailable" && !alreadySaid ? refusal : null;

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
  // The cart has no chooser: the summary's buttons pay the whole cart one way. A line whose saved method isn't offered any
  // more (a MANA choice kept from another session) goes back to the one it is.
  const fallback = view && refusal?.code === "methodNotAllowed" && line.method && line.method !== view.primary ? view.primary : null;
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
          {offMarket ? (
            <Alert tone="info" className="shop-cartline__off-market">
              <OffMarketNote href={href} rollout={rollout} unsold={isEthereumItemLine(line)} />
            </Alert>
          ) : over ? (
            <span className="shop-cartline__unavailable">
              <Icon name="warning-fill" size={24} className="shop-cartline__warn" />
              {gone ? changeText(gone) : "Out of stock"}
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
        {view && !over && !offMarket ? <PaymentNote view={view} option={option} chainId={manaChain} disabled={disabled} onRetry={onRetry} /> : null}
        {max !== null && isMint && !over && !stockChangeShown && max > 0 && max <= 10 ? <span className="shop-cartline__stock">{max} left</span> : null}
        {shownChanges.map((c, i) => (
          <Alert key={`${c.kind}-${i}`} tone="warning" className="shop-cartline__note">
            {changeText(c)}
          </Alert>
        ))}
        {favorite.failure ? (
          <Alert tone="error" className="shop-cartline__note">
            {favorite.failure}
          </Alert>
        ) : null}
        {shownRefusal ? (
          <Alert tone="warning" className="shop-cartline__note">
            {refusalText(shownRefusal)}
          </Alert>
        ) : null}
        {fallback && !over ? (
          <Button variant="text" size="sm" className="shop-cartline__toggle" onClick={() => onMethod(fallback)} disabled={disabled}>
            {fallback === "credits" ? "Pay with Credits" : "Pay with MANA"}
          </Button>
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
