// from: marketplace@f3956826:webapp/src/components/AssetPage/SaleActionBox/BuyNFTButtons/BuyNFTButtons.tsx,
//       webapp/src/components/BuyPage/PriceHasChanged/PriceHasChanged.tsx, webapp/src/modules/order/sagas.ts
//       (EXECUTE_ORDER), webapp/src/modules/vendor/decentraland/OrderService.ts (execute)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Buying a token listed on the legacy on-chain order contract (LAND parcels and estates, NAME resales,
// classic wearable resales) from its token page. MANA only: no credit price, no top-up, no credits+MANA.
// The cart cannot settle a single-asset order call, so this is the token page's own purchase: a web3
// wallet on the signed account, the MANA allowance for the legacy marketplace, then `executeOrder` at the
// order's exact price. On Polygon the relay sends both, whatever network the wallet is on; when it says that
// it sent nothing, the buyer may pay the fee of that step. On Ethereum the wallet sends them from there.
// A price that moved since the page's quote is shown and must be accepted; a broadcast that has not
// confirmed is pending, and one nobody can tell went out is said so: neither is sent again.

import { AttemptEndedError, type Exit } from "@shop/checkout/chain/attempts";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { CheckboxLabel, GeneralVerified, ShopEthereumNotice, ShopManaText } from "@dcl/one-ui";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { LEGACY_MARKETPLACE } from "@shop/market/lib/contracts";
import { useTxWatch, type TxLook } from "../../market/components/useTxWatch";
import { lookAtPurchase, type SentPurchase } from "../../market/purchase/lookAtPurchase";
import { orderSellerPermission, type OrderFound } from "../../market/purchase/sellerPermission";
import { CHECKING_SELLER, SELLER_STOP, useSellerPermission } from "../../market/purchase/useSellerPermission";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import { invalidateAfterPurchase } from "@shop/checkout/lib/after-purchase";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { removeSentToken } from "@shop/cart/sentToken";
import { relayLimitText } from "@shop/checkout/lib/errors";
import { chainLabel, gasTokenSymbol, isPolygon, type ChainId } from "@shop/model/chain";
import { formatMana, type ManaWei } from "@shop/model/money";
import type { CartLineDisplay } from "@shop/model/purchase";
import {
  CompleteBody,
  DialogAsset,
  DialogBody,
  DialogButton,
  DialogCtas,
  DialogLinkButton,
  DialogNote,
  DialogShell,
  DialogWarning,
  ErrorBody,
  PendingBody,
  useLeaveHold,
  type DialogBalance,
} from "../../checkout/components/CheckoutDialog";
import { useShopServices } from "../../checkout/services";
import { PayFeeBody, payOffer, type PayOffer } from "../../market/components/payFee";
import { retryOf, TryAgainBody } from "../../market/components/tryAgain";
import { DialogHint } from "../../market/components/tokenDialog";
import { CANT_COMPLETE, MetaTransactionError, MIN_RELAYED_SALE_WEI, relayRejectsCall } from "../../market/lib/metaTx";
import { earlierUntold, ALLOWANCE_CLEARED, APPROVAL_CONFIRMED, EarlierMayRunError, ListingEndedError, endedText, isTxReverted, noFundsForFee, OutcomeUnknownError, purchaseFailure, stillPending, WALLET_ON_ANOTHER_ACCOUNT, type PurchaseFailure, type WaitOptions } from "../../market/lib/tx";
import { readBoughtToken } from "../../market/lib/arrivals";
import { confirmBought, followSent, inMyItems, startBuying, stopBuying, usePurchases } from "../../market/lib/confirmed-sales";
import { executeLegacyOrder } from "../../market/purchase/executeOrder";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { isNameRegistrar } from "@shop/land/contracts";
import { BoughtNameCtas, useAssignName } from "../../names/AssignName";
import type { ChainReader } from "@dcl/one-ui/apps/shop/land/evm";
import { purchaseStopped, stoppedByReport } from "../reportedToken";
import { useKeptFromReviewer } from "../lib/reviewer";
import { useEstateAsShown } from "../lib/useEstateAsShown";
import { manaNetworkOf } from "../../market/components/kit";
import { CHECKING_MANA, ManaPaymentNote, useManaPayment } from "./ManaPayment";
import { CHECKING_FEE, useWalletFee, WalletFeeNote } from "./WalletFee";
import { ManaPurchaseSteps, movedTo, purchaseFrame, purchaseOf, purchaseStatus, type PurchaseUnderWay } from "./ManaPurchaseSteps";
import type { LegacyOrderRef } from "@shop/detail/api";
import { landCategoryOf } from "@shop/land/contracts";
import { heldManaRate, manaUsd, newCheckoutId, reportPurchaseCompleted, reportSafely, reportPurchaseEnded, reportPurchaseStopped, tokenLine, useBuyWindowOpened } from "../../market/lib/funnelEvents";

export type LegacyOrderBuyProps = {
  name: string;
  /** How the page shows the token (its picture, rarity, category and creator): the dialog's item. Its name alone without it. */
  display?: CartLineDisplay;
  contractAddress: string;
  tokenId: string;
  order: LegacyOrderRef;
  /** The server's MANA quote the page showed; the order's own price is what settles. */
  quoted: ManaWei | null;
  onClose(): void;
  onDone?(txHash: string): void;
  /** The sale was sent and is still confirming, or may have been (null): the dialog stays on its notice, and the page may read the token again. */
  onPending?(txHash: string | null): void;
  wait?: WaitOptions;
  /** An Estate's parcels as the page shows them: it is sold only with these. */
  parcels?: readonly { x: number; y: number }[];
  /** Reads the Estate registry (defaults to the node's read relay for its chain). */
  reader?: ChainReader;
  /** The page moved to another asset or listing since this dialog opened: it asks for review again instead of buying. */
  changed?: boolean;
  /** The page read that it isn't on sale any more. */
  gone?: boolean;
  /** The token was reported as stolen: nothing more is asked for either. */
  reported?: boolean;
  /** Who opened it (`useReviewer`): anyone else who signs in meanwhile never sees it. */
  openedBy?: string;
  /** How often a purchase still confirming is looked at; tests shorten it. */
  watchMs?: number;
};

type Step = "approval" | "sale";

/** What the relay's refusal says when it leaves its buyer nothing to pay for. */
function relayFailure(e: MetaTransactionError, step: Step): string {
  const limit = relayLimitText(e);
  if (limit) return `${limit} Nothing was bought.`;
  if (step === "approval" && relayRejectsCall(e)) return `${CANT_COMPLETE} Nothing was bought.`;
  if (step === "approval") return "Authorizing the Marketplace with no network fee isn't available right now, so nothing was bought.";
  if (relayRejectsCall(e)) return "The purchase can't go through now: the listing may have been sold or removed. Nothing was bought.";
  return "Buying with no network fee isn't available right now. Nothing was bought.";
}

/**
 * `note`: what was still confirming before the purchase did, so Buy has one step less.
 */
type Phase =
  | { kind: "review"; note?: string }
  | PurchaseUnderWay
  /** The relay sent nothing of `step`, and the buyer may send it from the wallet and pay the fee. `again`: the purchase's own retry, chosen before its approval stopped. */
  | { kind: "pays"; step: Step; offer: PayOffer; again?: Exit }
  /** An earlier `step` may still run: it goes once more only if the buyer chooses to try again. `again`: as above. */
  | { kind: "warned"; step: Step; exit: Exit; again?: Exit }
  /**
   * `step` may have gone out: nothing here sends it again. `relayed`: the relay had it, so no wallet's activity shows it.
   * `check`: whether an earlier one still may, read again with nothing sent or asked.
   */
  | { kind: "unknown"; step: Step; relayed: boolean; wait?: string; check?: () => Promise<boolean> }
  | { kind: "success"; txHash: string }
  /** `busy`: another request for it is being made, so it isn't known yet that it failed. */
  | (Extract<PurchaseFailure, { kind: "error" }> & { busy?: boolean })
  | (Exclude<PurchaseFailure, { kind: "error" }> & { look: () => Promise<TxLook> });

/** The listing is gone, or its purchase would fail or failed, after an earlier purchase whose end wasn't known: that one may have taken it. */
const MAY_BE_BOUGHT = "This listing is no longer available. Check My Items to see if you bought it.";

/** `check`: an earlier purchase may still run, so this one is closed until it is over. */
const unknownTitle = ({ step, relayed, check }: { step: Step; relayed: boolean; check?: unknown }) => (check && step === "sale" ? "Check your last try" : !relayed ? "Check your wallet" : step === "sale" ? "Check My Items" : "Authorization not confirmed");

/** How many reviews this page has opened: each one's number tells its check from the others'. */
let openings = 0;

export default function LegacyOrderBuy({ name, display, contractAddress, tokenId, order, quoted, onClose, onDone, onPending, wait, parcels, reader, changed: listingChanged = false, gone = false, reported = false, openedBy, watchMs }: LegacyOrderBuyProps) {
  const wallet = useShopWallet();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { cart } = useShopServices();
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
  const [accepted, setAccepted] = useState(false);
  // Each Buy press is a confirmation with a review token of its own (`@shop/model/review`): revoked for good on the first
  // change of the listing, and when the dialog goes. The approval and the sale each read it right before the wallet is asked.
  const kept = useKeptFromReviewer(openedBy, phase.kind === "working" || phase.kind === "pending" || phase.kind === "approval-pending", onClose);
  const changed = listingChanged || gone || reported || kept;
  const reportedNow = useRef(reported);
  reportedNow.current = reported;
  const attempts = useReviewAttempts(changed);
  // An Estate is bought bound to the composition the page shows: its registry fingerprint, read with its parcels.
  const estate = useEstateAsShown({ contractAddress, tokenId, parcels, reader });
  const chainId = order.chainId as ChainId;
  const network = chainLabel(chainId);
  const price = BigInt(order.price) as ManaWei;
  const moved = quoted !== null && quoted !== price;
  const provider = wallet.session.kind === "web3" ? (wallet.host?.provider?.() ?? null) : null;
  // On Polygon the buyer only signs, on any network: the relay sends it.
  const relays = isPolygon(chainId);
  const wrongNetwork = !relays && !!provider && wallet.chainId !== null && wallet.chainId !== chainId;
  const blocked = !provider
    ? "Connect a web3 wallet with MANA to buy this."
    : wallet.accountMismatch
      ? WALLET_ON_ANOTHER_ACCOUNT
      : estate.blocked;
  const listing = [chainId, order.marketplaceAddress.toLowerCase(), contractAddress.toLowerCase(), tokenId, order.price, order.id];
  // The order this dialog found on chain, held to by its purchase: another one may take its place at the same price. The check
  // that finds it is this dialog's own, never one another opening started.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- one for each listing the page shows
  const { found, opening } = useMemo(() => ({ found: {} as OrderFound, opening: ++openings }), [listing.join("|")]);
  const seller = useSellerPermission([...listing, opening], () =>
    orderSellerPermission({ chainId, marketplace: order.marketplaceAddress, contractAddress, tokenId, price: BigInt(order.price), id: order.id, found }),
  );
  const ended = gone && !reported;
  const stopped = ended ? "moved" : changed || blocked ? null : seller.stop;
  const ready = !changed && !blocked && !stopped && !estate.changed && (relays || wallet.chainId === chainId) && (!moved || accepted);
  const busy = phase.kind === "working";
  // The MANA that pays, on the order's network: the head's balance.
  const mana = useManaPayment(provider ? wallet.account : null, chainId, price);
  // The ETH that pays the network fee on Ethereum: Buy waits while it falls short, never while it can't be told. The order as
  // an email account would buy it, an Estate with the fingerprint read with the parcels the page shows.
  const fee = useWalletFee(
    provider && !blocked && !estate.changed ? { kind: "legacy", order: { contractAddress, tokenId, price: order.price, chainId, marketplaceAddress: order.marketplaceAddress }, fingerprint: estate.fingerprint ?? null } : null,
    provider ? wallet.account : null,
    chainId,
  );
  const manaNetwork = manaNetworkOf(chainId);
  // Who bought it: the wallet may move to another account while the last screen waits.
  const buyer = useRef<string | null>(null);
  // Whether an earlier purchase of it was found whose end isn't known: from then on, this dialog never says that nothing was bought.
  const overEarlier = useRef(false);
  const token = { chainId, contractAddress, tokenId };
  // My Items shows it at once, from what this dialog saw (market/lib/arrivals.ts), unless its buyer left meanwhile.
  const [recorded, setRecorded] = useState(false);
  const purchases = usePurchases();
  const arriving = recorded && buyer.current && inMyItems(purchases, token, buyer.current) ? ` ${name} is yours. You can find it in My Items.` : "";
  const close = () => {
    if (!busy) onClose();
  };
  const isName = isNameRegistrar(contractAddress);
  // The token as its purchase events name it, at the order's price.
  const sold = () => tokenLine({ contract: contractAddress, tokenId, category: display?.category ?? landCategoryOf(contractAddress)?.category ?? (isName ? "ens" : null), priceWei: price, usd: manaUsd(price, heldManaRate(qc, chainId)) });
  useBuyWindowOpened(sold());
  const assign = useAssignName(phase.kind === "success" && isName ? { name, account: buyer.current } : null, close);
  // What stopped the purchase may be over by now, or not: the seller's permission is read again with it.
  const retry = () => {
    seller.again();
    setPhase({ kind: "review" });
  };
  const [checking, setChecking] = useState(false);
  /** Whether the earlier purchase may still run. Once it can't, its owner reviews this one again from data read anew. */
  async function checkAgain(check: () => Promise<boolean>) {
    if (checking) return;
    setChecking(true);
    const open = await check().catch(() => true);
    setChecking(false);
    if (open) return;
    seller.again();
    setPhase({ kind: "review" });
  }
  useLeaveHold(busy);

  // Names this press of the buy button on its purchase events; none for a purchase found already sent.
  const checkoutId = useRef<string | null>(null);
  /** Why it failed, true also when an earlier purchase of it bought it. */
  const told = (message: string) => (overEarlier.current ? message.replace(/\b(nothing) was bought\b/gi, "$1 new was bought") : message);

  /** An earlier purchase of it may have gone through: what it spent and bought is read again. */
  function mayBeBought(): Phase {
    invalidateAfterPurchase(qc, { contractAddress, tokenId });
    return { kind: "error", message: MAY_BE_BOUGHT, final: true };
  }

  function bought(hash: string) {
    setPhase({ kind: "success", txHash: hash });
    reportSafely(() => reportPurchaseCompleted({ checkoutId: checkoutId.current ?? newCheckoutId(), lines: [sold()], paymentType: "mana", transactionHash: hash }));
    // The order spent MANA: the balances, the token and the buyer's lists are read again.
    invalidateAfterPurchase(qc, { contractAddress, tokenId });
    if (buyer.current && confirmBought({ kind: "token", contractAddress, tokenId, hash, tradeId: null }, buyer.current, chainId)) {
      setRecorded(true);
      readBoughtToken(qc, buyer.current, token);
    }
    onDone?.(hash);
  }

  /**
   * `paid`: the step the buyer chose to send from the wallet (`paying`) and pay the fee for. `exits`: the retry chosen of each,
   * once warned that an earlier one may still go through.
   */
  async function buy({ paid, paying, exits = {} }: { paid?: Step; paying?: Eip1193Provider; exits?: Partial<Record<Step, Exit>> } = {}) {
    const from = paying ?? provider;
    if (!ready || !mana.covers || fee.short || fee.reading || seller.reading || !from || busy || !wallet.account) return;
    checkoutId.current = newCheckoutId();
    const spender = LEGACY_MARKETPLACE[chainId]?.address ?? null;
    setPhase(purchaseOf({ name, price, chainId, spender: spender ?? order.marketplaceAddress, paysToAuthorize: paid === "approval" }));
    let sent: string | null = null;
    let step: Step = "sale";
    buyer.current = wallet.account;
    if (exits.sale) overEarlier.current = true;
    startBuying(token, wallet.account);
    const asked: SentPurchase = { chainId, buyer: wallet.account, price, token: { contractAddress, tokenId }, spender };
    try {
      const hash = await executeLegacyOrder({
        provider: from,
        account: wallet.account,
        review: attempts.begin(exits.approval),
        again: exits.sale,
        order: { id: order.id, contractAddress, tokenId, price: order.price, chainId: order.chainId, marketplaceAddress: order.marketplaceAddress },
        found,
        ...(estate.fingerprint ? { fingerprint: estate.fingerprint } : {}),
        paid,
        onPhase: (next) => setPhase((now) => movedTo(next, now)),
        onStep: (next) => void (step = next),
        onSubmitted: (h) => {
          sent = h;
          removeSentToken(cart, asked.buyer, { chainId, contractAddress, tokenId });
        },
        wait,
      });
      bought(hash);
    } catch (e) {
      if (relays && !sent) {
        // Nothing here follows this purchase any more: no page keeps the token as one being bought.
        const ended = (next: Phase) => {
          stopBuying({ chainId, contractAddress, tokenId }, asked.buyer);
          setPhase(next);
        };
        const again = (step as Step) === "approval" ? exits.sale : undefined;
        const offer = payOffer(e);
        if (offer) return ended({ kind: "pays", step, offer, again });
        const exit = retryOf(e);
        if (e instanceof EarlierMayRunError && step === "sale") overEarlier.current = true;
        if (exit) return ended({ kind: "warned", step, exit, again });
        if (e instanceof OutcomeUnknownError) {
          // The MANA may be spent, and the token bought.
          invalidateAfterPurchase(qc, { contractAddress, tokenId });
          if (step === "sale") onPending?.(null);
          return ended({ kind: "unknown", step, relayed: e.relayed, wait: e.wait, check: e instanceof EarlierMayRunError ? e.check : undefined });
        }
        if (e instanceof AttemptEndedError) {
          // The earlier one may have bought it.
          invalidateAfterPurchase(qc, { contractAddress, tokenId });
          return ended({ kind: "unknown", step, relayed: true });
        }
        if (earlierUntold(e)) return ended({ kind: "error", busy: true, message: e.message });
        if (e instanceof MetaTransactionError || noFundsForFee(e)) void reportPurchaseStopped(e, undefined, checkoutId.current);
        if (e instanceof MetaTransactionError) return ended(overEarlier.current && step === "sale" && relayRejectsCall(e) ? mayBeBought() : { kind: "error", message: told(relayFailure(e, step)) });
        if (noFundsForFee(e)) return ended({ kind: "error", message: told(`You don't have enough ${gasTokenSymbol(chainId)} for the network fee. Nothing was bought.`) });
      }
      const failure = purchaseFailure(stoppedByReport(e, reportedNow.current), sent);
      // Sold while an earlier purchase of it could still go through, or failed on chain after it: that one may have bought it.
      const doubted = overEarlier.current && failure.kind === "error" && ((e instanceof ListingEndedError && !e.approvalSent) || (!!sent && isTxReverted(e)));
      // An approval may have confirmed and been paid for in the purchase that failed: the fee is read again, for Try again
      // and for the dialog opened again alike. One still confirming is read again once it ends.
      if (failure.kind === "error") {
        fee.reread();
        stopBuying(token, asked.buyer);
        void reportPurchaseStopped(e, undefined, checkoutId.current);
      }
      setPhase(doubted ? mayBeBought() : failure.kind === "error" ? { ...failure, message: told(failure.message) } : { ...failure, look: () => lookAtPurchase(failure, asked) });
      if (failure.kind === "pending") {
        // The sale sent but not confirmed: the MANA is probably spent, so the balances are read again here too.
        invalidateAfterPurchase(qc, { contractAddress, tokenId });
        followSent(token, failure.txHash, asked.buyer);
        onPending?.(failure.txHash);
      }
    }
  }

  const shown: CartLineDisplay = display ?? { name };
  const frame = phase.kind === "working" ? purchaseFrame(phase) : null;
  const balance: DialogBalance = { mana: mana.held, network: manaNetwork };
  const confirming = phase.kind === "pending" || phase.kind === "approval-pending" ? phase : null;
  useTxWatch(
    confirming && `${confirming.kind}:${confirming.txHash}`,
    () => confirming!.look(),
    (end) => {
      if (!confirming) return;
      if (end !== "confirmed") {
        // A transaction that failed on chain still paid its fee.
        fee.reread();
        if (buyer.current) stopBuying(token, buyer.current);
        // One replaced in the wallet says nothing of the listing, nor of the earlier one.
        if (overEarlier.current && confirming.kind === "pending") return setPhase(end === "dropped" ? { kind: "unknown", step: "sale", relayed: false } : mayBeBought());
        if (confirming.kind === "pending") void reportPurchaseEnded("reverted", undefined, checkoutId.current);
        setPhase({ kind: "error", message: told(endedText(confirming.kind, end)) });
      } else if (confirming.kind === "pending") bought(confirming.txHash);
      // The purchase itself is the buyer's to confirm again: the listing may have changed while the approval confirmed. Its
      // fee did: the approval is spent.
      else {
        fee.reread();
        setPhase({ kind: "review", note: confirming.clears ? ALLOWANCE_CLEARED : APPROVAL_CONFIRMED });
      }
    },
    watchMs,
  );
  // What is read out as the purchase moves: each wallet step, an approval or a sale still confirming, the purchase done.
  // Failures and a moved price are announced as alerts where they are drawn.
  const status =
    phase.kind === "working"
      ? purchaseStatus(phase)
      : confirming
        ? stillPending(confirming)
        : phase.kind === "unknown"
          ? "We couldn't tell how it ended."
          : phase.kind === "success"
            ? `Purchase complete.${arriving}`
            : phase.kind === "review" && phase.note && !ended
              ? phase.note
              : phase.kind === "review" && ready && mana.reading
                ? CHECKING_MANA
                : phase.kind === "review" && ready && fee.reading
                  ? CHECKING_FEE
                  : phase.kind === "review" && ready && seller.reading
                    ? CHECKING_SELLER
                    : "";
  const txUrl = confirming ? explorerTxUrl(chainId, confirming.txHash) : null;
  const switching = wallet.pendingChainId !== null;
  const myItems = () => navigate(myItemsRouteFor([shown.category]));
  if (typeof document === "undefined" || kept) return null;
  if (assign.dialog) return assign.dialog;
  // Nothing to buy here any more: the same screen an email account gets (EthereumPay.tsx).
  if (estate.changed) return <ShopEthereumNotice reason="estate-changed" onClose={onClose} />;
  // Why it can't be bought from here now.
  const stops = (
    <>
      {changed && !ended ? <DialogWarning testId="purchase-changed">{purchaseStopped(reported)}</DialogWarning> : null}
      {blocked && !ended ? <DialogWarning>{blocked}</DialogWarning> : null}
      {stopped ? <DialogWarning testId="seller-permission">{stopped === "moved" && overEarlier.current ? MAY_BE_BOUGHT : SELLER_STOP[stopped]}</DialogWarning> : null}
    </>
  );
  return createPortal(
    <DialogShell
      title={phase.kind === "success" ? "Purchase complete!" : phase.kind === "error" ? "Oops! Something went wrong" : phase.kind === "warned" ? "Check your last try" : phase.kind === "unknown" ? unknownTitle(phase) : (frame?.title ?? "Buy Item")}
      titleIcon={phase.kind === "success" ? <GeneralVerified size={32} /> : undefined}
      subject={name}
      titled={frame?.titled}
      balance={balance}
      testId="legacy-order-buy"
      busy={busy}
      onClose={close}
      tall={busy && !frame?.titled}
      phase={phase.kind}
      status={status}
    >

      {phase.kind === "review" ? (
        <DialogBody>
          {moved && !ended ? (
            <DialogWarning alert testId="order-price-moved">
              <CheckboxLabel
                checked={accepted}
                onCheckedChange={setAccepted}
                label={
                  <>
                    The price changed from <b><ShopManaText network={manaNetwork} amount={formatMana(quoted!, { group: true })} /></b> to <b><ShopManaText network={manaNetwork} amount={formatMana(price, { group: true })} /></b>. Buy at the new price.
                  </>
                }
              />
            </DialogWarning>
          ) : null}
          {phase.note && !ended ? <DialogNote>{phase.note}</DialogNote> : null}
          <DialogAsset display={shown} priceCredits={0} priceMana={{ network: manaNetwork, wei: price }} testId="order-asset" priceTestId="order-price" />
          {stopped ? null : <ManaPaymentNote payment={mana} chainId={chainId} relayed={relays && price >= MIN_RELAYED_SALE_WEI} feeShort={fee.short} />}
          {stopped ? null : <WalletFeeNote fee={fee} chainId={chainId} manaShort={mana.short !== null} />}
          {stops}
          {!blocked && !stopped && wrongNetwork ? (
            <DialogWarning testId="order-network">
              Your wallet is on <b>{chainLabel(wallet.chainId!)}</b>. This purchase runs on <b>{network}</b>.
            </DialogWarning>
          ) : null}
          <DialogCtas stack={!blocked && !stopped && wrongNetwork}>
            <DialogButton variant="secondary" onClick={close}>
              {stopped === "off" || stopped === "moved" ? "Close" : "Cancel"}
            </DialogButton>
            {stopped === "off" || stopped === "moved" ? null : stopped === "unread" ? (
              <DialogButton variant="primary" onClick={seller.again} data-testid="order-check-again">
                Try again
              </DialogButton>
            ) : !blocked && wrongNetwork ? (
              <DialogButton variant="primary" disabled={switching} onClick={() => void wallet.switchTo(chainId)} data-testid="order-switch">
                {switching ? "Confirm in your wallet…" : `Switch to ${network}`}
              </DialogButton>
            ) : (
              <DialogButton variant="primary" onClick={() => void buy()} disabled={!ready || !mana.covers || fee.short} loading={ready && (mana.reading || fee.reading || seller.reading)} data-testid="order-buy">
                Buy
              </DialogButton>
            )}
          </DialogCtas>
        </DialogBody>
      ) : null}

      {phase.kind === "working" ? <ManaPurchaseSteps purchase={phase} /> : null}

      {phase.kind === "pays" ? (
        <PayFeeBody
          testId="order-pays"
          chainId={chainId}
          offer={phase.offer}
          unavailable={phase.step === "approval" ? "Authorizing the Marketplace with no network fee isn't available right now, and nothing was sent." : "Buying with no network fee isn't available right now, and nothing was sent."}
          disabled={!ready || !mana.covers || seller.reading}
          onLater={close}
          onFails={(error) => setPhase(phase.step === "sale" && overEarlier.current ? mayBeBought() : { kind: "error", message: told(relayFailure(error, phase.step)) })}
          onEnds={() => setPhase({ kind: "review" })}
          send={(paying) => void buy({ paid: phase.step, paying, exits: { sale: phase.again, [phase.step]: phase.offer.call.exit } })}
          readTimeoutMs={wait?.readTimeoutMs}
          after={
            <>
              {phase.step === "approval" ? <DialogHint>This only authorizes the Marketplace. You buy {name} in the next step.</DialogHint> : null}
              {mana.short !== null || mana.failed ? <ManaPaymentNote payment={mana} chainId={chainId} /> : null}
              {stops}
            </>
          }
        >
          <DialogAsset display={shown} priceCredits={0} priceMana={{ network: manaNetwork, wei: price }} testId="order-asset" priceTestId="order-price" />
        </PayFeeBody>
      ) : null}

      {phase.kind === "warned" ? (
        <TryAgainBody testId="order-warned" check="wait" exit={phase.exit} chainId={chainId} onClose={close} onRetry={() => void buy({ exits: { sale: phase.again, [phase.step]: phase.exit } })} onEnds={() => setPhase({ kind: "review" })} stopped={changed || blocked || stopped ? stops : null}>
          <DialogAsset display={shown} priceCredits={0} priceMana={{ network: manaNetwork, wei: price }} testId="order-asset" priceTestId="order-price" />
        </TryAgainBody>
      ) : null}

      {phase.kind === "unknown" ? (
        <PendingBody
          testId="order-unknown"
          wait={phase.wait}
          text={
            phase.step === "sale" && phase.check
              ? `Your last try to buy ${name} may still go through, so you can't buy it again yet. Look in My Items, or check again later. Other listings aren't affected.`
              : phase.step === "sale"
                ? `We couldn't tell whether you bought ${name}. ${phase.relayed ? "Wait a few minutes and check My Items" : "Check your wallet's activity and My Items"} before you try again.`
                : `We couldn't tell whether the authorization went out, so nothing was bought. ${phase.relayed ? "Wait a few minutes" : "Check your wallet's activity"} before you try again.`
          }
        >
          <DialogCtas>
            <DialogButton variant={phase.check ? "secondary" : "primary"} onClick={close}>
              Close
            </DialogButton>
            {phase.check ? (
              <DialogButton variant="primary" loading={checking} onClick={() => void checkAgain(phase.check!)}>
                Check again
              </DialogButton>
            ) : null}
          </DialogCtas>
        </PendingBody>
      ) : null}

      {confirming ? (
        <PendingBody text={stillPending(confirming)} testId="order-pending" checking>
          <DialogCtas stack={!!txUrl}>
            <DialogButton variant="secondary" onClick={close}>
              Close
            </DialogButton>
            {txUrl ? (
              <DialogLinkButton variant="primary" href={txUrl} target="_blank" rel="noreferrer">
                View transaction
              </DialogLinkButton>
            ) : null}
          </DialogCtas>
        </PendingBody>
      ) : null}

      {/* A listing that changed while the wallet asked can't be bought again from here: Close, and review it again. */}
      {phase.kind === "error" ? <ErrorBody headline={phase.busy ? "" : undefined} message={phase.message} closeLabel={changed || phase.final ? "Close" : undefined} onClose={close} onRetry={changed || phase.final ? undefined : retry} /> : null}

      {phase.kind === "success" ? (
        <CompleteBody
          testId="order-complete"
          lines={[{ key: "order", display: shown, quantity: 1 }]}
          ctas={
            isName ? (
              <BoughtNameCtas assign={assign.action} onMyItems={myItems} onClose={close} />
            ) : (
              <DialogCtas stack>
                <DialogButton variant="secondary" onClick={close}>
                  Continue shopping
                </DialogButton>
                <DialogButton variant="primary" onClick={myItems}>
                  Go to my items
                </DialogButton>
              </DialogCtas>
            )
          }
        >
          Your purchase was successful!{arriving}
        </CompleteBody>
      ) : null}
    </DialogShell>,
    document.body,
  );
}
