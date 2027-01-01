// from: marketplace@3bf3662f:webapp/src/components/AssetPage/SaleActionBox/BuyNFTButtons/BuyNFTButtons.tsx,
//       webapp/src/modules/order/sagas.ts (EXECUTE_ORDER for an order with a tradeId: accept the signed trade)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { CheckboxLabel, GeneralVerified, ShopEthereumNotice, ShopManaText } from "@dcl/one-ui";
import { marketplaceForTrade } from "@shop/market/lib/contracts";
import { useTxWatch, type TxLook } from "../../market/components/useTxWatch";
import { lookAtPurchase, type SentPurchase } from "../../market/purchase/lookAtPurchase";
import { tradeSellerPermission } from "../../market/purchase/sellerPermission";
import { CHECKING_SELLER, SELLER_STOP, useSellerPermission } from "../../market/purchase/useSellerPermission";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import { removeSentToken } from "@shop/cart/sentToken";
import { chainLabel, type ChainId } from "@shop/model/chain";
import { formatMana, type ManaWei } from "@shop/model/money";
import type { CartLineDisplay } from "@shop/model/purchase";
import { landCategoryOf } from "@shop/land/contracts";
import { heldManaRate, manaUsd, newCheckoutId, reportPurchaseCompleted, reportSafely, reportPurchaseEnded, reportPurchaseStopped, tokenLine, useBuyWindowOpened } from "../../market/lib/funnelEvents";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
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
import { ALLOWANCE_CLEARED, APPROVAL_CONFIRMED, endedText, purchaseFailure, stillPending, WALLET_ON_ANOTHER_ACCOUNT, type PurchaseFailure } from "../../market/lib/tx";
import { fetchTrade, plainListing, TRADE_ASSET, type Trade } from "../../market/lib/trades";
import { readBoughtToken } from "../../market/lib/arrivals";
import { confirmBought, followSent, inMyItems, startBuying, stopBuying, usePurchases } from "../../market/lib/confirmed-sales";
import { buyTradeWithMana } from "../../market/purchase/executeOrder";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { isNameRegistrar } from "@shop/land/contracts";
import { BoughtNameCtas, useAssignName } from "../../names/AssignName";
import { invalidateAfterPurchase } from "@shop/checkout/lib/after-purchase";
import { purchaseStopped, stoppedByReport } from "../reportedToken";
import { useKeptFromReviewer } from "../lib/reviewer";
import { useEstateAsShown } from "../lib/useEstateAsShown";
import { manaNetworkOf } from "../../market/components/kit";
import { CHECKING_MANA, ManaPaymentNote, useManaPayment } from "./ManaPayment";
import { CHECKING_FEE, useWalletFee, WalletFeeNote } from "./WalletFee";
import { ManaPurchaseSteps, movedTo, purchaseFrame, purchaseOf, purchaseStatus, type PurchaseUnderWay } from "./ManaPurchaseSteps";

type LandTradeBuyProps = {
  name: string;
  /** How the page shows the LAND (its picture and category): the dialog's item. Its name alone without it. */
  display?: CartLineDisplay;
  tradeId: string;
   quoted: ManaWei;
  onClose(): void;
  onDone?(txHash: string): void;
  /** The sale was sent and is still confirming: the dialog stays on its notice, and the page may read the LAND again. */
  onPending?(txHash: string): void;
   loadTrade?: (tradeId: string) => Promise<Trade>;
  /** The LAND on sale, as its page's queries key it: a purchase reads that token again, not every token. */
  land?: { contractAddress: string; tokenId: string };
  /** An Estate's parcels as the page shows them: it is sold only with these. */
  parcels?: readonly { x: number; y: number }[];
  /**
   * The page has moved from the order the buyer opened this on (another trade, price, network or token): Buy stays off
   * and the press's token (`@shop/model/review`) is revoked for good. Buying it takes closing and confirming again.
   */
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

/** `note`: what was still confirming before the purchase did, so Buy has one step less. */
type Phase =
  | { kind: "review"; note?: string }
  | PurchaseUnderWay
  | { kind: "success"; txHash: string }
  | Extract<PurchaseFailure, { kind: "error" }>
  | (Exclude<PurchaseFailure, { kind: "error" }> & { look: () => Promise<TxLook> });

/** A plain listing's price in MANA (`plainListing`): null for a USD-pegged one and for a trade of any other shape. */
export function tradeManaPrice(trade: Trade): ManaWei | null {
  const leg = plainListing(trade)?.price;
  return leg?.assetType === TRADE_ASSET.ERC20 ? (BigInt(leg.amount) as ManaWei) : null;
}

export default function LandTradeBuy({ name, display, tradeId, quoted, onClose, onDone, onPending, loadTrade = fetchTrade, land, parcels, changed: listingChanged = false, gone = false, reported = false, openedBy, watchMs }: LandTradeBuyProps) {
  const wallet = useShopWallet();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { cart } = useShopServices();
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
  const [accepted, setAccepted] = useState(false);
  // Each Buy press is a confirmation with a review token of its own (`@shop/model/review`): revoked for good on the first
  // change of the order on the page, and when the dialog goes.
  const kept = useKeptFromReviewer(openedBy, phase.kind === "working" || phase.kind === "pending" || phase.kind === "approval-pending", onClose);
  const changed = listingChanged || gone || reported || kept;
  const reportedNow = useRef(reported);
  reportedNow.current = reported;
  const attempts = useReviewAttempts(changed);
  const [trade, setTrade] = useState<{ value: Trade | null; failed: boolean }>({ value: null, failed: false });
  useEffect(() => {
    let live = true;
    loadTrade(tradeId).then(
      (value) => live && setTrade({ value, failed: false }),
      () => live && setTrade({ value: null, failed: true }),
    );
    return () => {
      live = false;
    };
  }, [tradeId, loadTrade]);

  // The trade carries the fingerprint its seller signed, and the contract holds it to that: here only the page is compared.
  const estate = useEstateAsShown({ ...land, parcels });

  // Only the trade this dialog shows: one loaded for an earlier order (the page replaced it meanwhile) is never bought.
  const current = trade.value && trade.value.id === tradeId ? trade.value : null;
  const price = current ? tradeManaPrice(current) : null;
  const chainId = (current?.chainId ?? 1) as ChainId;
  const network = chainLabel(chainId);
  const moved = price !== null && price !== quoted;
  const provider = wallet.session.kind === "web3" ? (wallet.host?.provider?.() ?? null) : null;
  const wrongNetwork = !!provider && wallet.chainId !== null && wallet.chainId !== chainId;
  const blocked = trade.failed
    ? "This listing could not be read. It may have been sold or cancelled."
    : !current
      ? "Reading the listing…"
      : price === null
        ? "This listing is not priced in MANA and cannot be bought here."
        : land && !plainListing(current, land)
          ? "This listing is for another item and cannot be bought here."
          : !provider
            ? "Connect a web3 wallet with MANA to buy this."
            : wallet.accountMismatch
              ? WALLET_ON_ANOTHER_ACCOUNT
              : estate.blocked;
  const seller = useSellerPermission(current && price !== null ? [chainId, current.contract.toLowerCase(), current.id] : null, () => tradeSellerPermission(current!));
  const ended = gone && !reported;
  const stopped = ended ? "moved" : changed || blocked ? null : seller.stop;
  const ready = !changed && !blocked && !stopped && !estate.changed && !wrongNetwork && wallet.chainId === chainId && (!moved || accepted);
  const busy = phase.kind === "working";
  const shown = price ?? quoted;
  // The MANA that pays, on the trade's network: the head's balance. Not read before the trade says which network that is.
  const mana = useManaPayment(provider && current ? wallet.account : null, chainId, shown);
  // The ETH that pays the network fee on Ethereum: Buy waits while it falls short, never while it can't be told. The trade as
  // an email account would buy it.
  const fee = useWalletFee(provider && !blocked && !estate.changed && current ? { kind: "trade", trade: current, manaQuote: null } : null, provider ? wallet.account : null, chainId);
  const manaNetwork = manaNetworkOf(chainId);
  // Who bought it: the wallet may move to another account while the last screen waits.
  const buyer = useRef<string | null>(null);
  const buys = land ?? current?.sent.find((asset) => asset.assetType === TRADE_ASSET.ERC721);
  const token = buys?.tokenId ? { chainId, contractAddress: buys.contractAddress, tokenId: buys.tokenId } : null;
  // My items shows it at once, from what this dialog saw (market/lib/arrivals.ts), unless its buyer left meanwhile.
  const [recorded, setRecorded] = useState(false);
  const purchases = usePurchases();
  const arriving = recorded && token && buyer.current && inMyItems(purchases, token, buyer.current) ? ` ${name} is yours. You can find it in My Items.` : "";
  const close = () => {
    if (!busy) onClose();
  };
  const isName = !!land && isNameRegistrar(land.contractAddress);
  // The token as its purchase events name it, at the trade's price once it is read; none while the trade names no token.
  const sold = () => (token ? tokenLine({ contract: token.contractAddress, tokenId: token.tokenId, category: display?.category ?? landCategoryOf(token.contractAddress)?.category ?? (isName ? "ens" : null), priceWei: shown, usd: manaUsd(shown, heldManaRate(qc, chainId)) }) : null);
  useBuyWindowOpened(sold());
  const assign = useAssignName(phase.kind === "success" && isName ? { name, account: buyer.current } : null, close);
  // What stopped the purchase may be over by now, or not: the seller's permission is read again with it.
  const retry = () => {
    seller.again();
    setPhase({ kind: "review" });
  };
  useLeaveHold(busy);

  // Names this press of the buy button on its purchase events; none for a purchase found already sent.
  const checkoutId = useRef<string | null>(null);
  function bought(hash: string) {
    setPhase({ kind: "success", txHash: hash });
    reportSafely(() => {
      const line = sold();
      if (line) return reportPurchaseCompleted({ checkoutId: checkoutId.current ?? newCheckoutId(), lines: [line], paymentType: "mana", transactionHash: hash });
    });
    // The trade spent MANA: the balances, the token and the buyer's lists are read again.
    invalidateAfterPurchase(qc, land);
    if (buyer.current && token && confirmBought({ kind: "token", contractAddress: token.contractAddress, tokenId: token.tokenId, hash, tradeId }, buyer.current, chainId)) {
      setRecorded(true);
      readBoughtToken(qc, buyer.current, token);
    }
    onDone?.(hash);
  }

  async function buy() {
    if (!ready || !mana.covers || fee.short || fee.reading || seller.reading || !provider || busy || !current || !wallet.account || price === null) return;
    checkoutId.current = newCheckoutId();
    setPhase(purchaseOf({ name, price, chainId, spender: current.contract }));
    let sent: string | null = null;
    buyer.current = wallet.account;
    if (token) startBuying(token, wallet.account);
    const asked: SentPurchase = { chainId, buyer: wallet.account, price, token: buys ?? null, spender: marketplaceForTrade({ contract: current.contract, chainId })?.address ?? null };
    try {
      const hash = await buyTradeWithMana({
        provider,
        account: wallet.account,
        review: attempts.begin(),
        trade: current,
        token: land,
        onPhase: (step) => setPhase((from) => movedTo(step, from)),
        onSubmitted: (h) => {
          sent = h;
          if (land) removeSentToken(cart, asked.buyer, { ...land, chainId });
        },
      });
      bought(hash);
    } catch (e) {
      const failure = purchaseFailure(stoppedByReport(e, reportedNow.current), sent);
      // An approval may have confirmed and been paid for in the purchase that failed: the fee is read again, for Try again
      // and for the dialog opened again alike. One still confirming is read again once it ends.
      if (failure.kind === "error") {
        fee.reread();
        if (token) stopBuying(token, asked.buyer);
        void reportPurchaseStopped(e, undefined, checkoutId.current);
      }
      setPhase(failure.kind === "error" ? failure : { ...failure, look: () => lookAtPurchase(failure, asked) });
      if (failure.kind === "pending") {
        // The sale sent but not confirmed: the MANA is probably spent, so the balances are read again here too.
        invalidateAfterPurchase(qc, land);
        if (token) followSent(token, failure.txHash, asked.buyer);
        onPending?.(failure.txHash);
      }
    }
  }

  const item: CartLineDisplay = display ?? { name };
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
        if (token && buyer.current) stopBuying(token, buyer.current);
        if (confirming.kind === "pending") void reportPurchaseEnded("reverted", undefined, checkoutId.current);
        setPhase({ kind: "error", message: endedText(confirming.kind, end) });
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
  const myItems = () => navigate(myItemsRouteFor([item.category]));
  if (typeof document === "undefined" || kept) return null;
  if (assign.dialog) return assign.dialog;
  // Nothing to buy here any more: the same screen an email account gets (EthereumPay.tsx).
  if (estate.changed) return <ShopEthereumNotice reason="estate-changed" onClose={onClose} />;
  return createPortal(
    <DialogShell
      title={phase.kind === "success" ? "Purchase complete!" : phase.kind === "error" ? "Oops! Something went wrong" : (frame?.title ?? "Buy Item")}
      titleIcon={phase.kind === "success" ? <GeneralVerified size={32} /> : undefined}
      subject={name}
      titled={frame?.titled}
      balance={balance}
      testId="land-trade-buy"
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
                    The price changed from <b><ShopManaText network={manaNetwork} amount={formatMana(quoted, { group: true })} /></b> to <b><ShopManaText network={manaNetwork} amount={formatMana(price!, { group: true })} /></b>. Buy at the new price.
                  </>
                }
              />
            </DialogWarning>
          ) : null}
          {phase.note && !ended ? <DialogNote>{phase.note}</DialogNote> : null}
          <DialogAsset display={item} priceCredits={0} priceMana={{ network: manaNetwork, wei: shown }} testId="order-asset" priceTestId="order-price" />
          {stopped ? null : <ManaPaymentNote payment={mana} chainId={chainId} feeShort={fee.short} />}
          {stopped ? null : <WalletFeeNote fee={fee} chainId={chainId} manaShort={mana.short !== null} />}
          {changed && !ended ? (
            <DialogWarning testId="purchase-changed">
              {purchaseStopped(reported)}
            </DialogWarning>
          ) : null}
          {blocked && !ended ? <DialogWarning>{blocked}</DialogWarning> : null}
          {stopped ? <DialogWarning testId="seller-permission">{SELLER_STOP[stopped]}</DialogWarning> : null}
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
      {phase.kind === "error" ? <ErrorBody message={phase.message} closeLabel={changed || phase.final ? "Close" : undefined} onClose={close} onRetry={changed || phase.final ? undefined : retry} /> : null}

      {phase.kind === "success" ? (
        <CompleteBody
          testId="order-complete"
          lines={[{ key: "order", display: item, quantity: 1 }]}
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
