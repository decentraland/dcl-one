// from: marketplace@f3956826:webapp/src/components/AssetPage/SaleActionBox/BuyNFTButtons/BuyNFTButtons.tsx,
//       webapp/src/components/BuyPage/PriceHasChanged/PriceHasChanged.tsx, webapp/src/modules/order/sagas.ts
//       (EXECUTE_ORDER), webapp/src/modules/vendor/decentraland/OrderService.ts (execute)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Buying a token listed on the legacy on-chain order contract (LAND parcels and estates, NAME resales,
// classic wearable resales) from its token page. MANA only: no credit price, no top-up, no credits+MANA.
// The cart cannot settle a single-asset order call, so this is the token page's own purchase: a web3
// wallet on the signed account and on the order's network, the MANA allowance for the legacy
// marketplace, then `executeOrder` at the order's exact price. A price that moved since the page's
// quote is shown and must be accepted; a broadcast that has not confirmed is pending, never re-sent.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { CheckboxLabel, GeneralVerified, ShopEthereumNotice, ShopManaText } from "@dcl/one-ui";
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
import { chainLabel, type ChainId } from "@shop/model/chain";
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
import { ALLOWANCE_CLEARED, APPROVAL_CONFIRMED, endedText, purchaseFailure, stillPending, WALLET_ON_ANOTHER_ACCOUNT, type PurchaseFailure, type WaitOptions } from "../../market/lib/tx";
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
  /** The sale was sent and is still confirming: the dialog stays on its notice, and the page may read the token again. */
  onPending?(txHash: string): void;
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

/** `note`: what was still confirming before the purchase did, so Buy has one step less. */
type Phase =
  | { kind: "review"; note?: string }
  | PurchaseUnderWay
  | { kind: "success"; txHash: string }
  | Extract<PurchaseFailure, { kind: "error" }>
  | (Exclude<PurchaseFailure, { kind: "error" }> & { look: () => Promise<TxLook> });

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
  const wrongNetwork = !!provider && wallet.chainId !== null && wallet.chainId !== chainId;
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
  const ready = !changed && !blocked && !stopped && !estate.changed && !wrongNetwork && wallet.chainId === chainId && (!moved || accepted);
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
  const token = { chainId, contractAddress, tokenId };
  // My items shows it at once, from what this dialog saw (market/lib/arrivals.ts), unless its buyer left meanwhile.
  const [recorded, setRecorded] = useState(false);
  const purchases = usePurchases();
  const arriving = recorded && buyer.current && inMyItems(purchases, token, buyer.current) ? ` ${name} is yours. You can find it in My Items.` : "";
  const close = () => {
    if (!busy) onClose();
  };
  const isName = isNameRegistrar(contractAddress);
  const assign = useAssignName(phase.kind === "success" && isName ? { name, account: buyer.current } : null, close);
  // What stopped the purchase may be over by now, or not: the seller's permission is read again with it.
  const retry = () => {
    seller.again();
    setPhase({ kind: "review" });
  };
  useLeaveHold(busy);

  function bought(hash: string) {
    setPhase({ kind: "success", txHash: hash });
    // The order spent MANA: the balances, the token and the buyer's lists are read again.
    invalidateAfterPurchase(qc, { contractAddress, tokenId });
    if (buyer.current && confirmBought({ kind: "token", contractAddress, tokenId, hash, tradeId: null }, buyer.current, chainId)) {
      setRecorded(true);
      readBoughtToken(qc, buyer.current, token);
    }
    onDone?.(hash);
  }

  async function buy() {
    if (!ready || !mana.covers || fee.short || fee.reading || seller.reading || !provider || busy || !wallet.account) return;
    const spender = LEGACY_MARKETPLACE[chainId]?.address ?? null;
    setPhase(purchaseOf({ name, price, chainId, spender: spender ?? order.marketplaceAddress }));
    let sent: string | null = null;
    buyer.current = wallet.account;
    startBuying(token, wallet.account);
    const asked: SentPurchase = { chainId, buyer: wallet.account, price, token: { contractAddress, tokenId }, spender };
    try {
      const hash = await executeLegacyOrder({
        provider,
        account: wallet.account,
        review: attempts.begin(),
        order: { id: order.id, contractAddress, tokenId, price: order.price, chainId: order.chainId, marketplaceAddress: order.marketplaceAddress },
        found,
        ...(estate.fingerprint ? { fingerprint: estate.fingerprint } : {}),
        onPhase: (step) => setPhase((from) => movedTo(step, from)),
        onSubmitted: (h) => {
          sent = h;
          removeSentToken(cart, asked.buyer, { chainId, contractAddress, tokenId });
        },
        wait,
      });
      bought(hash);
    } catch (e) {
      const failure = purchaseFailure(stoppedByReport(e, reportedNow.current), sent);
      // An approval may have confirmed and been paid for in the purchase that failed: the fee is read again, for Try again
      // and for the dialog opened again alike. One still confirming is read again once it ends.
      if (failure.kind === "error") {
        fee.reread();
        stopBuying(token, asked.buyer);
      }
      setPhase(failure.kind === "error" ? failure : { ...failure, look: () => lookAtPurchase(failure, asked) });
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
  const myItems = () => navigate(myItemsRouteFor([shown.category]));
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
