// from: shop@3a322cf9:app/src/components/BuyModal/modal.styles.ts (the shell both checkout dialogs share),
//       app/src/components/BuyModal/BuyModal.tsx (the head, the item row, the no-funds screen, the failure panel),
//       app/src/components/CartCheckoutModal/CartCheckoutModal.tsx (Processing's counted step, NoFunds' line list),
//       app/src/components/CreditPackPicker/CreditPackPicker.tsx, app/src/components/Icons/WarningTriangleIcon.tsx,
//       app/src/intl/en.json (buyModal, cartCheckout)
// The checkout dialogs' shell, shared as upstream's modal.styles is: Buy now's (detail/components/BuyModal.tsx), the
// cart's (CartCheckoutModal.tsx) and the resale ones (LegacyOrderBuy.tsx, LandTradeBuy.tsx). The shell is `Modal`'s
// purchase layout, which holds the dialog's behaviour (focus moves in and back, Tab stays inside, Escape closes); the
// kit adds the browser asking before a purchase being sent is left, and the screens the dialogs draw: the balance line,
// an item, the packs that finish a purchase the Credits fall short of, the progress and the failure panel.
import { ReviewEndedError, type ReviewToken } from "@shop/model/review";
import {
  Children,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";

import { useBalance, useCreditPacks, useReturningCredits } from "../../credits/hooks";
import { PacksFailed } from "../../credits/PacksFailed";
import { CARD_CLOSED, cardPurchasesOf, cardRefusal } from "@shop/credits/credits";
import { useCardSwitch } from "../../credits/cardSwitch";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { isIapMode } from "@dcl/one-ui/apps/shop/iap";
import { MAX_OFFER_PACKS, offerablePacks } from "@shop/credits/packs";
import { createPackCheckout } from "@dcl/one-ui/apps/shop/credits/payments";
import { reportBuyCreditsPrompted, reportBuyCreditsStarted, reportRedirectedToStripe, sentBeforeLeaving } from "../../market/lib/funnelEvents";
import { Alert, Button, CartItem, CreditsPack, CurrencyTip, DclLogo, ItemLabel, ItemThumb, Modal, ProgressBar, ShopCatalogueCreditsAmount, ShopCatalogueManaAmount, ShopConfetti, ShopManaMark, Skeleton, ShopManaText, cardRarity, shopCreditsCoinUrl, shopModalIllustrationErrorUrl, Spinner, useMediaQuery } from "@dcl/one-ui";
import { CreditsOnHoldText } from "./CreditsOnHold";
import { flapGlyph, useCartCreator } from "./itemRow";
import { chainLabel, isPolygon, type ChainId } from "@shop/model/chain";
import { formatMana, type ManaWei } from "@shop/model/money";
import type { CartLineDisplay } from "@shop/model/purchase";
import { Link } from "react-router";
import { friendlyError } from "@shop/checkout/lib/errors";
import { useShopServices } from "@dcl/one-ui/apps/shop/checkout/services";
import styles from "./CheckoutDialog.module.css";


const TEXT = {
  balance: "My Credits Balance:",
  manaBalance: "My MANA Balance:",
  titledManaBalance: "MANA balance:",
  insufficient: "Insufficient Funds.",
  needToBuy: "You will need to buy",
  toPurchaseOne: "to purchase this item.",
  toPurchaseMany: "to purchase these items.",
  packs: "Choose a Credits pack",
  packsLoading: "Loading Credits packs…",
  cancel: "Cancel",
  buy: "Buy",
  buyCredits: "Buy Credits",
  errorHeadline: "We couldn't complete your purchase this time.",
  errorBody: "Please try again.",
  tryAgain: "Try again",
  itemFallback: "Item",
  packsFailed: "Couldn't start the Credits checkout — please try again.",
  inApp: "Get Credits in the Decentraland app, then come back to finish this purchase.",
} as const;

/**
 * True around a finished purchase kept on screen while its receipt's page loads: its dialog is still drawn as running, but
 * nothing is, so the page can be left.
 */
export const LeaveHoldReleased = createContext(false);

/**
 * While `busy`, the browser asks before the page is left, which would leave a purchase being sent unwatched. Each dialog
 * calls it, not its shell: Buy now asks from its press of Buy, and the cart only once the payment is authorized. It changes
 * with the screen, before that is drawn: a purchase shown as running already asks, and one shown as over no longer does.
 */
export function useLeaveHold(busy: boolean) {
  const released = useContext(LeaveHoldReleased);
  useLayoutEffect(() => {
    if (!busy || released) return;
    const hold = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Older Chromium and some web views prompt only when this is set.
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", hold);
    return () => window.removeEventListener("beforeunload", hold);
  }, [busy, released]);
}

/** Whether the focus was lost from `dialog`: to the page (a focused control removed) or onto one of its own controls disabled. */
function focusLost(dialog: HTMLElement): boolean {
  const active = document.activeElement as (HTMLElement & { disabled?: boolean }) | null;
  return active === null || active === document.body || (active !== dialog && dialog.contains(active) && active.disabled === true);
}

/**
 * Tab and Shift+Tab stay on the dialog's own controls: from its last to its first and back, from the dialog itself to its
 * first or last, and with no control at all (a purchase on its way) on the dialog. A native modal dialog lets Tab leave
 * for the browser's own controls past its last one, where a reader in the middle of a purchase would lose it.
 */
function trapTab(dialog: HTMLElement, e: KeyboardEvent<HTMLElement>) {
  if (e.key !== "Tab" || e.defaultPrevented) return;
  // A dialog of its own opened inside (a wallet's, rendered as a child of the checkout, in a portal or not): React
  // brings its key presses here too, and its Tab is its own.
  if (!(e.target instanceof Element) || e.target.closest("dialog") !== dialog) return;
  const focusable = [...dialog.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')];
  if (focusable.length === 0) {
    e.preventDefault();
    dialog.focus({ preventScroll: true });
    return;
  }
  const first = focusable[0]!;
  const last = focusable[focusable.length - 1]!;
  const at = focusable.indexOf(document.activeElement as HTMLElement);
  if (at === -1) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  } else if (e.shiftKey && at === 0) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && at === focusable.length - 1) {
    e.preventDefault();
    first.focus();
  }
}

/**
 * The checkout dialogs' shell: `Modal`'s purchase layout (Figma `shop-purchase-modal` with its `shop-modal-header`),
 * holding the title, the close button (gone while a purchase runs, when Escape and the backdrop do nothing either), the
 * balance line and one body per phase. `Modal` moves the focus in and back, makes the page inert and closes an open tip
 * on Escape before the dialog; the shell keeps Tab on the dialog's controls. The dialog itself takes the first focus, as
 * it did before this shell, so a reader starts at its name.
 */
export function DialogShell(props: {
  /** The title the design draws: "Buy Item", "Purchase complete!". */
  title: string;
  /** The 32px icon before the title (the verified mark of "Purchase complete!"), decorative. */
  titleIcon?: ReactNode;
  /** What is bought, read after the title in the dialog's name ("Buy Item — Nacho Hat") and not drawn. */
  subject?: string;
  /** The balance line under the title. Without it the header holds the title alone. */
  balance?: DialogBalance;
  testId: string;
  busy: boolean;
  onClose(): void;
  /** Both true unless given: a step whose loss costs the buyer the purchase is left by its close button. */
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  /** The processing and loading screens keep the card's full height. */
  tall?: boolean;
  /** The packs that finish a purchase need the design's wider card (791px). */
  wide?: boolean;
  /**
   * Drawn as Figma's web-modal with a title bar (the Modal's `titled` layout: the bar's line from edge to edge, the children
   * 24px from the sides), as the offer dialogs are designed, instead of the purchase modal.
   */
  titled?: boolean;
  phase?: string;
  method?: boolean;
  /**
   * What the purchase is doing, announced as it changes: a status region kept mounted for the dialog's life, so each
   * step (the wallet asked, an approval or a sale still confirming, the purchase complete) is read out. Given by the
   * dialogs that announce through it.
   */
  status?: string;
  /** An info box that whichever screen shows says over its buttons, after its own words. */
  notice?: ReactNode;
  /** Where the focus goes as it closes, when that isn't what had it as it opened. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  // The status region stays empty through the dialog's first paint, then holds the current status: a region inserted with
  // its text already in it (the cart's dialog opening on a running purchase) is not read out, and an effect alone runs in
  // the same task as the click that opened the dialog. A step that ends before that paint is never read.
  const [painted, setPainted] = useState(false);
  useEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setPainted(true));
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  // The dialog element, read from the content: `Modal` keeps its own ref. It is the first focus, and where a lost focus
  // comes back to.
  const dialogRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const setContent = useCallback((element: HTMLDivElement | null) => {
    contentRef.current = element;
    if (element) dialogRef.current = element.closest("dialog");
  }, []);
  // A screen that replaces the focused action (Buy, as the wallet is asked; Try again) takes the focus with it, to the
  // page; one that disables it (a pack being ordered, the network switch while the wallet asks) leaves the focus on a
  // control no key reaches. Either way it comes back to the dialog before the next key, whichever component's update
  // caused it, so the dialog watches its own content rather than its own renders. A dialog with another one open above
  // it is inert, so its focus() does nothing there and the dialog on top keeps the focus.
  const repair = useCallback(() => {
    const dialog = dialogRef.current;
    if (dialog && focusLost(dialog)) dialog.focus({ preventScroll: true });
  }, []);
  // On each of the shell's own renders, before the screen is drawn…
  useLayoutEffect(repair);
  // …and on any change to its content, whichever component made it, before the next key.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const observer = new MutationObserver(repair);
    observer.observe(dialog, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "hidden", "inert"] });
    return () => observer.disconnect();
  }, [repair]);
  return (
    <Modal
      layout={props.titled ? "titled" : "purchase"}
      title={
        <>
          {props.title}
          {props.subject ? (
            <>
              {" "}
              <span className={styles.sr}>{`— ${props.subject}`}</span>
            </>
          ) : null}
        </>
      }
      titleIcon={props.titleIcon}
      subtitle={props.balance ? <DialogBalanceLine balance={props.balance} testId={props.testId} titled={props.titled} /> : undefined}
      className={[styles.shell, props.titled ? styles.titled : null, props.wide ? styles.wide : null].filter(Boolean).join(" ")}
      dismissible={!props.busy}
      closeButton={!props.busy}
      closeOnBackdrop={props.closeOnBackdrop}
      closeOnEscape={props.closeOnEscape}
      initialFocusRef={dialogRef}
      returnFocusRef={props.returnFocusRef}
      onClose={props.onClose}
      onKeyDown={(e) => trapTab(e.currentTarget, e)}
      tabIndex={-1}
      data-shop-tokens=""
      data-testid={props.testId}
    >
      <div ref={setContent} className={styles.content} data-tall={props.tall || undefined} data-phase={props.phase} data-method={props.method || undefined}>
        {props.status !== undefined ? (
          <p className={styles.sr} role="status" aria-atomic="true" data-testid={`${props.testId}-status`}>
            {painted ? props.status : ""}
          </p>
        ) : null}
        <Notice.Provider value={props.notice}>{props.children}</Notice.Provider>
      </div>
    </Modal>
  );
}

/** A MANA purchase's network: its balance and its prices carry that network's MANA mark. */
export type DialogMana = { network: "ethereum" | "polygon" };

/**
 * The head's balance: the buyer's Credits, or their MANA on a MANA-only purchase's network. `null` when it can't be
 * read: a dash, never an amount.
 */
export type DialogBalance = { credits: number | null } | ({ mana: ManaWei | null } & DialogMana);

/**
 * The balance line under the title: the Credits, or the MANA on `mana`'s network for a purchase paid only in MANA. `titled`:
 * under the web modal's title, where the offer dialogs draw the MANA with a larger mark.
 */
export function DialogBalanceLine({ balance, testId, titled = false }: { balance: DialogBalance; testId: string; titled?: boolean }) {
  return (
    <span className={styles.balance} data-testid={`${testId}-balance`}>
      <span>{"mana" in balance ? (titled ? TEXT.titledManaBalance : TEXT.manaBalance) : TEXT.balance}</span>
      {"mana" in balance ? (
        <>
          <ShopManaMark network={balance.network} size={titled ? 16 : 12} className={titled ? styles.balanceMark : styles.balanceIco} />
          <span className={styles.balanceValue}>{balance.mana === null ? "—" : formatMana(balance.mana, { group: true })}</span>
        </>
      ) : balance.credits === null ? (
        // A balance that can't be read: the coin and a dash, and no amount for a screen reader to announce.
        <>
          <CurrencyTip currency="credits">
            {(ref) => <img ref={ref} src={shopCreditsCoinUrl} alt="" aria-hidden="true" className={styles.balanceIco} />}
          </CurrencyTip>
          <span className={styles.balanceValue}>—</span>
        </>
      ) : (
        <ShopCatalogueCreditsAmount credits={balance.credits} colour full className={`${styles.balanceValue} ${styles.balanceAmount}`} coinClassName={styles.balanceIco} />
      )}
    </span>
  );
}

/**
 * A warning (Figma `alert`, tone warning): a `status` that waits its turn, or an `alert` for what the buyer must act on
 * (a price that moved).
 */
export function DialogWarning({ testId, alert, title, children }: { testId?: string; alert?: boolean; title?: string; children: ReactNode }) {
  return (
    <Alert tone="warning" role={alert ? "alert" : "status"} title={title} data-testid={testId}>
      {children}
    </Alert>
  );
}

/** Too little MANA for the price on screen: what the account holds on the network that is paid, in place of how it is paid. */
export function ManaShortWarning({ balance, chainId }: { balance: ManaWei; chainId: ChainId }) {
  return (
    <DialogWarning testId="mana-short">
      You have <ShopManaText network={isPolygon(chainId) ? "polygon" : "ethereum"} amount={formatMana(balance, { group: true, decimals: 2 })} /> on <b>{chainLabel(chainId)}</b>, which doesn&apos;t cover this price.
    </DialogWarning>
  );
}

/** What a button says: something drawn, as the design system's Button requires. */
type Label = Exclude<ReactNode, null | undefined | boolean>;

/** A button set in a warning's text (the way back for a wallet), read as a link. */
export function DialogTextButton({ onClick, children }: { onClick(): void; children: Label }) {
  return (
    <Button variant="inline" type="button" onClick={onClick}>
      {children}
    </Button>
  );
}

/**
 * An item (Figma `cart-item` in the purchase modals): its item-card on its rarity's glow with the category flap, its name
 * (and units), its creator and its price, in Credits, or in MANA on its network (`priceMana`) for a purchase paid only in
 * MANA.
 */
export function DialogAsset({
  display,
  priceCredits,
  priceMana,
  quantity = 1,
  testId,
  priceTestId,
}: {
  display: CartLineDisplay;
  priceCredits: number;
  priceMana?: DialogMana & { wei: ManaWei };
  quantity?: number;
  /** The price's test id, where a dialog reads it: on the MANA or the Credits amount, whichever the row draws. */
  priceTestId?: string;
  testId?: string;
}) {
  const creator = useCartCreator(display.creator);
  return (
    <CartItem
      data-testid={testId}
      art={<ItemThumb image={display.thumbnail ?? undefined} rarity={cardRarity(display.rarity)} categoryIcon={flapGlyph(display)} className={styles.thumb} />}
      title={
        // The name gives way to the units, never the other way round.
        <span className={styles.nameRow}>
          <span className={styles.name} title={display.name}>
            {display.name || TEXT.itemFallback}
          </span>
          {quantity > 1 ? <span className={styles.qty}>{`× ${quantity}`}</span> : null}
        </span>
      }
      creator={creator}
      price={
        priceMana ? (
          <ShopCatalogueManaAmount wei={priceMana.wei} network={priceMana.network} markSize="lg" wrap testId={priceTestId} />
        ) : (
          <ShopCatalogueCreditsAmount credits={priceCredits * quantity} size="lg" colour full testId={priceTestId} />
        )
      }
    />
  );
}

/** Several items, one under the other; the dialog's body scrolls them. */
export function DialogAssetList({ children }: { children: ReactNode }) {
  return (
    <div className={styles.list} data-testid="dialog-lines">
      {children}
    </div>
  );
}

/**
 * Not enough Credits and no MANA that can pay: what the buyer is short, the items, and the packs that finish the
 * purchase (all of them when none does), the cheapest of those picked. Buy leaves for the pack checkout through the
 * caller's hand-off (`onLeave`, then `onCheckout` with the order it created); a dialog closed while the checkout is
 * being created never leaves.
 */
export function NoFundsBody(props: {
  /** The whole Credits the buyer must add. */
  shortfall: number;
  /** How many units the purchase holds: "this item" or "these items". */
  units: number;
  /** The items, as `DialogAsset`s (several in a `DialogAssetList`). */
  items: ReactNode;
  /**
   * The price is still being checked: the shortfall is the shown offer's, which the check may change (a lower price, an
   * item gone), so no pack can be bought until the check confirms the Credits still fall short.
   */
  checking?: boolean;
  /** A status line above the buttons (why the purchase waits). */
  notice?: ReactNode;
  testId: string;
  /**
   * The buyer's confirmation the pack checkout is for (`@shop/model/review`), begun at the click: read before the order is
   * created and again once it is. Ended by then, nothing leaves and the hand-off is dropped.
   */
  review(): ReviewToken;
  /** Leaves the hand-off; returns its attempt, which a failure drops. */
  onLeave(): string | null;
  onFailed(attempt: string | null): void;
  onCancel(): void;
  onCheckout(session: { orderId: string; url?: string }): void;
}) {
  const { client } = useShopServices();
  const { packs, isError: packsFailed, retry: retryPacks } = useCreditPacks();
  const offer = useMemo(() => offerablePacks((packs ?? []).slice(0, MAX_OFFER_PACKS), props.shortfall), [packs, props.shortfall]);
  const cover = offer.packs.find((p) => p.credits >= props.shortfall) ?? offer.packs[offer.packs.length - 1];
  const [picked, setPicked] = useState<string | null>(null);
  // One radio group per dialog.
  const packGroup = useId();
  const selectedId = picked ?? cover?.id ?? null;
  // Only a pack the offer still holds can be bought: when a new shortfall drops the buyer's pick, nothing is selected
  // until they pick again, rather than another pack they did not choose.
  const selected = offer.packs.find((p) => p.id === selectedId) ?? null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Back from Stripe through the browser's page cache, the page comes back as it was left: Buy pressed.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) setBusy(false);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  const mounted = useRef(true);
  useEffect(() => {
    // Set here too: StrictMode runs this effect's cleanup and then the effect again.
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const iap = isIapMode();
  // The node's card switch (`cardPurchases` on the buyer's balance read): off, the packs and Buy give way to a
  // line saying so, as in the app. A balance that can't be read leaves the node's own refusal to say so; one still
  // being read lets no pack be bought until it lands or `CARD_READ_BOUND_MS` passes, whichever is first.
  const { account } = useShopWallet();
  const balance = useBalance(account);
  // Told once per time the screen opens, once the balance is read or its read has failed.
  const prompted = useRef(false);
  const balanceRead = !account || !balance.isLoading;
  const balanceCredits = balance.data ? balance.data.credits : null;
  useEffect(() => {
    if (prompted.current || !balanceRead) return;
    prompted.current = true;
    void reportBuyCreditsPrompted({ from: props.testId === "cart-checkout" ? "cart_checkout" : "item_checkout", shortfall: props.shortfall, balanceCredits });
  }, [props.testId, props.shortfall, balanceRead, balanceCredits]);
  const card = useCardSwitch(!account || balance.isError ? "open" : cardPurchasesOf(balance.data), account);
  const closed = card === "paused" ? card : null;
  const noPacks = iap || closed != null;
  const cardPending = card === undefined;
  // Their own Credits coming back: enough of them, and there is nothing to buy but the wait.
  const returning = useReturningCredits(account);
  const waitCovers = returning !== null && returning.credits >= props.shortfall;
  const unread = packsFailed && !noPacks;

  async function buy() {
    // The Buy button's `disabled` is what stops a press; this only guards a call from anywhere else.
    if (!selected || props.checking || cardPending) return;
    setBusy(true);
    setError(null);
    const review = props.review();
    const leaving = props.onLeave();
    const pack = { usd: selected.usd, credits: selected.credits };
    void reportBuyCreditsStarted(pack);
    try {
      const session = await createPackCheckout(selected.id, review, client);
      // The report leaves before the page does, and is never waited for long.
      if (session.url && mounted.current && review.live()) await sentBeforeLeaving(reportRedirectedToStripe(session.orderId, pack));
      // The order's answer may come late: a dialog gone, or a review ended meanwhile, leaves for no checkout.
      if (!mounted.current || !review.live()) {
        props.onFailed(leaving);
        if (mounted.current) setBusy(false);
        return;
      }
      props.onCheckout(session);
    } catch (e) {
      props.onFailed(leaving);
      if (!mounted.current) return;
      // Ended while the order was created: the dialog already says why, and nothing is to be tried again here.
      if (e instanceof ReviewEndedError) {
        setBusy(false);
        return;
      }
      const refused = cardRefusal(e);
      setError(refused ? CARD_CLOSED[refused] : friendlyError(e, TEXT.packsFailed));
      setBusy(false);
    }
  }

  return (
    <DialogBody>
      {/* Figma `shop-purchase-modal` no-funds: the warning, the items, the packs sharing one row and the total. */}
      {unread ? (
        // One notice at a time: until the packs are read, what the buyer lacks is not what stops them.
        <PacksFailed />
      ) : waitCovers ? (
        <Alert tone="info" data-testid="credits-on-hold">
          <CreditsOnHoldText {...returning} />
        </Alert>
      ) : (
        <Alert tone="warning" data-testid={`${props.testId}-insufficient`}>
          {TEXT.insufficient} {TEXT.needToBuy} {`${props.shortfall.toLocaleString("en-US")} Credits`} {props.units > 1 ? TEXT.toPurchaseMany : TEXT.toPurchaseOne}
          {iap ? (
            // Credits are sold in the app there: the way forward, since this dialog offers no packs.
            <> {TEXT.inApp}</>
          ) : closed ? (
            <>
              {" "}
              <span data-testid={`${props.testId}-card-closed`} data-card={closed}>
                {CARD_CLOSED[closed]}
              </span>
            </>
          ) : null}
          {returning ? (
            <span data-testid="credits-on-hold">
              {" "}
              <CreditsOnHoldText {...returning} />
            </span>
          ) : null}
        </Alert>
      )}
      {props.items}
      {noPacks || unread ? null : !packs ? (
        // As many as the row takes and as tall as the packs and the total, so nothing moves once they are in.
        <>
          <div className={styles.packs} role="status" aria-label={TEXT.packsLoading} data-testid="credit-packs-loading">
            {Array.from({ length: MAX_OFFER_PACKS }, (_, i) => (
              <Skeleton key={i} className={styles.packWait} />
            ))}
          </div>
          <div className={styles.total} aria-hidden="true">
            <Skeleton className={styles.totalWait} />
            <Skeleton className={styles.totalWait} />
          </div>
        </>
      ) : (
        <>
          {/* A press on a pack is the buyer's pick, the one already ticked included (a radio's change event skips it):
              a new shortfall that drops it then leaves nothing ticked, rather than another pack they did not choose. */}
          <fieldset
            className={styles.packs}
            data-testid="credit-packs"
            onClick={(e) => {
              const pressed = e.target;
              if (pressed instanceof HTMLInputElement && pressed.type === "radio" && pressed.name === packGroup) setPicked(pressed.value);
            }}
          >
            <legend className={styles.sr}>{TEXT.packs}</legend>
            {offer.packs.map((p) => (
              <CreditsPack
                key={p.id}
                name={packGroup}
                value={p.id}
                checked={p.id === selectedId}
                onSelect={setPicked}
                credits={p.credits.toLocaleString("en-US")}
                usd={`($${p.usd.toFixed(2)})`}
              />
            ))}
          </fieldset>
          <div className={styles.total} data-testid="topup-total">
            <ShopCatalogueCreditsAmount credits={selected?.credits ?? 0} size="lg" colour full testId="topup-total-credits" />
            <span className={styles.totalUsd}>${(selected?.usd ?? 0).toFixed(2)} USD</span>
          </div>
        </>
      )}
      {error ? <Alert tone="error">{error}</Alert> : null}
      {props.notice}
      <DialogCtas>
        <DialogButton variant="secondary" onClick={props.onCancel}>
          {TEXT.cancel}
        </DialogButton>
        {noPacks ? null : unread ? (
          <DialogButton key="retry" variant="primary" onClick={retryPacks} data-testid={`${props.testId}-packs-retry`}>
            {TEXT.tryAgain}
          </DialogButton>
        ) : (
          <DialogButton key="buy" variant="primary" onClick={() => void buy()} disabled={busy || !selected || !!props.checking || cardPending} data-testid={`${props.testId}-topup`}>
            {TEXT.buyCredits}
          </DialogButton>
        )}
      </DialogCtas>
    </DialogBody>
  );
}

/** A screen's body; `processing` centres it in the card's full height, as the loading and progress screens are. */
export function DialogBody({ processing, testId, children }: { processing?: boolean; testId?: string; children: ReactNode }) {
  return (
    <div className={styles.body} data-processing={processing || undefined} data-testid={testId}>
      {children}
    </div>
  );
}

/** A line under the item, centred, in the design's body text: how the purchase is paid, say. */
export function DialogNote({ testId, children }: { testId?: string; children: ReactNode }) {
  return (
    <p className={styles.note} data-testid={testId}>
      {children}
    </p>
  );
}

/** The shell's `notice`, which each screen's buttons draw over them. */
const Notice = createContext<ReactNode>(null);

/** The phone layout of the stylesheet's `(max-width: 767px)` rules, which stacked buttons follow. */
export const PHONE = "(max-width: 767px)";

/**
 * The screen's buttons (Figma `shop-purchase-modal`'s Buttons), the main one last: side by side at the same width, 12px
 * apart, 32px under the body and 16px over the card's edge. With `stack`, for a label too long to share a phone's row
 * ("Switch to Ethereum", "View transaction"), a phone shows them one over the other with the main one on top, and first
 * in the document too, so the keyboard reaches them in the order they show, as `Modal`'s `stack-on-phone` does.
 */
export function DialogCtas({ stack = false, children }: { stack?: boolean; children: ReactNode }) {
  const phone = useMediaQuery(PHONE, false, stack);
  const notice = useContext(Notice);
  // Each button keeps its key in either order, so a resize moves it with its state and focus.
  const buttons = Children.toArray(children);
  return (
    <>
      {notice}
      <div className={styles.ctas} data-stack={stack || undefined}>
        {phone ? buttons.reverse() : buttons}
      </div>
    </>
  );
}

/** A dialog button's look: the main action (`primary`) or the other one beside it (Figma `secondary-light`). */
type Variant = "primary" | "secondary";
const LOOK = { primary: "primary", secondary: "secondaryLight" } as const;

/** A dialog button: the design system's lg Button, larger on a phone. `loading` while it waits for what it needs. */
export function DialogButton({ variant, children, ...rest }: { variant: Variant; children: Label; loading?: boolean; ref?: Ref<HTMLButtonElement> } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "dangerouslySetInnerHTML">) {
  return (
    <Button type="button" {...rest} size="lg" viewport="responsive" variant={LOOK[variant]}>
      {children}
    </Button>
  );
}

/** A link drawn as a dialog button (Go to backpack, the transaction). */
export function DialogLinkButton({ variant, href, children, ...rest }: { variant: Variant; href: string; children: Label } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "children" | "href" | "type" | "dangerouslySetInnerHTML">) {
  return (
    <Button {...rest} href={href} size="lg" viewport="responsive" variant={LOOK[variant]}>
      {children}
    </Button>
  );
}

/** The first price check: a spinner in the card's full height. */
export function LoadingBody() {
  return (
    <DialogBody processing>
      <span className={styles.spinner} aria-hidden="true" />
    </DialogBody>
  );
}

/**
 * A purchase sent and not confirmed yet: the logo, what to expect, and the screen's buttons. `checking`: the dialog keeps
 * asking the network, and says so with a spinner in the logo's place. `art`: a picture in the logo's place.
 */
export function PendingBody({ text, art = <DclLogo size={48} />, wait, testId, checking = false, children }: { text: ReactNode; art?: ReactNode; wait?: string; testId?: string; checking?: boolean; children: ReactNode }) {
  return (
    <DialogBody testId={testId}>
      <div className={styles.outcome}>
        {checking ? <Spinner variant="light" size={64} label="Checking with the network" /> : art}
        <p className={styles.outcomeText}>{text}{wait && ` ${wait}`}</p>
      </div>
      {children}
    </DialogBody>
  );
}

/**
 * Figma `shop-purchase-modal` processing: the 48px logo, then what is happening in heading/4 over the progress bar 8px
 * under it, indeterminate since a purchase's duration is unknown, and named by that text. `count`: which of several
 * payments it is ("1/2"), beside the bar; the dialog's status says it aloud. `children`: what can be done meanwhile.
 */
export function ProcessingBody({ text, count, children }: { text: string; count?: string; children?: ReactNode }) {
  const textId = useId();
  return (
    <DialogBody processing>
      <DclLogo size={48} />
      <div className={styles.progressGroup}>
        <div className={styles.processing} id={textId}>
          {text}
        </div>
        <ProgressBar aria-labelledby={textId} indeterminate valueLabel={count} className={styles.progress} />
      </div>
      {children}
    </DialogBody>
  );
}

/** A confirmed purchase on the success screen: what it is and how many were bought. */
export type CompletedLine = {
  key: string;
  display: Pick<CartLineDisplay, "name" | "thumbnail" | "rarity" | "category" | "wearableCategory">;
  quantity: number;
};

/**
 * Figma `shop-purchase-modal` success: the celebration over the whole viewport, the confirmed lines as Figma
 * `purchased-items` (each item-card with its NEW label, and its units past one), the line saying where they are, and the
 * screen's buttons (`ctas`). The cards are decorative; each line is read as its name and units.
 */
export function CompleteBody({ testId, lines, children, ctas }: { testId?: string; lines: CompletedLine[]; children: ReactNode; ctas: ReactNode }) {
  return (
    <DialogBody>
      <ShopConfetti className={styles.confetti} />
      <div className={styles.complete} data-testid={testId}>
        <ul className={styles.purchased} data-testid={testId ? `${testId}-lines` : undefined}>
          {lines.map((line) => (
            <li key={line.key} className={styles.purchasedLine}>
              <ItemThumb image={line.display.thumbnail ?? undefined} rarity={cardRarity(line.display.rarity)} categoryIcon={flapGlyph(line.display)} size={148} className={styles.purchasedThumb} />
              <ItemLabel variant="new" className={styles.newLabel} aria-hidden="true" />
              {line.quantity > 1 ? (
                <ItemLabel variant="amount" className={styles.amountLabel} aria-hidden="true">{`× ${line.quantity}`}</ItemLabel>
              ) : null}
              <span className={styles.sr}>{line.quantity > 1 ? `${line.display.name || TEXT.itemFallback}, × ${line.quantity}` : line.display.name || TEXT.itemFallback}</span>
            </li>
          ))}
        </ul>
        <p className={styles.outcomeText}>{children}</p>
      </div>
      {ctas}
    </DialogBody>
  );
}

/**
 * Figma `shop-purchase-modal` error: the modal illustration, what failed (`headline`, a purchase unless said) and why (the
 * generic line only when the cause is unknown), and a retry when there is one to make; `link`, a page that can clear it (another item whose purchase holds
 * this one, say).
 */
/** `closeLabel`: what the button that closes the dialog says, "Cancel" unless the dialog names it otherwise. */
/** `headline`: empty when it isn't known yet that it failed. `notice`: what else the buyer should know, over the buttons. */
export function ErrorBody({ headline = TEXT.errorHeadline, message, closeLabel = TEXT.cancel, onClose, onRetry, notice, link }: { headline?: string; message: ReactNode; closeLabel?: string; onClose(): void; onRetry?: () => void; notice?: ReactNode; link?: { href: string; label: string } }) {
  return (
    <DialogBody>
      <div className={styles.outcome} data-testid="buy-error">
        <img className={styles.illustration} src={shopModalIllustrationErrorUrl} alt="" width={60} height={60} />
        <p className={styles.outcomeText} role="alert">
          {headline ? <><span>{headline}</span> </> : null}
          {message ?? (onRetry ? TEXT.errorBody : null)}
        </p>
        {link ? (
          <Link className={styles.errorLink} to={link.href} data-testid="buy-error-link">
            {link.label}
          </Link>
        ) : null}
      </div>
      {notice}
      <DialogCtas>
        <DialogButton variant="secondary" onClick={onClose}>
          {closeLabel}
        </DialogButton>
        {onRetry ? (
          <DialogButton variant="primary" onClick={onRetry}>
            {TEXT.tryAgain}
          </DialogButton>
        ) : null}
      </DialogCtas>
    </DialogBody>
  );
}
