// from: marketplace@3bf3662f:webapp/src/components/AssetPage/SaleActionBox/BuyNFTButtons/BuyNFTButtons.tsx,
//       webapp/src/modules/order/sagas.ts (EXECUTE_ORDER for an order with a tradeId: accept the signed trade)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { Alert, CheckboxLabel, GeneralVerified, ShopEthereumNotice, ShopManaText } from "@dcl/one-ui";
import { marketplaceForTrade } from "@shop/market/lib/contracts";
import { useTxWatch, type TxLook } from "../../market/components/useTxWatch";
import { lookAtPurchase, type SentPurchase } from "../../market/purchase/lookAtPurchase";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import { removeBoughtToken } from "@shop/cart/bought";
import { chainLabel, isPolygon, type ChainId } from "@shop/model/chain";
import { formatMana, type ManaWei } from "@shop/model/money";
import type { CartLineDisplay } from "@shop/model/purchase";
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
  ManaShortWarning,
  ErrorBody,
  PendingBody,
  useLeaveHold,
  type DialogBalance,
} from "../../checkout/components/CheckoutDialog";
import { useShopServices } from "../../checkout/services";
import { useManaBalance } from "../../credits/hooks";
import { ALLOWANCE_CLEARED, APPROVAL_CONFIRMED, endedText, purchaseFailure, stillPending, WALLET_ON_ANOTHER_ACCOUNT, type PurchaseFailure } from "../../market/lib/tx";
import { fetchTrade, plainListing, TRADE_ASSET, type Trade } from "../../market/lib/trades";
import { buyTradeWithMana } from "../../market/purchase/executeOrder";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { invalidateAfterPurchase } from "@shop/checkout/lib/after-purchase";
import { purchaseStopped, stoppedByReport } from "../reportedToken";
import { useEstateAsShown } from "../lib/useEstateAsShown";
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
  /** The token was reported as stolen: nothing more is asked for either. */
  reported?: boolean;
  /** How often a purchase still confirming is looked at; tests shorten it. */
  watchMs?: number;
};

/**
 * `note`: what was still confirming before the purchase did, so Buy has one step less. `buyer`: the account that sent what
 * is still confirming, which may not be the one signed in when it does.
 */
type Phase =
  | { kind: "review"; note?: string }
  | PurchaseUnderWay
  | { kind: "success"; txHash: string }
  | Extract<PurchaseFailure, { kind: "error" }>
  | (Exclude<PurchaseFailure, { kind: "error" }> & { buyer: string; look: () => Promise<TxLook> });

/** A plain listing's price in MANA (`plainListing`): null for a USD-pegged one and for a trade of any other shape. */
export function tradeManaPrice(trade: Trade): ManaWei | null {
  const leg = plainListing(trade)?.price;
  return leg?.assetType === TRADE_ASSET.ERC20 ? (BigInt(leg.amount) as ManaWei) : null;
}

export default function LandTradeBuy({ name, display, tradeId, quoted, onClose, onDone, onPending, loadTrade = fetchTrade, land, parcels, changed: listingChanged = false, reported = false, watchMs }: LandTradeBuyProps) {
  const wallet = useShopWallet();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { cart } = useShopServices();
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
  const [accepted, setAccepted] = useState(false);
  // Each Buy press is a confirmation with a review token of its own (`@shop/model/review`): revoked for good on the first
  // change of the order on the page, and when the dialog goes.
  const changed = listingChanged || reported;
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
  const ready = !changed && !blocked && !estate.changed && !wrongNetwork && wallet.chainId === chainId && (!moved || accepted);
  const busy = phase.kind === "working";
  const shown = price ?? quoted;
  // The MANA that pays, on the trade's network: the head's balance.
  const mana = useManaBalance(provider ? wallet.account : null, chainId);
  const short = mana.data != null && mana.data < shown ? (mana.data as ManaWei) : null;
  const manaNetwork = isPolygon(chainId) ? "polygon" : "ethereum";
  const close = () => {
    if (!busy) onClose();
  };
  useLeaveHold(busy);

  function bought(hash: string, buyer: string) {
    setPhase({ kind: "success", txHash: hash });
    // The trade spent MANA: the balances, the token and the buyer's lists are read again.
    invalidateAfterPurchase(qc, land);
    if (land) removeBoughtToken(cart, buyer, { ...land, chainId });
    onDone?.(hash);
  }

  async function buy() {
    if (!ready || !provider || busy || !current || !wallet.account || price === null) return;
    setPhase(purchaseOf({ name, price, chainId, spender: current.contract }));
    let sent: string | null = null;
    const asked: SentPurchase = { chainId, buyer: wallet.account, price, token: land ?? current.sent.find((asset) => asset.assetType === TRADE_ASSET.ERC721) ?? null, spender: marketplaceForTrade({ contract: current.contract, chainId })?.address ?? null };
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
        },
      });
      bought(hash, asked.buyer);
    } catch (e) {
      const failure = purchaseFailure(stoppedByReport(e, reportedNow.current), sent);
      setPhase(failure.kind === "error" ? failure : { ...failure, buyer: asked.buyer, look: () => lookAtPurchase(failure, asked) });
      if (failure.kind === "pending") {
        // The sale sent but not confirmed: the MANA is probably spent, so the balances are read again here too.
        invalidateAfterPurchase(qc, land);
        onPending?.(failure.txHash);
      }
    }
  }

  const item: CartLineDisplay = display ?? { name };
  const frame = phase.kind === "working" ? purchaseFrame(phase) : null;
  const balance: DialogBalance = { mana: mana.data == null ? null : (mana.data as ManaWei), network: manaNetwork };
  const confirming = phase.kind === "pending" || phase.kind === "approval-pending" ? phase : null;
  useTxWatch(
    confirming && `${confirming.kind}:${confirming.txHash}`,
    () => confirming!.look(),
    (end) => {
      if (!confirming) return;
      if (end !== "confirmed") setPhase({ kind: "error", message: endedText(confirming.kind, end) });
      else if (confirming.kind === "pending") bought(confirming.txHash, confirming.buyer);
      // The purchase itself is the buyer's to confirm again: the listing may have changed while the approval confirmed.
      else setPhase({ kind: "review", note: confirming.clears ? ALLOWANCE_CLEARED : APPROVAL_CONFIRMED });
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
            ? `Purchase complete. ${name} is on its way to your wallet.`
            : phase.kind === "review" && phase.note
              ? phase.note
              : "";
  const txUrl = confirming ? explorerTxUrl(chainId, confirming.txHash) : null;
  const switching = wallet.pendingChainId !== null;
  if (typeof document === "undefined") return null;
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
          {moved ? (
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
          {phase.note ? <DialogNote>{phase.note}</DialogNote> : null}
          <DialogAsset display={item} priceCredits={0} priceMana={{ network: manaNetwork, wei: shown }} testId="order-asset" priceTestId="order-price" />
          {short !== null ? (
            <ManaShortWarning balance={short} chainId={chainId} />
          ) : (
            <Alert tone="info">
              Paid with <ShopManaText network={manaNetwork} /> from your wallet on <b>{network}</b>. Your wallet also pays the network fee.
            </Alert>
          )}
          {changed ? (
            <DialogWarning testId="purchase-changed">
              {purchaseStopped(reported)}
            </DialogWarning>
          ) : null}
          {blocked ? <DialogWarning>{blocked}</DialogWarning> : null}
          {!blocked && wrongNetwork ? (
            <DialogWarning testId="order-network">
              Your wallet is on <b>{chainLabel(wallet.chainId!)}</b>. This purchase runs on <b>{network}</b>.
            </DialogWarning>
          ) : null}
          <DialogCtas stack={!blocked && wrongNetwork}>
            <DialogButton variant="secondary" onClick={close}>
              Cancel
            </DialogButton>
            {!blocked && wrongNetwork ? (
              <DialogButton variant="primary" disabled={switching} onClick={() => void wallet.switchTo(chainId)} data-testid="order-switch">
                {switching ? "Confirm in your wallet…" : `Switch to ${network}`}
              </DialogButton>
            ) : (
              <DialogButton variant="primary" onClick={() => void buy()} disabled={!ready || short !== null} data-testid="order-buy">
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
      {phase.kind === "error" ? <ErrorBody message={phase.message} onClose={close} onRetry={changed || phase.final ? undefined : () => setPhase({ kind: "review" })} /> : null}

      {phase.kind === "success" ? (
        <CompleteBody
          testId="order-complete"
          lines={[{ key: "order", display: item, quantity: 1 }]}
          ctas={
            <DialogCtas stack>
              <DialogButton variant="secondary" onClick={close}>
                Continue shopping
              </DialogButton>
              <DialogButton variant="primary" onClick={() => navigate(myItemsRouteFor([item.category]))}>
                Go to my items
              </DialogButton>
            </DialogCtas>
          }
        >
          Your purchase was successful! {name} is on its way to your wallet.
        </CompleteBody>
      ) : null}
    </DialogShell>,
    document.body,
  );
}
