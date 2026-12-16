// An email account's purchase of the page's token on Ethereum, paid from its own address: the dialog over
// `useEthereumPurchase`, which holds the purchase, sends it and knows where it stands. This component only picks the
// screen, and ties what is bought to what the page shows.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { ShopEthereumChecks, ShopEthereumNotice, ShopEthereumReview, ShopEthereumSend, type ShopEthereumItem, type ShopEthereumNoticeReason } from "@dcl/one-ui";
import { rpcReader } from "@dcl/one-ui/apps/shop/land/evm";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { invalidateAfterPurchase } from "@shop/checkout/lib/after-purchase";
import { latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { readOpenOffers } from "../../market/purchase/offerAllowance";
import { landCategoryOf } from "@shop/land/contracts";
import { readEstateAsShown } from "@shop/land/estate";
import type { TransakCurrency } from "@shop/checkout/lib/transak";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import type { ManaWei } from "@shop/model/money";
import { landChainId } from "@/data/lib/shop/land-chain";
import { useLeaveHold } from "../../checkout/components/CheckoutDialog";
import BuyManaModal from "../../mana/BuyManaModal";
import { useBuyManaByCard } from "../../mana/useBuyManaByCard";
import { useBuyManaPending } from "../../mana/useBuyManaPending";
import { useEthereumByEmail } from "../../market/ethereum/capability";
import { useEthereumPurchase, type EthereumPurchaseEnv, type EthereumPurchaseView } from "../../market/ethereum/useEthereumPurchase";
import { purchaseKey, venueOf, type EthereumPurchase } from "../../market/ethereum/venue";
import { fetchTrade, type Trade } from "../../market/lib/trades";
import { readsAgainOnOpen, tradeFault, type EthereumListing } from "../lib/ethereumPay";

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
  return (
    <PaySession
      key={session.id}
      {...session.props}
      open={open && !left}
      left={left}
      nothingOnSale={props.listing === null || !!props.gone}
      changed={!!props.gone || listingKey(props.listing) !== listingKey(session.props.listing)}
      onClose={props.onClose}
      onBought={props.onBought}
      onMyItems={props.onMyItems}
    />
  );
}

/**
 * Buying by card what the purchase is short of, MANA or ETH: the dialog to show, if any, and what opens it. An order
 * already on its way opens on its status, so nobody pays twice, and the purchase's funds are read again once an order
 * ends or its dialog closes. `free`: the purchase's own screen can give way to the dialog.
 */
function useFunding({ account, free, refresh }: { account: string | null; free: boolean; refresh: () => void }) {
  const byCard = useBuyManaByCard();
  const mana = useBuyManaPending(account);
  const eth = useBuyManaPending(account, { currency: "ETH" });
  const orders = { MANA: mana, ETH: eth };
  // The account the dialog was opened for: another one closes it.
  const [buying, setBuying] = useState<{ account: string; currency: TransakCurrency } | null>(null);
  if (buying && buying.account !== account) setBuying(null);

  const onItsWay = [mana.pending?.orderId, eth.pending?.orderId].filter(Boolean).join();
  const before = useRef(onItsWay);
  useEffect(() => {
    const ended = before.current !== "" && before.current !== onItsWay;
    before.current = onItsWay;
    if (ended && free) refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per order that ends
  }, [onItsWay]);

  const buy = (currency: TransakCurrency) => {
    if (byCard !== "on" || !account) return undefined;
    return () => (orders[currency].pending ? orders[currency].viewStatus() : setBuying({ account, currency }));
  };
  // An end that was followed here comes first: it says what happened to money already paid.
  const currency = eth.dialog ? "ETH" : mana.dialog ? "MANA" : buying?.currency;
  let dialog = null;
  if (free && account && currency) {
    const resume = orders[currency].dialog ?? undefined;
    dialog = (
      <BuyManaModal
        key={resume ? `${currency}:${resume.orderId}:${resume.end?.outcome ?? "follow"}` : currency}
        account={account}
        currency={currency}
        network={resume?.network ?? "ethereum"}
        resume={resume}
        unpaidToIntro
        onClose={() => {
          orders[currency].closeDialog();
          setBuying(null);
          refresh();
        }}
      />
    );
  }
  return { dialog, onBuyMana: buy("MANA"), onBuyEth: buy("ETH"), onItsWay: { mana: mana.pending !== null, eth: eth.pending !== null } };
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
  const { chainId, contractAddress, tokenId, price, marketplaceAddress } = listing;
  const order = { contractAddress, tokenId, price: price.toString(), chainId, marketplaceAddress };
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
  const { open, changed, left, nothingOnSale, subject, item, token, listing, kept = null, onClose, onBought, onMyItems, env } = props;
  const qc = useQueryClient();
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
  const view = useEthereumPurchase(left ? null : purchase, env);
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
  const complete = view.send?.kind === "complete";
  useEffect(() => {
    if (!complete || bought.current) return;
    bought.current = true;
    invalidateAfterPurchase(qc, { contractAddress: token.contractAddress.toLowerCase(), tokenId: token.tokenId });
    onBought();
  }, [complete, qc, token.contractAddress, token.tokenId, onBought]);

  // The switch going off empties the hook: what this account sent stays on screen as last known. Another account, or
  // none, never sees it.
  const last = useRef<{ account: string; view: EthereumPurchaseView } | null>(null);
  if (capable && account && view.send) last.current = { account, view };

  const openOffers = useOffersLeftShort(open && account ? account : null, chain, view.review?.allowanceLeft ?? null);
  const [reviewing, setReviewing] = useState(false);
  // Only from the checks, or where the network fee moved past the ETH there is: never over a purchase being sent.
  const funding = useFunding({
    account: open && capable ? account : null,
    free: view.send ? view.send.kind === "fee-moved" : !(reviewing && view.review),
    // What there is now is told by the checks, also where the fee moved over a review.
    refresh: () => {
      setReviewing(false);
      view.refresh();
    },
  });
  const wait = () => {
    if (!view.mustStayOpen) onClose();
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
  if (view.waitsForAnother && (view.send === null || nothingSent)) return <ShopEthereumNotice reason="waits" txUrl={view.waitsForAnother.txUrl} onRetry={view.refresh} onClose={onClose} />;
  if (funding.dialog) return funding.dialog;
  if (view.send)
    return (
      <ShopEthereumSend
        state={view.send}
        txUrl={view.txUrl}
        usd={view.usd}
        busy={view.busy}
        changed={changed}
        onConfirmFee={view.confirmFee}
        onBuyEth={view.send.kind === "fee-moved" ? funding.onBuyEth : undefined}
        ethOnItsWay={funding.onItsWay.eth}
        onTryAgain={view.tryAgain ?? undefined}
        onCheckAgain={
          view.send.kind !== "unconfirmed" || view.tryAgain || (canPutAway && !listed.retry)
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
        blocked={changed ? "changed" : view.historyBlocked ? "history" : null}
        busy={view.busy}
        onConfirm={view.confirm}
        onClose={wait}
      />
    );
  return (
    <ShopEthereumChecks
      subject={subject}
      funds={purchase === null ? "checking" : view.funds}
      address={account ?? undefined}
      onBuyMana={funding.onBuyMana}
      onBuyEth={funding.onBuyEth}
      onItsWay={funding.onItsWay}
      onContinue={() => setReviewing(true)}
      onRetry={view.refresh}
      onClose={onClose}
    />
  );
}
