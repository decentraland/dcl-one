// An email account's purchase of the page's token on Ethereum, paid from its own address: the dialog over
// `useEthereumPurchase`, which holds the purchase, sends it and knows where it stands. This component only picks the
// screen, and ties what is bought to what the page shows.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { ShopEthereumChecks, ShopEthereumNotice, ShopEthereumReview, ShopEthereumSend, shopEthereumWaits, type ShopEthereumItem, type ShopEthereumNoticeReason } from "@dcl/one-ui";
import { rpcReader } from "@dcl/one-ui/apps/shop/land/evm";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { removeSentToken } from "@shop/cart/sentToken";
import { invalidateAfterPurchase } from "@shop/checkout/lib/after-purchase";
import { useShopServices } from "../../checkout/services";
import { latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { readOpenOffers } from "../../market/purchase/offerAllowance";
import { isNameRegistrar, landCategoryOf } from "@shop/land/contracts";
import { readEstateAsShown } from "@shop/land/estate";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import type { ManaWei } from "@shop/model/money";
import { landChainId } from "@/data/lib/shop/land-chain";
import { useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { useEthereumFunding } from "../../mana/useEthereumFunding";
import { ethereumWalletNow, useEthereumByEmail, type EthereumWallet } from "../../market/ethereum/capability";
import { useEthereumPurchase, type EthereumPurchaseEnv, type EthereumPurchaseView } from "../../market/ethereum/useEthereumPurchase";
import { purchaseKey, venueOf, type EthereumPurchase } from "../../market/ethereum/venue";
import { fetchTrade, type Trade } from "../../market/lib/trades";
import { BoughtName } from "./BoughtName";
import { readsAgainOnOpen, tradeFault, type EthereumListing } from "../lib/ethereumPay";
import { manaUsd, newCheckoutId, reportPurchaseCompleted, reportSafely, reportPurchaseEnded, tokenLine, useBuyWindowOpened } from "../../market/lib/funnelEvents";

export type EthereumPayListing = EthereumListing & {
  /** What the order asks, in MANA. A trade is its own price: this is then the page's reading of it. */
  price: ManaWei;
  /** The price the page shows for it: a review at another one has to be accepted. */
  quoted: ManaWei;
  /** A classic order's id; null for a trade. */
  orderId: string | null;
  marketplaceAddress?: string | null;
  /** An Estate's parcels, as the page shows them: one that holds any others isn't what the buyer saw. */
  parcels?: readonly { x: number; y: number }[];
};

/** The failed sends already reported as purchases that failed. */
const reportedFailures = new WeakSet<object>();
// The purchases already reported, by transaction: a finished one opened again is not sent twice.
const reportedPurchases = new Set<string>();

/** A purchase found again in what this browser keeps, with no listing: it can be followed, not made. */
export type KeptPurchase = Extract<EthereumPurchase, { kind: "kept" }>;

export type EthereumPayProps = {
  /** Closed, it shows nothing but keeps following a purchase on its way, so the page learns when it ends. */
  open: boolean;
  /** What is bought, as the first screen names it: "This LAND". */
  subject: string;
  item: ShopEthereumItem;
  /** The page's token. */
  token: { chainId: number; contractAddress: string; tokenId: string };
  /** The listing on the page, or the last one it had: the one the dialog opened on is the one it buys. */
  listing: EthereumPayListing | null;
  /** The page has no listing any more. */
  gone?: boolean;
  /** The token was reported as stolen. */
  reported?: boolean;
  /** The node's MANA quote for this very trade, when its price is in USD. */
  manaQuote?: ManaWei | null;
  /** A purchase of this token this browser sent and hasn't seen end. It comes before any new one. */
  kept?: KeptPurchase | null;
  onClose(): void;
  /** The purchase went through: the page reads its token again. */
  onBought(): void;
  onMyItems?(): void;
  loadTrade?: (tradeId: string) => Promise<Trade>;
  loadEstate?: typeof estateNow;
  env?: EthereumPurchaseEnv;
};

const estateNow = (listing: EthereumPayListing, signal: AbortSignal) => readEstateAsShown(rpcReader(listing.chainId), listing.contractAddress, listing.tokenId, listing.parcels ?? [], signal);

/**
 * Which listing it is. A trade can't change: its price in MANA moves with the rate when it is set in USD. An order
 * cancelled and made again is another one, at the same price too.
 */
const listingKey = (listing: EthereumPayListing | null): string | null => {
  if (listing === null) return null;
  const { chainId, contractAddress, tokenId, tradeId, orderId, marketplaceAddress, price } = listing;
  return [chainId, contractAddress.toLowerCase(), tokenId, ...(tradeId ? [tradeId] : [orderId, marketplaceAddress?.toLowerCase() ?? "", price])].join("|");
};

/** The failed purchases the buyer has seen, by the state the store holds: one that failed unseen is told first. */
const seenFailures = new WeakSet<object>();

/** Each opening is a purchase of the listing as the page holds it then; a closed one stays only while it is followed. */
export default function EthereumPay({ open, ...props }: EthereumPayProps) {
  const { account } = useShopWallet();
  const [session, setSession] = useState<{ id: number; open: boolean; account: string | null; props: Omit<EthereumPayProps, "open"> }>({ id: 0, open, account, props });
  // Another account signed in: the dialog closes, and what this one opened it on stays with it. Signed out, it says so.
  const left = account !== null && session.account !== null && account !== session.account;
  if (open !== session.open || (left && !open)) setSession(open || left ? { id: session.id + 1, open, account, props } : { ...session, open });
  const { onClose } = props;
  useEffect(() => {
    if (open && left) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per account that leaves it open
  }, [open, left]);
  // Only the session on screen closes the dialog: a Dismiss that ends late (it waited for another tab) speaks for the
  // session it was pressed in, which another opening, or another account's, may have replaced since.
  const onScreen = useRef(session.id);
  onScreen.current = session.id;
  const ownId = session.id;
  return (
    <PaySession
      key={session.id}
      {...session.props}
      open={open && !left}
      left={left}
      reported={props.reported}
      nothingOnSale={props.listing === null || !!props.gone}
      changed={!!props.gone || listingKey(props.listing) !== listingKey(session.props.listing)}
      onClose={() => {
        if (onScreen.current === ownId) props.onClose();
      }}
      onBought={props.onBought}
      onMyItems={props.onMyItems}
    />
  );
}

/** The purchase of the listing the dialog opened on, once it was read, or why there is none. */
function useListedPurchase({ open, item, token, listing, manaQuote, loadTrade = fetchTrade, loadEstate = estateNow }: EthereumPayProps): {
  purchase: EthereumPurchase | null;
  fault: ShopEthereumNoticeReason | null;
  retry?: () => void;
} {
  const tradeId = listing?.tradeId ?? null;
  const estate = listing !== null && landCategoryOf(listing.contractAddress)?.category === "estate";
  // Read for each opening and never kept: what is bought is what the node and the registry say now. A closed dialog that
  // only follows a purchase reads neither.
  const trade = useQuery({ queryKey: ["ethereum-pay-trade", tradeId], queryFn: () => loadTrade(tradeId!), enabled: open && tradeId !== null, staleTime: 0, gcTime: 0, retry: false, refetchOnWindowFocus: false });
  const now = useQuery({
    queryKey: ["ethereum-pay-estate", token.chainId, token.contractAddress, token.tokenId],
    queryFn: ({ signal }) => loadEstate(listing!, signal),
    enabled: open && estate,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  if (listing === null) return { purchase: null, fault: null };
  if (trade.isError) return { purchase: null, fault: "listing-unread", retry: () => void trade.refetch() };
  const fault = trade.data ? tradeFault(trade.data, listing, manaQuote != null) : null;
  if (fault) return { purchase: null, fault };
  // Sold by an order or by a trade, an Estate has to be the one on the page.
  if (estate && now.isError) return { purchase: null, fault: "estate-unread", retry: () => void now.refetch() };
  if (estate && now.data && !now.data.asShown) return { purchase: null, fault: "estate-changed" };
  if ((tradeId !== null && !trade.data) || (estate && !now.data)) return { purchase: null, fault: null };
  if (trade.data) return { purchase: { kind: "trade", trade: trade.data, manaQuote: manaQuote ?? null, item }, fault: null };
  const { chainId, contractAddress, tokenId, orderId, price, marketplaceAddress } = listing;
  const order = { id: orderId, contractAddress, tokenId, price: price.toString(), chainId, marketplaceAddress };
  return { purchase: { kind: "legacy", order, fingerprint: now.data?.fingerprint ?? null, item }, fault: null };
}

/**
 * The MANA of the account's open offers when this purchase leaves them without their approval: both use what the same
 * marketplace may take. Nothing is said while that can't be told, and the purchase never waits for it.
 */
function useOffersLeftShort(account: string | null, chainId: EthereumChainId, left: bigint | null): bigint | undefined {
  const open = useQuery({
    queryKey: ["open-offers", chainId, account],
    queryFn: () => readOpenOffers({ account: account!.toLowerCase(), chainId, spender: latestOffChainMarketplace(chainId).address }),
    enabled: account !== null && left !== null,
    staleTime: 30_000,
    retry: false,
  });
  return left !== null && open.data !== undefined && open.data > left ? open.data : undefined;
}

function PaySession(props: EthereumPayProps & { changed: boolean; left: boolean; nothingOnSale: boolean }) {
  const { open, changed, reported = false, left, nothingOnSale, subject, item, token, listing, kept = null, onClose, onBought, onMyItems, env } = props;
  const qc = useQueryClient();
  const { cart } = useShopServices();
  const capable = useEthereumByEmail();
  const { account } = useShopWallet();
  const listed = useListedPurchase(props);
  const chain = env?.chainId ?? (landChainId() as EthereumChainId);
  // What was sent comes first, and a new one only after it. The listing's purchase takes its place when it is the same
  // one: only with it can a lost step be tried again.
  const ready = listed.purchase !== null && (kept === null || purchaseKey(listed.purchase, chain) === kept.key) ? listed.purchase : null;
  // The purchase this opening is about, one object until the next: the hook reviews again whatever newer one it is given.
  const [held, setHeld] = useState<EthereumPurchase | null>(null);
  if (ready !== null && (held === null || held.kind === "kept")) setHeld(ready);
  else if (kept !== null && held === null) setHeld(kept);
  const purchase = held ?? ready ?? kept;
  // Another account never follows what this one opened, not even for the moment the dialog takes to close.
  const view = useEthereumPurchase(left ? null : purchase, env, { onBuySent: () => removeSentToken(cart, account, token) });
  // A step the network lost keeps nothing back: the token's new listing can be bought, and its purchase takes that nonce.
  if (held?.kind === "kept" && view.lost && listed.purchase !== null) setHeld(listed.purchase);
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (!open || purchase === null || opened.current) return;
    opened.current = true;
    // Before the first paint, so a review left from an earlier opening never shows.
    if (readsAgainOnOpen(view, view.send !== null && seenFailures.has(view.send))) view.refresh();
  }, [open, purchase, view]);
  useEffect(() => {
    if (open && view.send?.kind === "failed") seenFailures.add(view.send);
  }, [open, view.send]);

  useLeaveHold(view.mustStayOpen);
  // Once per opening, with the dialog open or closed.
  const bought = useRef(false);
  // Names the press of the confirm button on its purchase events; none for a purchase found already sent.
  const checkoutId = useRef<string | null>(null);
  const complete = view.send?.kind === "complete";
  // The token as its purchase events name it, at the price it sold for, else the listing's.
  const sold = (priceWei: bigint | null) =>
    tokenLine({ contract: token.contractAddress, tokenId: token.tokenId, category: landCategoryOf(token.contractAddress)?.category ?? (isNameRegistrar(token.contractAddress) ? "ens" : null), priceWei, usd: manaUsd(priceWei, view.usd.mana) });
  useBuyWindowOpened(purchase !== null && purchase.kind !== "kept" ? sold(listing?.price ?? null) : null, open);
  useEffect(() => {
    if (!complete || bought.current) return;
    bought.current = true;
    const price = view.send?.kind === "complete" ? (view.send.price ?? null) : null;
    reportSafely(() => {
      const hash = view.txUrl?.match(/0x[0-9a-fA-F]{64}/)?.[0] ?? null;
      if (hash && reportedPurchases.has(hash)) return;
      if (hash) reportedPurchases.add(hash);
      return reportPurchaseCompleted({ checkoutId: checkoutId.current ?? newCheckoutId(), lines: [sold(price ?? listing?.price ?? null)], paymentType: "mana", transactionHash: hash });
    });
    invalidateAfterPurchase(qc, { contractAddress: token.contractAddress.toLowerCase(), tokenId: token.tokenId });
    onBought();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the purchase completes
  }, [complete, qc, token, onBought]);
  const failed = open && view.send?.kind === "failed" ? view.send : null;
  useEffect(() => {
    if (!failed || reportedFailures.has(failed)) return;
    reportedFailures.add(failed);
    void reportPurchaseEnded(failed.reason === "rejected" ? "refused" : failed.reason, undefined, checkoutId.current);
  }, [failed]);

  // The switch going off empties the hook: what this account sent stays on screen as last known. Another account, or
  // none, never sees it.
  const last = useRef<{ account: string; view: EthereumPurchaseView } | null>(null);
  if (capable && account && view.send) last.current = { account, view };

  const openOffers = useOffersLeftShort(open && account ? account : null, chain, view.review?.allowanceLeft ?? null);
  const [reviewing, setReviewing] = useState(false);
  // Only from the checks, or where the network fee moved past the ETH there is: never over a purchase being sent.
  const funding = useEthereumFunding({
    account: open && capable ? account : null,
    free: view.send ? view.send.kind === "fee-moved" : !(reviewing && view.review),
    // What there is now is told by the checks, also where the fee moved over a review.
    refresh: () => {
      setReviewing(false);
      view.refresh();
    },
    stopped: reported,
  });
  const wait = () => {
    if (!view.mustStayOpen) onClose();
  };
  // Read again before each step is signed: a report the page gets meanwhile stops the steps left, whatever the sender's own read answers.
  const reportedNow = useRef(reported);
  useLayoutEffect(() => {
    reportedNow.current = reported;
  }, [reported]);
  const unreported = () => !reportedNow.current;
  // What the account confirms of a NAME covers taking over its ENS record next, held to the wallet it had on that press.
  const usedName = isNameRegistrar(token.contractAddress);
  const pressedWith = useRef<EthereumWallet | null>(null);
  const press = (confirm: () => Promise<boolean>) => {
    if (usedName && account) pressedWith.current = ethereumWalletNow(account.toLowerCase());
    void confirm();
  };
  const canPutAway = view.dismiss !== null && !view.tryAgain && (nothingOnSale || listed.fault !== null);
  const [notPutAway, setNotPutAway] = useState(false);
  const putAway = () => {
    setNotPutAway(false);
    void view.dismiss?.().then(onClose, () => setNotPutAway(true));
  };

  if (!open) return null;
  if (!capable) {
    const sent = last.current?.account === account ? last.current?.view : null;
    return sent?.send ? <ShopEthereumSend state={sent.send} txUrl={sent.txUrl} usd={sent.usd} onClose={onClose} /> : <ShopEthereumNotice reason="off" onClose={onClose} />;
  }
  if (listed.fault && purchase === null) return <ShopEthereumNotice reason={listed.fault} onRetry={listed.retry} onClose={onClose} />;
  // Everything was read and it still isn't something an email account can buy: reading again would never end.
  if (purchase && purchase.kind !== "kept" && account && !view.send && venueOf(purchase, account, chain) === null)
    return <ShopEthereumNotice reason="unsupported" onClose={onClose} />;
  // Nothing was sent: with a step gone through, the failed screen says what it cost.
  const nothingSent = view.send?.kind === "failed" && view.send.steps.every((step) => step.state === "waiting");
  if (view.historyBlocked && nothingSent) return <ShopEthereumNotice reason="history" onRetry={view.refresh} onClose={onClose} />;
  if (view.waitsForAnother && (view.send === null || nothingSent)) return <ShopEthereumNotice reason="waits" txUrl={view.waitsForAnother.txUrl} onRetry={view.refresh} busy={view.busy} onClose={onClose} />;
  if (funding.dialog) return funding.dialog;
  // A failure (a step of it was kept) or a new fee that a new read finds behind another send: the screen says so, links that
  // send and reads again, as the notice would over nothing sent.
  const keptBehind = (view.send?.kind === "failed" || view.send?.kind === "fee-moved") && !!view.waitsForAnother;
  if (usedName && account && view.send?.kind === "complete")
    return <BoughtName bought={view.send} txUrl={view.txUrl} usd={view.usd} token={token} account={account} item={item} confirmed={view.recordMax} pressedWith={pressedWith} onMyItems={onMyItems} onClose={onClose} env={env} />;
  if (view.send)
    return (
      <ShopEthereumSend
        state={view.send}
        txUrl={keptBehind ? (view.waitsForAnother?.txUrl ?? null) : view.txUrl}
        usd={view.usd}
        busy={view.busy}
        changed={changed}
        reported={reported}
        onConfirmFee={() => press(() => view.confirmFee(unreported))}
        onBuyEth={view.send.kind === "fee-moved" ? funding.onBuyEth : undefined}
        ethOnItsWay={funding.onItsWay.eth}
        onTryAgain={view.tryAgain ?? undefined}
        waits={keptBehind && shopEthereumWaits(view.waitsForAnother)}
        onCheckAgain={
          keptBehind
            ? () => void view.refresh()
            : view.send.kind !== "unconfirmed" || view.tryAgain || (canPutAway && !listed.retry)
            ? undefined
            : () => {
                // What couldn't be read of the listing may be what a new try waits for.
                listed.retry?.();
                view.refresh();
              }
        }
        // A lost purchase with nothing to take its place, or a listing that can't be bought: put away, the page stops
        // showing it.
        onDismiss={canPutAway ? putAway : undefined}
        dismissFailed={notPutAway}
        onMyItems={onMyItems}
        onClose={wait}
      />
    );
  if (reviewing && view.review)
    return (
      <ShopEthereumReview
        item={item}
        {...view.review}
        quoted={listing?.quoted}
        openOffers={openOffers}
        usd={view.usd}
        blocked={reported ? "reported" : changed ? "changed" : view.historyBlocked ? "history" : null}
        busy={view.busy}
        onConfirm={() => {
          checkoutId.current = newCheckoutId();
          press(() => view.confirm(unreported));
        }}
        onClose={wait}
      />
    );
  return (
    <ShopEthereumChecks
      subject={subject}
      reported={reported}
      funds={purchase === null ? "checking" : view.funds}
      address={account ?? undefined}
      onBuyMana={funding.onBuyMana}
      onBuyEth={funding.onBuyEth}
      onItsWay={funding.onItsWay}
      onContinue={() => setReviewing(true)}
      onRetry={view.refresh}
      ethUsd={view.usd.eth}
      onClose={onClose}
    />
  );
}
