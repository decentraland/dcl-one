// from: shop@2d3bf62:app/src/pages/Cart.tsx (+ Cart.styles.ts, components/EmptyState, the Top band, Panel/PanelHead
//       "Cart: N Items" + Fitting Room, the Purchase Summary card, the "Goes with your cart" / "You might also
//       like" rails); supersedes v2 ui3/src/marketplace/pages/MkCheckout.tsx and the cart/checkout pages of
//       sites (marketplace.cart.tsx, marketplace.checkout.tsx)
import accessibility from "../ShopAccessibility.module.css";

import { useEffect, useId, useMemo, useRef, useState, type ReactElement } from "react";
import { Link, useLocation, useNavigate } from "react-router";

import { Alert, Button, useShopQuery, ShopGlyph as Icon, GeneralLeftArrow } from "@dcl/one-ui";
import Rail from "../discovery/components/Rail";
import SuggestedForYouRow, { RAIL_SIZE as CART_RAIL_SIZE, useSuggestedForYou } from "../discovery/components/SuggestedForYouRow";
import { fetchCatalogByIds, fetchRelatedItems, fetchShopItems } from "@shop/discovery/api";
import { catalogNetwork, type CatalogItem } from "@shop/discovery/lib/catalogItem";
import { suggestedHiddenReason } from "@shop/discovery/lib/suggestionEvents";

import FittingRoom from "../detail/components/FittingRoom";
import { clearTopUpHandoffs } from "../credits/returns";
import { saveReceipt, type SuccessNavState } from "../history/receipt";
import { shortAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { chargeForQuote, creditsCeil, creditsFloor, mulMana, ZERO_CENTS, type ManaWei, type UsdCents } from "@shop/model/money";
import { manaNetworkOf } from "../market/components/kit";
import { manaChainOf } from "@shop/payment/rule";
import { SHOP_BASE } from "@shop/route-aliases";
import { settlementChainId } from "@/data/lib/shop/checkout/chain/config";
import CartCheckoutModal, { paymentUnderWay, type CartCheckoutPhase, type CheckoutLine, type FeeLine } from "./components/CartCheckoutModal";
import { authorizationOf, paymentSent, usePurchaseSteps } from "./components/PurchaseSteps";
import CartLineRow from "./components/CartLineRow";
import { LeaveHoldReleased } from "./components/CheckoutDialog";
import { ShopCartSummary as CartSummary } from "@dcl/one-ui";
import UnfinishedPurchase from "./components/UnfinishedPurchase";
import { ShopPaymentCtas as PaymentCtas } from "@dcl/one-ui";
import type { CartLine } from "@shop/model/purchase";
import { cartRails } from "@shop/checkout/lib/cart-rails";
import { EnsureQueryClient, useShopServices } from "./services";
import { mayStillBuy, partlyPaid, stoppedText } from "./stoppedText";
import { useMarketplace } from "@dcl/one-ui/apps/shop/capabilities";
import { groupInFlight } from "@shop/cart/machine";
import { PRIORITY_LINE_COUNT } from "@shop/cart/pictureConfig";
import { useReturningCredits } from "../credits/hooks";
import { CHECKOUT_SIGN_IN_HASH, useCheckout } from "./useCheckout";
import { useRailCheckout } from "./useRailCheckout";
import { roomForSummary } from "./roomForSummary";
import cartEmptyIllustration from "./assets/cart-empty.svg?url";
import { shopReads } from "@/data/lib/shop/reads";
import "./cartpage.css";
import { listingTypeFor } from "@shop/market/access-rule";

export type CartNavState = { resumeCheckout?: boolean; creditsAdded?: number };

function lineItemKey(line: { asset: { contract: string; token: { kind: string; itemId?: string } } }): string | null {
  return line.asset.token.kind === "item" && line.asset.token.itemId ? `${line.asset.contract.toLowerCase()}-${line.asset.token.itemId}` : null;
}

/** How many items the fallback row asks for: some may be in the cart already, and are left out. */
const UPSELL_READ = 24;

function CartUpsell({ lines, exclude }: { lines: CartLine[]; exclude: string[] }) {
  const personal = useSuggestedForYou(CART_RAIL_SIZE, { exclude });
  const personalHidden = suggestedHiddenReason({
    enabled: personal.enabled,
    hasSignal: personal.hasSignal,
    isLoading: personal.isLoading,
    isError: personal.isError,
    personalized: personal.result?.personalized,
    rowCount: personal.result?.data?.length ?? 0,
  });
  // The personal read runs again whenever the cart changes: until it answers, the row on screen stays.
  const [fallback, setFallback] = useState(false);
  if (!personal.isLoading && fallback !== (personalHidden !== null)) setFallback(!fallback);
  // Without the Marketplace (market/access.tsx) the upsell is creators' primary sales only, never a resale.
  const marketplace = useMarketplace("mana");
  // The last item added, as the page opened: a card of the row added to the cart leaves the row, and the rest stay put.
  const [anchor] = useState(() => lines.flatMap(({ asset: { chainId, contract, token } }) => (token.kind === "item" ? [{ chainId, contract, itemId: token.itemId }] : [])).at(-1));
  const generic = useShopQuery(
    fallback ? ["cart-upsell", anchor ?? null, marketplace ? "all" : "primary"] : null,
    async (signal) => {
      const reads = shopReads(signal);
      const listingType = listingTypeFor(marketplace);
      const related = anchor
        ? await fetchRelatedItems(anchor.contract, anchor.itemId, { first: UPSELL_READ, listingType, network: catalogNetwork(anchor) }, reads).catch(() => {
            signal.throwIfAborted();
            return [];
          })
        : [];
      return related.length > 0 ? related : (await fetchShopItems({ first: UPSELL_READ, listingType, onSale: true }, reads)).items;
    },
    { staleMs: 60_000 },
  );
  if (!fallback) {
    return (
      <div className="shop-cart__upsell" data-testid="cart-personal-upsell">
        <SuggestedForYouRow exclude={exclude} title="Goes with your cart" first={CART_RAIL_SIZE} />
      </div>
    );
  }
  const skip = new Set(exclude);
  const upsell = (generic.data ?? []).filter((i) => !(i.itemId && skip.has(`${i.contractAddress.toLowerCase()}-${i.itemId}`))).slice(0, CART_RAIL_SIZE);
  if (upsell.length === 0 && !generic.isLoading) return null;
  return (
    <div className="shop-cart__upsell">
      <Rail title="You might also like" items={upsell} loading={generic.isLoading} source="related" testId="carousel" variant="collection" />
    </div>
  );
}

/** Upstream's "← Cart" over the band (Cart.styles.ts Crumbs, Back); hidden at 880px and below. */
function CartCrumbs({ onBack }: { onBack: () => void }) {
  return (
    <div className="shop-cart__crumbs">
      <Button variant="secondary" size="md" leadingIcon={<GeneralLeftArrow size={16} />} onClick={onBack} aria-label="Back from the Cart">
        Cart
      </Button>
    </div>
  );
}

function CartScreen() {
  const navigate = useNavigate();
  const manaReasonId = useId();
  const noticeId = useId();
  const location = useLocation();
  // Back as upstream's, except a cart opened first (a link, a new tab, the Explorer's memory router) goes to the
  // Shop rather than nowhere. The "default" key marks a router's first entry in both browser and memory routers.
  const goBack = () => (location.key !== "default" ? navigate(-1) : navigate(`${SHOP_BASE}/items`));
  const services = useShopServices();
  const nav = (location.state ?? {}) as CartNavState;
  const signedIn = location.hash === CHECKOUT_SIGN_IN_HASH;
  // The hand-off of a top-up or a sign-in is this visit's alone (useCheckout took it as the page mounted): left in the
  // history entry, a reload would start the checkout again with whatever the cart holds by then.
  useEffect(() => {
    if (!nav.resumeCheckout && !signedIn) return;
    navigate(`${location.pathname}${location.search}${signedIn ? "" : location.hash}`, { replace: true, state: { ...nav, resumeCheckout: undefined } });
  }, [nav, signedIn, navigate, location.pathname, location.search, location.hash]);
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [fitting, setFitting] = useState<CatalogItem[] | null>(null);
  const [fittingBusy, setFittingBusy] = useState(false);

  // The cart as last drawn with its lines. A finished purchase takes them out of the cart before the receipt's page has
  // loaded, so until then this stays on screen, its dialog included, instead of an empty cart.
  const drawn = useRef<ReactElement | null>(null);
  const [leaving, setLeaving] = useState<ReactElement | null>(null);

  const co = useCheckout({
    shopCheckout: "cart",
    autoConfirm: !!nav.resumeCheckout,
    signedIn,
    onComplete: (purchased, results, groups) => {
      const txs = groups.flatMap((g) => {
        const r = results[g.keyId];
        return r?.status === "confirmed" && r.txHash ? [{ hash: r.txHash, chainId: g.key.chainId, method: g.key.method }] : [];
      });
      const paidOn = new Map(groups.map((g) => [g.keyId, g.key.chainId]));
      const state: SuccessNavState = {
        items: purchased.map((p) => ({
          name: p.name,
          thumbnail: p.thumbnail,
          href: p.href,
          quantity: p.quantity,
          method: p.method,
          creator: p.creator,
          category: p.category,
          wearableCategory: p.wearableCategory,
          rarity: p.rarity,
          urn: p.urn,
          contractAddress: p.contractAddress,
          itemId: p.itemId,
          chainId: paidOn.get(p.keyId),
          ...(p.method === "credits" && p.credits !== undefined ? { credits: p.credits } : {}),
          ...(p.method === "mana" && paidOn.has(p.keyId) ? { manaNetwork: manaNetworkOf(paidOn.get(p.keyId)!) } : {}),
        })),
        txs,
        settled: true,
        ...(nav.creditsAdded ? { creditsAdded: nav.creditsAdded } : {}),
      };
      saveReceipt(state);
      setLeaving(drawn.current);
      navigate("/shop/success", { state, replace: true });
    },
  });

  const onHold = useReturningCredits(co.account);
  const unpaidCents = co.unpaid.reduce((sum, g) => sum + (g.total.method === "credits" ? g.total.charged : 0), 0);
  const returning = onHold && { ...onHold, enough: creditsCeil(Math.max(0, unpaidCents - (co.creditsBalance ?? 0)) as UsdCents) <= onHold.credits };
  const executorTopUp = Object.values(co.results).some((r) => r.status === "failed" && !!r.topUp);
  // A purchase that stopped on a failure (not a short balance, which opens the packs): upstream's failure panel, once.
  const [failure, setFailure] = useState<{ message: string | null; credits: boolean } | null>(null);
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !co.running) {
      const [keyId, failed] = Object.entries(co.results).find(([, r]) => r.status === "failed" && !r.topUp && !r.later) ?? [];
      const credits = co.checkout?.groups.find((g) => g.keyId === keyId)?.key.method === "credits";
      if (failed?.status === "failed") setFailure({ message: stoppedText(failed.failure, partlyPaid(co.checkout?.groups ?? [], co.results)), credits: credits && !mayStillBuy(failed.failure) });
    }
    wasRunning.current = co.running;
  }, [co.running, co.results, co.checkout]);
  const host = co.wallet.host;
  const inFlight = !!co.checkout && !!co.summary && !co.summary.complete;
  const lineUnitsOf = (l: (typeof co.lines)[number]) => (l.asset.token.kind === "item" ? l.quantity : 1);
  const units = co.lines.reduce((n, l) => n + lineUnitsOf(l), 0);
  // The payment that waits for its MANA to be authorized, by what it buys, then the same one until it ends.
  const steps = usePurchaseSteps(
    co.approval && authorizationOf(co.approval, co.partition?.groups ?? [], (id) => co.lines.find((l) => l.id === id)?.display.name),
    (given) => {
      const groups = co.checkout?.groups ?? [];
      const own = groups.find((g) => g.keyId === given.payment);
      // The last payment stays on its step until the success page takes its place.
      return co.running && !!own && (own.status === "authorizing" || groupInFlight(own) || groups.every((g) => g.status === "confirmed"));
    },
    co.session.kind === "web2",
  );
  const isGone = (id: string) => co.offMarket.includes(id) || (co.changesByLine[id] ?? []).some((c) => c.kind === "unavailable" || (c.kind === "insufficientStock" && c.available === 0));
  // The count is what the total prices: a line held back while access is pending counts in neither.
  const buyableUnits = co.lines.reduce((n, l) => n + (isGone(l.id) || co.heldBack.includes(l.id) ? 0 : lineUnitsOf(l)), 0);
  const allUnavailable = co.lines.length > 0 && co.lines.every((l) => isGone(l.id));
  const signedOut = co.session.kind === "signedOut";
  // One CTA per rail the balances support (upstream's PaymentCtas), priced off the lines' own offers.
  const buyable = co.lines.filter((l) => !isGone(l.id));
  const summaryRails = cartRails({
    lines: buyable,
    views: co.views,
    creditsBalance: co.creditsBalance,
    manaBalance: (co.railManaBalance ?? null) as ManaWei | null,
    manaChain: settlementChainId(),
    manaChainOf: (l) => {
      const offer = co.offers[l.id];
      return offer ? manaChainOf(offer) : l.asset.chainId;
    },
  });
  const rails = useRailCheckout(co, buyable, () => setTopUpOpen(true));
  const reviewing = co.review.kind === "changed" && co.reviewChanges.length > 0;
  const exclude = useMemo(() => co.lines.map(lineItemKey).filter((k): k is string => !!k), [co.lines]);
  const wearableKeys = co.lines.filter((l) => l.display.category === "wearable").map(lineItemKey).filter((k): k is string => !!k);

  async function openFitting() {
    if (wearableKeys.length === 0) return;
    setFittingBusy(true);
    try {
      const items = await fetchCatalogByIds(wearableKeys, shopReads());
      if (items.length > 0) setFitting(items);
    } catch {
    } finally {
      setFittingBusy(false);
    }
  }

  if (leaving) return <LeaveHoldReleased.Provider value>{leaving}</LeaveHoldReleased.Provider>;
  if (co.lines.length === 0 && !inFlight) {
    return (
      <main className="shop-cart" aria-labelledby="shop-cart-title">
        <div className="shop-cart__band">
          <CartCrumbs onBack={goBack} />
          <div className="shop-cart__inner">
            <h1 id="shop-cart-title" className={accessibility.visuallyHidden}>
              Cart
            </h1>
            <div className="shop-cart__empty" data-testid="cart-empty">
              <img className="shop-cart__empty-art" src={cartEmptyIllustration} alt="" aria-hidden />
              <div className="shop-cart__empty-text">
                <p className="shop-cart__empty-title">Nothing here... yet!</p>
                <p className="shop-cart__empty-body">Explore the Shop and discover your next favorite item.</p>
              </div>
              <Link to="/shop/items" className="shop-cart__empty-cta">
                Start shopping
              </Link>
            </div>
          </div>
        </div>
      </main>
    );
  }

  const working = co.running || rails.paying;
  const ctaLabel = working ? "Working…" : "Checkout";
  // The cart's total in whole Credits, for the red button to show, while it is also what a confirmation would charge: every
  // line paid in Credits, and none of them bought already by a checkout that stopped halfway. Signed out or short of
  // Credits the press charges nothing yet (it asks for sign-in, or opens the top-up); the figure is the cart's total.
  const creditsOnly = co.buysWholeCart && co.partition && co.partition.groups.length > 0 && co.partition.groups.every((g) => g.total.method === "credits") ? creditsFloor(co.partition.totals.credits.charged) : null;
  // A balance that could not be read prices no credits rail; the fallback would only guess, so it waits.
  const balanceUnknown = !signedOut && co.balanceError;
  const shownBlocks = signedOut ? [] : co.blocks.filter((b) => b.kind !== "creditsShort");
  const progress = shownBlocks.filter((b) => b.kind === "checking" || b.kind === "running");
  // What this page is sending is the running purchase, which says so itself.
  const sending = co.running ? shownBlocks.filter((b) => b.kind === "inFlight") : [];
  // What a notice over the cart says already isn't said again under the buttons, which point at its title.
  const titleIds = { account: `${noticeId}-account`, review: `${noticeId}-review`, prices: `${noticeId}-prices`, unfinished: `${noticeId}-unfinished` };
  const quotesOut = co.review.kind !== "outage" && co.quoteOutage.length > 0;
  const saidAbove: Partial<Record<(typeof shownBlocks)[number]["kind"], string>> = {
    ...(co.wallet.accountMismatch ? { accountMismatch: titleIds.account } : {}),
    ...(reviewing ? { priceChanged: titleIds.review, itemsChanged: titleIds.review } : {}),
    // What an earlier read found stays until the next one answers, and the outage holds it all.
    ...(co.review.kind === "outage"
      ? { outage: titleIds.prices, quoteOutage: titleIds.prices, priceChanged: titleIds.prices, itemsChanged: titleIds.prices, refused: titleIds.prices, methodNotAllowed: titleIds.prices }
      : {}),
    ...(quotesOut ? { quoteOutage: titleIds.prices } : {}),
    ...(inFlight && !co.running ? { inFlight: titleIds.unfinished } : {}),
  };
  const above = [...new Set(shownBlocks.flatMap((b) => saidAbove[b.kind] ?? []))];
  const held = shownBlocks.filter((b) => !progress.includes(b) && !sending.includes(b) && !saidAbove[b.kind]);
  // A line the cart doesn't sell has its own reason, once signed in.
  const noneLeft = allUnavailable && (signedOut || co.offMarket.length === 0);
  const reasons = [
    ...(balanceUnknown ? ["Your Credits balance can't be loaded right now. Try again in a moment."] : []),
    ...(noneLeft ? ["None of these items are available anymore. Remove them to keep shopping."] : []),
    // That each item can't be bought as it is goes without saying then.
    ...held.filter((b) => !noneLeft || b.kind !== "refused").map((b) => b.text),
  ];
  // Why the MANA the account holds can't pay: it explains that button alone, and holds no other.
  const manaShortfall = signedOut ? null : summaryRails.manaShortfall;
  const manaReason = manaShortfall ? (held.find((b) => b.kind === "manaHeld")?.text ?? "Your MANA balance doesn't cover this cart.") : null;
  if (manaReason && !reasons.includes(manaReason)) reasons.push(manaReason);
  // An email account whose sign-in can't sign has one way on. A wallet's own menu connects it again.
  const signInAgain = co.session.kind === "web2" && held.some((b) => b.kind === "reconnect") ? co.wallet.host?.onSignIn : undefined;
  // What holds every rail: a short Credits balance doesn't (its button opens the top-up), nor MANA a web2 account can't
  // pay now (the Credits rail moves its lines to Credits; the MANA rail can't confirm until the MANA is covered).
  const railBlockers = co.blocks.filter((b) => b.kind !== "creditsShort" && b.kind !== "manaHeld");
  // MANA held where the generic Checkout can change nothing: it puts each line back on its default way to pay, so it
  // waits when every default is MANA (a bundle, a resale), or when every line is already on its default and no Credits
  // shortfall would open their top-up. A line saved off its Credits default keeps it, for the Credits or their top-up.
  const onDefaults = co.lines.every((l) => l.method == null || l.method === co.views[l.id]?.primary);
  const manaOnlyHeld =
    co.blocks.some((b) => b.kind === "manaHeld") &&
    (co.lines.every((l) => (co.views[l.id]?.primary ?? "mana") === "mana") || (onDefaults && !co.blocks.some((b) => b.kind === "creditsShort")));
  // With Credits to pay with, a short MANA balance doesn't hold the purchase: it is said, and asks nothing.
  const manaAlone = manaReason !== null && reasons.length === 1 && summaryRails.rails.length > 0 && !rails.notice;

  // The cart's checkout dialog (upstream's CartCheckoutModal): the progress while the purchase runs (with the steps of a
  // payment whose MANA has to be authorized), the failure once it stops, the packs when the Credits fall short.
  const sent = !!co.checkout?.groups.some((g) => g.status === "submitted" || g.status === "pending");
  const feeLines: FeeLine[] = (co.fee?.lines ?? []).map(({ line, quote, quantity }) => ({
    id: line.id,
    display: line.display,
    quantity,
    priceCredits: quote.method === "credits" ? creditsFloor(chargeForQuote(quote.quoted) ?? quote.quoted) : 0,
    ...(quote.method === "mana" ? { priceMana: { network: manaNetworkOf(co.fee!.offer.call.chainId as ChainId), wei: mulMana(quote.amount, quantity) ?? quote.amount } } : {}),
  }));
  const dialogPhase: CartCheckoutPhase | null = co.fee
    ? { kind: "fee", choice: co.fee, lines: feeLines, mana: co.railManaBalance as ManaWei | null }
    : steps
    ? {
        kind: "steps",
        steps,
        sent: !!co.checkout?.groups.some((g) => g.keyId === steps.asked.payment && paymentSent(g)),
        managed: co.session.kind === "web2",
        mana: co.railManaBalance as ManaWei | null,
      }
    : co.running
      ? { kind: "processing", stage: sent ? "completing" : "preparing", payment: co.settling ? null : paymentUnderWay(co.checkout?.groups ?? []) }
      : failure
        ? { kind: "error", ...failure }
        : co.topUp && (topUpOpen || executorTopUp)
          ? { kind: "nofunds", shortfall: Math.max(1, creditsCeil(co.topUp.shortCents)) }
          : null;
  // The lines the Credits pay, which are what the packs top up: a line paid in MANA (a LAND resale) is not short of them.
  const checkoutLines: CheckoutLine[] = buyable.flatMap((l) => {
    const view = co.views[l.id];
    const credits = view?.options.find((o) => o.method === "credits");
    if (!view || (l.method ?? view.primary) !== "credits" || credits?.charge == null) return [];
    return [{ id: l.id, display: l.display, priceCredits: creditsFloor(credits.charge), quantity: lineUnitsOf(l) }];
  });

  drawn.current = (
    <main className="shop-cart" aria-labelledby="shop-cart-title">
      <div className="shop-cart__band">
        <CartCrumbs onBack={goBack} />
        <div className="shop-cart__inner">
          <div className="shop-cart__notices">
            {co.wallet.accountMismatch && co.wallet.signInUnknown ? (
              <Alert
                tone="warning"
                role="alert"
                title={<span id={titleIds.account}>Sign in again to continue</span>}
                actions={host?.onSignIn ? <Button size="sm" variant="secondary" onClick={() => host.onSignIn?.()}>Sign in</Button> : undefined}
              >
                You're signed in as {shortAddress(co.account ?? "")}, but we can't confirm your purchase with that account here.
              </Alert>
            ) : co.wallet.accountMismatch ? (
              <Alert
                tone="warning"
                role="alert"
                title={<span id={titleIds.account}>Your wallet switched accounts</span>}
                actions={host?.onSwitchAccount ? <Button size="sm" variant="secondary" onClick={host.onSwitchAccount}>Sign in with this wallet</Button> : undefined}
              >
                You're signed in as {shortAddress(co.account ?? "")}, but your wallet is on {shortAddress(co.wallet.walletAccount ?? "")}. Items go to the signed-in account, so sign in again with the wallet's account or switch the wallet back.
              </Alert>
            ) : null}
            {reviewing ? (
              <Alert tone="warning" title={<span id={titleIds.review}>Something changed since you added it</span>} actions={<Button size="sm" variant="secondary" onClick={co.acceptChanges}>Accept the changes</Button>}>
                Review the items marked below. New prices are only charged after you accept them.
              </Alert>
            ) : null}
            {co.review.kind === "outage" ? (
              <Alert tone="warning" role="alert" title={<span id={titleIds.prices}>Prices can't be checked right now</span>} actions={co.review.reason === "failed" ? <Button size="sm" variant="secondary" onClick={co.revalidate}>Try again</Button> : undefined}>
                Your cart and each item's way to pay are kept. Nothing can be bought until prices and availability are confirmed{co.review.reason === "no-quote-route" ? " by the Shop" : ""}.
              </Alert>
            ) : null}
            {quotesOut ? (
              <Alert tone="warning" role="alert" title={<span id={titleIds.prices}>{co.quoteOutage.length > 1 ? "Credits and MANA prices are unavailable right now" : co.quoteOutage[0] === "credits" ? "The Credits price is unavailable right now" : "The MANA price is unavailable right now"}</span>} actions={<Button size="sm" variant="secondary" onClick={co.revalidate}>Try again</Button>}>
                Each item keeps its way to pay. Items priced right now can't be bought until the price is back; nothing moves to another way to pay.
              </Alert>
            ) : null}
            {inFlight && !co.running ? (
              <UnfinishedPurchase
                titleId={titleIds.unfinished}
                payments={co.checkout!.groups}
                unpaid={co.unpaid}
                notTaken={co.notTaken}
                results={co.results}
                lines={co.lines}
                canSendAgain={!!services.locks}
                managed={co.session.kind === "web2"}
                canResume={co.canResume}
                signedIn={!!co.account}
                returning={returning}
                onCheckAgain={() => void co.checkAgain()}
                onResume={() => void co.resume()}
                onDismiss={() => void co.discardCheckout()}
              />
            ) : null}
            {co.settlementIssues?.unsupported.length ? (
              <Alert tone="info" title="Some items finish on their own page">
                NAME registrations, rentals and older listings are bought from the item's page. The rest of the cart can be bought here.
              </Alert>
            ) : null}
          </div>

          <div className="shop-cart__body">
            <div className="shop-cart__left">
              <section className="shop-cart__panel" aria-labelledby="shop-cart-title">
                <div className="shop-cart__panelhead">
                  <Button className="shop-cart__panelback" variant="text" iconOnly round={32} iconSize={20} onClick={goBack} aria-label="Go back">
                    <GeneralLeftArrow aria-hidden="true" />
                  </Button>
                  <h1 id="shop-cart-title" className="shop-cart__title">
                    Cart: {units} {units === 1 ? "Item" : "Items"}
                  </h1>
                  {wearableKeys.length > 0 ? (
                    <Button variant="secondary" size="md" leadingIcon={<Icon name="fitting-room" size={20} />} onClick={() => void openFitting()} disabled={co.running || fittingBusy}>
                      Fitting Room
                    </Button>
                  ) : null}
                </div>

                <div className="shop-cart__lines" aria-label="Items in your cart">
                  {co.lines.map((line, i) => (
                    <CartLineRow
                      key={line.id}
                      line={line}
                      priority={i < PRIORITY_LINE_COUNT}
                      offer={co.offers[line.id] ?? null}
                      view={co.views[line.id] ?? null}
                      changes={co.changesByLine[line.id] ?? []}
                      refusal={co.refusedByLine[line.id]}
                      disabled={co.running || rails.paying}
                      onMethod={(m) => co.setMethod(line.id, m)}
                      onQuantity={(q) => co.setQuantity(line.id, q)}
                      onRemove={() => co.remove(line.id)}
                      onRetry={co.revalidate}
                      offMarket={co.offMarket.includes(line.id)}
                    />
                  ))}
                </div>

                <div className="shop-cart__utils">
                  <Button variant="text" size="sm" onClick={co.clear} disabled={co.running || rails.paying}>
                    Clear cart
                  </Button>
                </div>
              </section>
            </div>

            <aside ref={roomForSummary} className="shop-cart__side" aria-label="Purchase summary">
              <h2 className="shop-cart__subtitle">Purchase Summary</h2>
              <div className="shop-cart__sidebody">
                <CartSummary partition={co.partition} units={buyableUnits} />
                <PaymentCtas
                  rails={signedOut ? [] : summaryRails.rails}
                  creditsPrice={working ? null : creditsOnly}
                  creditsLabel={summaryRails.rails.length > 1 ? (working ? "Working…" : "Buy with Credits") : ctaLabel}
                  // Signed out it asks for sign-in first; otherwise each line goes back on its default way to pay.
                  creditsFallback={balanceUnknown ? null : { label: ctaLabel, onClick: () => (signedOut ? void co.confirm() : rails.fallback()) }}
                  manaShortfall={manaShortfall}
                  manaShortfallReasonId={manaReasonId}
                  busyReasonId={above.join(" ") || undefined}
                  // dcl-one keeps its guards: a price change to accept, an outage, a gone line or a wallet on
                  // another account holds every rail. A short balance does not: its button opens the top-up.
                  busy={working || allUnavailable || (!signedOut && (railBlockers.length > 0 || manaOnlyHeld))}
                  working={working}
                  onPay={rails.pay}
                />
                {rails.notice || reasons.length > 0 ? (
                  <Alert
                    tone={manaAlone ? "info" : "warning"}
                    actions={
                      signInAgain ? (
                        <Button size="sm" variant="secondary" onClick={() => signInAgain()} data-testid="cart-sign-in-again">
                          Sign in
                        </Button>
                      ) : undefined
                    }
                  >
                    {rails.notice ? <span className="shop-cart__repriced" data-testid="cart-repriced">{rails.notice}</span> : null}
                    {reasons.length > 0 ? (
                      // The Alert's message is a paragraph, which takes no list element.
                      <span className="shop-cart__reasons" role="list" aria-label={manaAlone ? "Why you can't pay with MANA" : "Why you can't confirm yet"}>
                        {reasons.map((reason) => (
                          <span key={reason} role="listitem" id={reason === manaReason ? manaReasonId : undefined}>
                            {reason}
                          </span>
                        ))}
                      </span>
                    ) : null}
                  </Alert>
                ) : signedOut ? (
                  <Alert tone="info">You'll be asked to sign in first.</Alert>
                ) : null}
                {progress.map((b) => (
                  <p key={b.kind} className="shop-cart__msg">
                    {b.text}
                  </p>
                ))}
              </div>
            </aside>
          </div>
        </div>
      </div>

      <CartUpsell lines={co.lines} exclude={exclude} />

      {fitting ? <FittingRoom items={fitting} onClose={() => setFitting(null)} /> : null}

      {dialogPhase ? (
        <CartCheckoutModal
          phase={dialogPhase}
          lines={checkoutLines}
          balance={co.balanceError ? null : creditsFloor(co.creditsBalance ?? ZERO_CENTS)}
          onClose={() => {
            if (dialogPhase.kind === "error") setFailure(null);
            else {
              setTopUpOpen(false);
              co.dismissTopUp();
            }
          }}
          // Nothing to run again while something else holds the cart (a wallet, a price to accept): no Try again then.
          onRetry={
            co.canResume
              ? () => {
                  setFailure(null);
                  void co.resume();
                }
              : undefined
          }
          onLeave={co.stashForTopUp}
          onLeaveFailed={clearTopUpHandoffs}
          onCheckout={(s) => {
            // The hand-off stashed before is this order's: another order's grant never pays this cart.
            co.bindTopUp(s.orderId);
            if (s.url) services.openExternal(s.url);
            else navigate(`/shop/credits?order=${encodeURIComponent(s.orderId)}`);
          }}
        />
      ) : null}
    </main>
  );
  // Under the same parent as the kept one, which React then leaves mounted.
  return <LeaveHoldReleased.Provider value={false}>{drawn.current}</LeaveHoldReleased.Provider>;
}

export default function CartPage() {
  return (
    <EnsureQueryClient>
      <CartScreen />
    </EnsureQueryClient>
  );
}
