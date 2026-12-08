// from: shop@94584a5c:app/src/components/BuyModal/BuyModal.tsx (confirmCombined: the credit sized to the
//       balance, the MANA gap in one useCredits, releaseReservation behind the spend guard),
//       app/src/lib/buy-mana.ts (buyWithCreditsAndMana, buyMintWithCreditsAndMana)
// Upstream's credits+MANA rail, kept INSIDE the MANA option of an eligible primary wearable or emote for a
// web3 wallet (SHOP.md): the whole credits the balance holds first, then MANA for the remainder, in ONE
// CreditsManager.useCredits. The MANA allowance for the manager is approved first (explicitly, for a
// self-custody wallet, and for exactly the MANA shown, never an unlimited one), so no credit is held while
// the buyer decides; then ONE credit is authorized at the line's whole price for its Credits part, the
// MANA the contract would pull is checked against the amount shown, and the call is relayed (or sent by
// the wallet when the relay cannot run). A credit is released only when nothing may have consumed it; a
// broadcast that has not confirmed is pending, never re-sent. One split runs at a time per account, on every surface
// (splitsInFlight): another item's split whose credit the chain hasn't proven expired, a hold of this item, or a record
// this browser can't read stops a new one: before the approval, under the approval's lock, and once the sale holds the
// grant's lock (where this item's own hold is the item's claim to read). The approval takes that lock at its click and
// hands it to its sale, so no other window's purchase starts between them.

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { liveWhile, NO_REVIEW, ReviewEndedError, type ReviewToken } from "@shop/model/review";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";

import { Button, Modal } from "@dcl/one-ui";
import { authorizeUsdCredit, cancelUsdIntents } from "@shop/credits/credits";
import { invalidateAfterPurchase } from "@shop/checkout/lib/after-purchase";
import { isSignatureDeclined } from "@dcl/one-ui/apps/shop/checkout/chain/metatx";
import { isPendingTxError, isRevertedTxError } from "@dcl/one-ui/apps/shop/checkout/chain/wallet";
import AuthorizeStep from "../../checkout/components/AuthorizeStep";
import {
  exactAllowanceReady,
  ExactGrantUnavailableError,
  exactGrantLock,
  getManaSpendingAuthorization,
  GrantCancelledError,
  GrantInProgressElsewhereError,
  GrantNotInEffectError,
  GrantNotRecordedError,
  GrantUncheckedError,
  isAuthorizationPending,
  needsApprovalStep,
  setAuthorization,
  type ShopAuthorization,
} from "@dcl/one-ui/apps/shop/checkout/lib/authorizations";
import { friendlyError, isRejection } from "@shop/checkout/lib/errors";
import { webLock } from "@web-core/web-lock";
import { isSettlementPending } from "@dcl/one-ui/apps/shop/checkout/purchase/gasless";
import { purchaseTargetFor, resolveLine, tradeManaPrice } from "@dcl/one-ui/apps/shop/checkout/purchase/cart";
import { buyMintWithCreditsAndMana, buyWithCreditsAndMana, manaSpenderFor, SaleCancelledError, splitTerms, type PurchaseTarget, type SplitDispatch } from "@dcl/one-ui/apps/shop/checkout/purchase/mana";
import type { RailContext } from "@dcl/one-ui/apps/shop/checkout/purchase/rail";
import {
  claimSplitHold,
  clearSettledSplitHold,
  clearSplitHold,
  readSplitHold,
  readSplitHoldRecord,
  settleSplitHold,
  splitHoldCheckable,
  splitHoldLine,
  splitHoldReleasableAt,
  splitCreditOverOnChain,
  splitsInFlight,
  splitInFlightMessage,
  splitToName,
  readAccountSplitHolds,
  readerFinalizedTime,
  writeSplitHold,
  type SplitHold,
  noteSplitHoldExpiry,
} from "@dcl/one-ui/apps/shop/checkout/purchase/splitHold";
import { splitEnvelope, type SplitSale } from "@dcl/one-ui/apps/shop/checkout/purchase/splitEvidence";
import { createSpendGuard } from "@shop/checkout/purchase/spend-guard";
import { isMetaTxPending } from "@dcl/one-ui/apps/shop/checkout/purchase/tx-confirm";
import { useShopServices } from "@dcl/one-ui/apps/shop/checkout/services";
import type { CartAddInput } from "@shop/cart/store";
import { parseAssetKey } from "@shop/model/asset";
import { Link } from "react-router";
import { itemRoute, tokenRoute } from "@shop/discovery/lib/routes";
import { formatMana } from "@shop/model/money";
import type { CartLine, PurchaseOffer } from "@shop/model/purchase";
import type { MixedPayment } from "@shop/payment/present";
import { subscribeWallet } from "@web-core/auth/wallet-events";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import "./legacyorderbuy.css";

export type CombinedBuyProps = {
  line: CartAddInput;
  offer: PurchaseOffer;
  mixed: MixedPayment;
  onClose(): void;
  onDone?(txHash: string | null): void;
  changed?: boolean;
};

type CombinedPhase =
  | { kind: "review" }
  | { kind: "approve"; auth: ShopAuthorization }
  | { kind: "working" }
  | { kind: "success"; txHash: string | null }
  | { kind: "pending" }
  | { kind: "error"; message: string; held?: HeldItem };

export type HeldItem = { name: string; href: string };

const FALLBACK = "We couldn't complete the purchase. Nothing was charged.";
const APPROVAL_REVERTED = "The MANA approval failed on-chain, so nothing was bought. The Credits it held come back on their own.";

// A split sent and not settled is held per account and item in every tab and on every surface (checkout/purchase/
// splitHold.ts): this dialog claims the item's lock, reads the hold inside it, writes it before the sale may leave, and
// clears only its own attempt's. It is there however the split was started (Buy now's dialog or the page's) and even when
// its screen is gone by then (an account switched away remounts the dialog).
const NOT_RECORDED = "Your browser couldn't keep a record of this purchase, so it wasn't sent. Nothing was charged.";
const ELSEWHERE = "This item is being bought in another window. Nothing was charged here.";
const APPROVING_ELSEWHERE = "A purchase with Credits and MANA, or its MANA approval, is in progress in another window. Try again in a moment. Nothing was charged here.";
const UNGUARDED = "This browser can't make sure a purchase with Credits and MANA is sent only once, so it can't be paid this way here.";
const CHECKING_ELSEWHERE = "This purchase is being paid or checked in another window. Check again in a moment.";
const UNCHECKABLE = "This browser can't check this purchase safely here. Open it in a browser with Web Locks, or check your purchases.";
const SPENT_ELSEWHERE = "The Credits this purchase held were spent on another purchase, so nothing was bought here.";
const EXPIRING = "This purchase's Credits expired unspent. The item is let go once that is confirmed, in a few minutes: check again then.";
const UNCLEARED = "This browser couldn't update its record of this purchase. Check again in a moment.";
const UNKEPT = "This browser couldn't save this purchase's transaction. Once you close this, checking it can take until its Credits expire.";

// One split at a time per account, on every surface (checkout/purchase/splitHold.ts, splitsInFlight): an exact approval
// sets the manager's allowance to one gap, so another split's approval would take an earlier one's MANA, and a split that
// finds the allowance covered could spend another's.
const SPLIT_ITEM_HELD = "A purchase of this item with Credits and MANA is still confirming. Nothing was charged here.";
const SPLITS_UNREADABLE = "This browser can't read your other purchases with Credits and MANA right now, so nothing was charged here.";
const NO_WALLET_ACCOUNT = "Connect your wallet to pay with Credits and MANA.";
const OTHER_WALLET_ACCOUNT = "Your wallet is on another account than the one you're signed in with.";

type HeldGrant = { release: () => void; released: () => boolean; name: string; terms: Terms };

function heldGrant(release: () => void, name: string, terms: Terms): HeldGrant {
  let gone = false;
  return {
    release: () => {
      if (gone) return;
      gone = true;
      release();
    },
    released: () => gone,
    name,
    terms,
  };
}

const LISTING_READ_MS = 10_000;
const ACCOUNT_READ_MS = 10_000;

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The listing took too long to read")), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

type SplitBlocked = { message: string; held?: HeldItem };

function itemPage(line: string): string | null {
  const asset = parseAssetKey(line);
  if (!asset) return null;
  return asset.token.kind === "item" ? itemRoute(asset.contract, asset.token.itemId) : tokenRoute(asset.contract, asset.token.tokenId);
}

function inFlightBlock({ line, hold }: { line: string; hold: SplitHold }): SplitBlocked {
  const name = hold.itemName;
  if (!name) return { message: splitInFlightMessage(null) };
  const href = itemPage(line);
  return { message: splitInFlightMessage(name), ...(href ? { held: { name, href } } : {}) };
}

function nothingBought(message: string): string {
  const retry = /^(.*?)\s*(Try again[^.]*\.)$/.exec(message);
  return retry ? `${retry[1]} Nothing was bought. ${retry[2]}` : `${message} Nothing was bought.`;
}

class SplitNotRecorded extends Error {}

type CombinedBuyRun = {
  phase: CombinedPhase;
  busy: boolean;
  agreed: MixedPayment | null;
  blocked: string | null;
  start(): Promise<void>;
  grant(): Promise<void>;
  approved(): void;
  declined(): void;
  reset(): void;
  remembered: boolean;
  checkable: boolean;
  checking: boolean;
  notice: string | null;
  unsent: string | null;
  checkAgain(): Promise<void>;
};

type Terms = { offer: PurchaseOffer; mixed: MixedPayment; buyer: string };

export function useCombinedBuy({
  line,
  offer,
  mixed,
  onDone,
  changed = false,
}: {
  line: CartAddInput;
  offer: PurchaseOffer | null;
  mixed: MixedPayment | null;
  onDone?(txHash: string | null): void;
  changed?: boolean;
}): CombinedBuyRun {
  const wallet = useShopWallet();
  const services = useShopServices();
  const qc = useQueryClient();
  const finished = (txHash: string | null) => {
    invalidateAfterPurchase(qc);
    onDone?.(txHash);
  };
  const [phase, setPhase] = useState<CombinedPhase>({ kind: "review" });
  const guard = useRef(createSpendGuard());
  const terms = useRef<Terms | null>(null);
  const [agreed, setAgreed] = useState<MixedPayment | null>(null);
  const mounted = useRef(true);
  const handedGrant = useRef<HeldGrant | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      handedGrant.current?.release();
      handedGrant.current = null;
    };
  }, []);
  const attempts = useReviewAttempts(changed);
  const confirmed = useRef<ReviewToken>(NO_REVIEW);
  const walletNow = useRef(wallet);
  useEffect(() => {
    walletNow.current = wallet;
  });
  const activeAccount = useRef<string | null>(wallet.walletAccount);
  useEffect(() => {
    activeAccount.current = wallet.walletAccount || null;
  }, [wallet.walletAccount]);
  const stillAgreed = (agreed: Terms) => () => {
    const buyer = agreed.buyer.toLowerCase();
    return mounted.current && terms.current === agreed && walletNow.current.account?.toLowerCase() === buyer && activeAccount.current?.toLowerCase() === buyer;
  };
  const lineId = splitHoldLine(line.asset);
  const [sent, setSent] = useState(() => readSplitHold(wallet.account, lineId));
  useEffect(() => setSent(readSplitHold(wallet.account, lineId)), [wallet.account, lineId]);
  const [, setExpiredTick] = useState(0);
  useEffect(() => {
    if (!sent) return;
    const left = splitHoldReleasableAt(sent) - Date.now();
    if (left <= 0) return;
    const t = setTimeout(() => setExpiredTick((n) => n + 1), left + 1);
    return () => clearTimeout(t);
  }, [sent]);
  const [checking, setChecking] = useState(false);
  const checkingNow = useRef(false);
  const creditsOver = useRef(new Set<string>());
  const finalizedTime = readerFinalizedTime(services.reader, services.finalizedTimeMs);

  async function proveCreditsOver(account: string): Promise<void> {
    let holds: { line: string; hold: SplitHold }[];
    try {
      holds = readAccountSplitHolds(account);
    } catch {
      return;
    }
    const unproven = holds.flatMap(({ line, hold }) => (line !== lineId && hold.creditId !== null && !creditsOver.current.has(hold.creditId) ? [{ hold, creditId: hold.creditId }] : []));
    await Promise.all(
      unproven.map(async ({ hold, creditId }) => {
        if (await splitCreditOverOnChain(hold, finalizedTime)) creditsOver.current.add(creditId);
      }),
    );
  }

  function splitBlock(account: string, sameItem: boolean): SplitBlocked | null {
    let live: { line: string; hold: SplitHold }[];
    try {
      live = splitsInFlight(account, Date.now(), (l, hold) => l !== lineId && hold.creditId !== null && creditsOver.current.has(hold.creditId));
    } catch {
      return { message: SPLITS_UNREADABLE };
    }
    if (sameItem && live.some((held) => held.line === lineId)) return { message: SPLIT_ITEM_HELD };
    const other = splitToName(live.filter((held) => held.line !== lineId));
    return other ? inFlightBlock(other) : null;
  }
  const [notice, setNotice] = useState<string | null>(null);
  const [unsent, setUnsent] = useState<{ attempt: string; message: string } | null>(null);
  const provider = wallet.session.kind === "web3" ? (wallet.host?.provider?.() ?? null) : null;
  const accountChanges = useRef(0);
  useEffect(
    () =>
      subscribeWallet(provider, {
        onAccountsChanged: (next) => {
          accountChanges.current += 1;
          activeAccount.current = next;
        },
      }),
    [provider],
  );
  const busy = phase.kind === "working";
  const blocked = !provider || !wallet.account ? NO_WALLET_ACCOUNT : wallet.accountMismatch ? OTHER_WALLET_ACCOUNT : null;

  function context(review: ReviewToken): RailContext | null {
    if (!provider || !wallet.account) return null;
    return {
      review,
      buyer: wallet.account,
      provider,
      reader: services.reader,
      client: services.client,
      walletKind: wallet.host?.walletKind ?? null,
      relayerUrl: services.relayerUrl,
      fetchImpl: services.fetchImpl,
      gasless: services.gasless,
      wait: services.wait,
      locks: services.locks,
    };
  }

  function spendingAuth(target: PurchaseTarget): ShopAuthorization {
    const { spender, chainId } = manaSpenderFor("combined", target);
    return getManaSpendingAuthorization(chainId, spender);
  }

  async function resolveTarget(ctx: RailContext, offer: PurchaseOffer): Promise<PurchaseTarget> {
    const cartLine: CartLine = {
      id: "combined",
      asset: line.asset,
      quantity: 1,
      method: "mana",
      listing: line.listing ?? {},
      display: line.display,
      provenance: line.provenance ?? {},
      seen: offer,
      addedAt: 0,
    };
    const outcome = await resolveLine(cartLine, offer, wallet.session, ctx.buyer, services.resolvers);
    if (outcome.status !== "buyable") {
      throw new Error(outcome.status === "own" ? "This is your own listing." : outcome.status === "stale" ? "The price changed. Check it again before buying." : "This item is no longer available.");
    }
    return purchaseTargetFor(outcome.resolved);
  }

  async function start() {
    if (busy) return;
    const review = attempts.begin();
    confirmed.current = review;
    const ctx = context(review);
    if (!ctx || blocked || !offer || !mixed) return;
    const earlier = readSplitHold(ctx.buyer, lineId);
    if (earlier) {
      setSent(earlier);
      setPhase({ kind: "review" });
      return;
    }
    if (!services.locks) {
      setPhase({ kind: "error", message: UNGUARDED });
      return;
    }
    setPhase({ kind: "working" });
    if (activeAccount.current === null) {
      const asked = accountChanges.current;
      const reading = ctx.provider.request({ method: "eth_accounts" });
      const accounts = (await within(reading, services.accountReadMs ?? ACCOUNT_READ_MS).catch(() => [])) as string[] | undefined;
      if (!mounted.current) return;
      if (accountChanges.current === asked) activeAccount.current ??= accounts?.[0]?.toLowerCase() || null;
    }
    if (activeAccount.current?.toLowerCase() !== ctx.buyer.toLowerCase()) {
      setPhase({ kind: "error", message: activeAccount.current ? OTHER_WALLET_ACCOUNT : NO_WALLET_ACCOUNT });
      return;
    }
    await proveCreditsOver(ctx.buyer);
    const blockedNow = splitBlock(ctx.buyer, false);
    if (blockedNow) {
      setPhase({ kind: "error", ...blockedNow });
      return;
    }
    const agreedTerms: Terms = { offer, mixed, buyer: ctx.buyer };
    terms.current = agreedTerms;
    setAgreed(mixed);
    try {
      const target = await resolveTarget(ctx, agreedTerms.offer);
      const auth = spendingAuth(target);
      const allowed = await exactAllowanceReady(auth, ctx.buyer, agreedTerms.mixed.manaWei, ctx.reader);
      if (!allowed && needsApprovalStep(ctx.walletKind, false)) {
        setPhase({ kind: "approve", auth });
        return;
      }
      await pay(ctx, agreedTerms, target);
    } catch (e) {
      setPhase({ kind: "error", message: friendlyError(e, FALLBACK, { sale: true }) });
    }
  }

  async function pay(ctx: RailContext, agreedTerms: Terms, known?: PurchaseTarget, held?: HeldGrant) {
    setPhase({ kind: "working" });
    if (!services.locks) {
      held?.release();
      setPhase({ kind: "error", message: UNGUARDED });
      return;
    }
    let target: PurchaseTarget;
    try {
      target = known ?? (await (held ? within(resolveTarget(ctx, agreedTerms.offer), services.listingReadMs ?? LISTING_READ_MS) : resolveTarget(ctx, agreedTerms.offer)));
    } catch (e) {
      if (held && handedGrant.current === held) handedGrant.current = null;
      held?.release();
      setPhase({ kind: "error", message: friendlyError(e, FALLBACK, { sale: true }) });
      return;
    }
    const grantName = exactGrantLock(spendingAuth(target), ctx.buyer);
    if (held) {
      if (handedGrant.current === held) handedGrant.current = null;
      if (held.released() || held.name !== grantName || !stillAgreed(agreedTerms)() || !ctx.review.live()) {
        held.release();
        if (mounted.current && terms.current === agreedTerms) setPhase({ kind: "error", message: FALLBACK });
        return;
      }
    }
    // The exact grant's lock, then the item's, in every window in that order: the sale reconciles and spends the manager's
    // allowance with no approval starting beside it, and holds the item's record from its first read to its last write,
    // so two windows never both find it free and both send.
    const grantRelease = held?.release ?? (await webLock(services.locks, grantName));
    if (!grantRelease) {
      setPhase({ kind: "error", message: APPROVING_ELSEWHERE });
      return;
    }
    try {
      const inFlight = splitBlock(ctx.buyer, false);
      if (inFlight) {
        setPhase({ kind: "error", ...inFlight });
        return;
      }
      const claim = await claimSplitHold(services.locks, ctx.buyer, lineId);
      if (claim.kind === "held") {
        setSent(claim.hold);
        setPhase({ kind: "review" });
        return;
      }
      if (claim.kind !== "claimed") {
        setPhase({ kind: "error", message: claim.kind === "busy" ? ELSEWHERE : UNGUARDED });
        return;
      }
      try {
        await payHeld({ ...ctx, grantLockHeld: true, review: liveWhile(ctx.review, stillAgreed(agreedTerms)) }, agreedTerms, target, claim.attempt);
      } finally {
        claim.release();
      }
    } finally {
      grantRelease();
    }
  }

  async function payHeld(ctx: RailContext, { mixed }: Terms, target: PurchaseTarget, attempt: string) {
    let creditId: string | null = null;
    let creditExpiresAt: number | null = null;
    let sentHash: string | null = null;
    let sentChain: number | null = null;
    const kept: { sale: SplitSale | null; reverted: string | null } = { sale: null, reverted: null };
    let dispatched = false;
    const itemName = line.display.name;
    const holdConfirming = (record: SplitHold): boolean => {
      const kept = writeSplitHold(ctx.buyer, lineId, record);
      setSent(record);
      setPhase({ kind: "pending" });
      if (!kept) setNotice(UNKEPT);
      return kept;
    };
    const settledLive = async (record: SplitHold): Promise<boolean> => {
      const settled = await settleSplitHold(record, { account: ctx.buyer, reader: ctx.reader, client: ctx.client, finalizedTime: readerFinalizedTime(ctx.reader, services.finalizedTimeMs) }).catch(() => null);
      if (settled?.kind !== "spent" && settled?.kind !== "elsewhere") return false;
      if (!clearSplitHold(ctx.buyer, lineId, attempt)) {
        if (holdConfirming(settled.kind === "spent" ? { ...record, txHash: settled.txHash } : record)) setNotice(UNCLEARED);
        return true;
      }
      setSent(null);
      if (settled.kind === "spent") {
        setPhase({ kind: "success", txHash: settled.txHash });
        finished(settled.txHash);
      } else setPhase({ kind: "error", message: SPENT_ELSEWHERE });
      return true;
    };
    try {
      const saleChain = manaSpenderFor("combined", target).chainId;
      sentChain = saleChain;
      const price = target.kind === "trade" ? tradeManaPrice(target.trade, target.coupon) : BigInt(target.mint.item.priceWei);
      if (price === null) throw new Error("This listing is priced in USD, so it can't be paid with Credits and MANA together.");
      const item = line.asset.token.kind === "item" ? { contractAddress: line.asset.contract, itemId: line.asset.token.itemId } : undefined;
      if (!ctx.review.live()) throw new SaleCancelledError();
      const authorized = await authorizeUsdCredit(
        mixed.priceCents,
        {
          ...(target.kind === "trade" ? { tradeId: target.trade.id } : {}),
          ...(item ? { item } : {}),
          creditsCents: mixed.creditsCents,
          session: { walletKind: wallet.session.kind === "web3" ? "web3" : "web2" },
        },
        ctx.client,
        ctx.review,
      );
      creditId = authorized.credit.id;
      creditExpiresAt = authorized.credit.expiresAt;
      const { gapWei: gap } = splitTerms({
        priceWei: price,
        quotedCents: mixed.priceCents,
        partCents: mixed.creditsCents,
        credit: authorized.credit,
        confirmedWei: mixed.manaWei,
      });
      const id = creditId;
      guard.current.submitStarted(id);
      const recordSale = (sale: SplitSale) => {
        kept.sale = sale;
        if (!writeSplitHold(ctx.buyer, lineId, { at: Date.now(), attempt, txHash: null, chainId: saleChain, creditId: id, creditExpiresAt, sale, itemName })) {
          throw new SplitNotRecorded(NOT_RECORDED);
        }
      };
      const gapArgs = {
        credits: [{ ...authorized.credit }],
        manaGapWei: gap,
        onBroadcast: ({ txHash }: { txHash: string }) => {
          sentHash = txHash;
          guard.current.broadcast(id, txHash);
        },
        onReverted: ({ txHash }: { txHash: string | null }) => {
          if (txHash) kept.reverted = txHash;
        },
        onUnobservable: () => guard.current.unobservable(id),
        onDispatch: (call: SplitDispatch) => {
          recordSale({
            buyer: ctx.buyer.toLowerCase(),
            chainId: saleChain,
            manager: call.manager.toLowerCase(),
            creditId: id,
            creditWei: authorized.credit.amount,
            gapWei: gap.toString(),
            target: call.target.toLowerCase(),
            selector: call.selector,
            callData: call.callData,
            hold: { line: lineId, attempt },
          });
          dispatched = true;
        },
        onEnvelope: (dispatchedAs: `0x${string}`) => {
          if (!kept.sale) throw new SplitNotRecorded(NOT_RECORDED);
          recordSale({ ...kept.sale, envelope: splitEnvelope(dispatchedAs) });
        },
      };
      const hash =
        target.kind === "trade"
          ? await buyWithCreditsAndMana(ctx, { trade: target.trade, coupon: target.coupon, ...gapArgs })
          : await buyMintWithCreditsAndMana(ctx, { mint: target.mint, ...gapArgs });
      guard.current.submitFinished(id);
      // A successful receipt for the hash the rail returned is no proof on its own (the relay may answer another
      // transaction's hash): it completes only once attributed to this sale, as Check again does; until then it is held,
      // with that hash, and shown confirming.
      const returned: SplitHold = { at: Date.now(), attempt, txHash: hash, chainId: sentChain, creditId: id, creditExpiresAt, sale: kept.sale, itemName };
      if (!(await settledLive(returned))) holdConfirming(returned);
    } catch (e) {
      if (creditId) guard.current.submitFinished(creditId);
      const stillPending = isSettlementPending(e) || isPendingTxError(e) || isMetaTxPending(e);
      // Its own bytes mined and reverted say only that THAT invocation failed: a sibling of the same terms may have run, and
      // a credit the node retired stays spendable until it expires. So the revert releases nothing and retires no credit:
      // the node's record may settle it at once (a replay it settled, or the credit spent elsewhere); if not, it is held.
      if (dispatched && kept.reverted && creditId && kept.sale) {
        const revertedAs: SplitHold = { at: Date.now(), attempt, txHash: kept.reverted, chainId: sentChain, creditId, creditExpiresAt, sale: kept.sale, itemName };
        if (await settledLive(revertedAs)) return;
      }
      if (dispatched && (stillPending || (creditId !== null && guard.current.mayBeConsumed(creditId)))) {
        holdConfirming({ at: Date.now(), attempt, txHash: sentHash, chainId: sentChain, creditId, creditExpiresAt, sale: kept.sale, itemName });
        return;
      }
      if (creditId && !guard.current.mayBeConsumed(creditId)) await cancelUsdIntents([creditId], ctx.client).catch(() => 0);
      const message =
        e instanceof SplitNotRecorded
          ? NOT_RECORDED
          : e instanceof SaleCancelledError
            ? e.message
            : e instanceof GrantNotRecordedError ||
                e instanceof ExactGrantUnavailableError ||
                e instanceof GrantCancelledError ||
                e instanceof GrantNotInEffectError ||
                e instanceof GrantUncheckedError
              ? nothingBought(e.message)
            : isAuthorizationPending(e) || (stillPending && !dispatched)
              ? "Your MANA approval is still confirming, so nothing was bought. Try again in a moment."
              : isRejection(e) || isSignatureDeclined(e)
                ? "You cancelled the request in your wallet. Nothing was charged."
                : isRevertedTxError(e)
                  ? APPROVAL_REVERTED
                  : friendlyError(e, FALLBACK, { sale: true });
      if (dispatched && !clearSplitHold(ctx.buyer, lineId, attempt)) {
        setUnsent({ attempt, message });
        setSent(readSplitHoldRecord(ctx.buyer, lineId));
        setNotice(UNCLEARED);
        setPhase({ kind: "pending" });
        return;
      }
      setPhase({ kind: "error", message });
    }
  }

  async function clearChecked(record: SplitHold, account: string): Promise<"cleared" | "busy" | "replaced"> {
    const clearing = await clearSettledSplitHold(services.locks, account, lineId, record);
    if (clearing.kind === "busy") {
      setNotice(clearing.unremoved ? UNCLEARED : services.locks ? CHECKING_ELSEWHERE : UNCHECKABLE);
      return "busy";
    }
    if (clearing.kind === "replaced") {
      setSent(clearing.current);
      if (!clearing.current && phase.kind === "pending") setPhase({ kind: "review" });
      return "replaced";
    }
    return "cleared";
  }

  async function checkRecord(record: SplitHold, account: string | null) {
    if (unsent && record.attempt === unsent.attempt && account) {
      const cleared = await clearChecked(record, account);
      if (cleared === "busy") return;
      setUnsent(null);
      if (cleared === "replaced") return;
      setSent(null);
      setPhase({ kind: "error", message: unsent.message });
      return;
    }
    const settled = await settleSplitHold(record, { account, reader: services.reader, client: services.client, finalizedTime });
    if (!settled || !account) return;
    if (settled.kind === "expiring") {
      const noted = await noteSplitHoldExpiry(services.locks, account, lineId, record);
      const after = readSplitHold(account, lineId);
      const sameRun = after && record.txHash && !after.txHash && after.attempt !== null && after.attempt === record.attempt && after.sale?.buyer === record.sale?.buyer && after.chainId === record.chainId;
      setSent(sameRun ? { ...after, txHash: record.txHash } : after);
      setNotice(noted === "busy" ? (services.locks ? CHECKING_ELSEWHERE : UNCHECKABLE) : noted === "noted" ? EXPIRING : null);
      return;
    }
    if ((await clearChecked(record, account)) !== "cleared") return;
    setSent(null);
    if (settled.kind === "spent") {
      setPhase({ kind: "success", txHash: settled.txHash });
      finished(settled.txHash);
    } else if (settled.kind === "elsewhere") {
      setPhase({ kind: "error", message: SPENT_ELSEWHERE });
    } else if (phase.kind === "pending") {
      setPhase({ kind: "review" });
    }
  }

  return {
    phase,
    busy,
    agreed,
    blocked,
    start,
    grant: async () => {
      const ctx = context(confirmed.current);
      if (phase.kind !== "approve") return;
      if (!ctx) throw new Error("Connect your wallet again to approve.");
      const agreedTerms = terms.current;
      if (!agreedTerms) throw new Error("Start the purchase again to approve.");
      const auth = phase.auth;
      await proveCreditsOver(ctx.buyer);
      const target = await resolveTarget(ctx, agreedTerms.offer);
      const grantName = exactGrantLock(auth, ctx.buyer);
      if (exactGrantLock(spendingAuth(target), ctx.buyer) !== grantName) throw new Error("Start the purchase again to approve.");
      const release = ctx.locks ? await webLock(ctx.locks, grantName) : null;
      if (ctx.locks && !release) throw new GrantInProgressElsewhereError();
      let heldBack: string | null = null;
      try {
        if (!stillAgreed(agreedTerms)() || !ctx.review.live()) throw new GrantCancelledError();
        const blocked = splitBlock(ctx.buyer, true);
        if (blocked) throw new GrantCancelledError(blocked.message);
        await setAuthorization({
          auth: phase.auth,
          active: true,
          amount: agreedTerms.mixed.manaWei,
          provider: ctx.provider,
          account: ctx.buyer,
          walletKind: ctx.walletKind,
          reader: ctx.reader,
          relayerUrl: ctx.relayerUrl,
          fetchImpl: ctx.fetchImpl,
          locks: ctx.locks,
          grantLockHeld: release !== null,
          review: {
            live: () => {
              heldBack = splitBlock(ctx.buyer, true)?.message ?? null;
              return heldBack === null && ctx.review.live() && stillAgreed(agreedTerms)();
            },
          },
        });
      } catch (e) {
        release?.();
        throw e instanceof ReviewEndedError && heldBack ? new GrantCancelledError(heldBack) : e;
      }
      if (release) handedGrant.current = heldGrant(release, grantName, agreedTerms);
    },
    approved: () => {
      const ctx = context(confirmed.current);
      const handed = handedGrant.current;
      if (mounted.current && ctx && terms.current && (!handed || handed.terms === terms.current)) void pay(ctx, terms.current, undefined, handed ?? undefined);
      else {
        handedGrant.current = null;
        handed?.release();
      }
    },
    declined: () => {
      attempts.end();
      setPhase({ kind: "error", message: "MANA spending was not approved, so nothing was bought." });
    },
    reset: () => {
      if (!busy) setPhase({ kind: "review" });
    },
    remembered: sent !== null,
    checkable: !!sent && (unsent?.attempt === sent.attempt || splitHoldCheckable(sent, Date.now())),
    checking,
    notice,
    unsent: unsent && sent?.attempt === unsent.attempt ? unsent.message : null,
    checkAgain: async () => {
      if (checkingNow.current) return;
      setNotice(null);
      const account = wallet.account;
      const stored = readSplitHoldRecord(account, lineId);
      if (!stored) {
        setSent(null);
        if (phase.kind === "pending") setPhase({ kind: "review" });
        return;
      }
      const known = sent && sent.txHash && !stored.txHash && stored.attempt !== null && stored.attempt === sent.attempt && stored.sale?.buyer === account?.toLowerCase();
      const record = known ? { ...stored, txHash: sent.txHash, chainId: sent.chainId } : stored;
      checkingNow.current = true;
      setChecking(true);
      try {
        await checkRecord(record, account);
      } finally {
        checkingNow.current = false;
        setChecking(false);
      }
    },
  };
}

export default function CombinedBuy({ line, offer, mixed, onClose, onDone, changed = false }: CombinedBuyProps) {
  const { phase, busy, agreed, blocked, start, grant, approved, declined, remembered, checkable, checking, notice, unsent, checkAgain } = useCombinedBuy({ line, offer, mixed, onDone, changed });
  const title = `Buy ${line.display.name}`;
  const credits = `${mixed.credits} ${mixed.credits === 1 ? "Credit" : "Credits"}`;
  const mana = `${formatMana(mixed.manaWei, { group: true })} MANA`;

  useEffect(() => {
    if (changed && phase.kind === "approve") declined();
  }, [changed, phase.kind, declined]);

  if (phase.kind === "approve") {
    if (changed) return null;
    return <AuthorizeStep auth={phase.auth} requiredWei={(agreed ?? mixed).manaWei} grant={grant} onAuthorized={approved} onCancel={declined} />;
  }

  return (
    <Modal title={title} onClose={onClose} dismissible={!busy} closeButton={!busy} data-testid="combined-buy">
      <div className="shop-orderbuy">
        {phase.kind === "success" ? (
          <>
            <p role="status">Purchase complete. {line.display.name} is on its way to your wallet.</p>
            <Button size="md" onClick={onClose}>Done</Button>
          </>
        ) : phase.kind === "pending" || (remembered && phase.kind === "review") ? (
          <>
            <p role="status">{unsent ?? "The purchase was sent and is still confirming. It was not sent twice; check your purchases in a moment."}</p>
            {notice ? (
              <p className="shop-orderbuy__note" role="status" data-testid="combined-check-notice">
                {notice}
              </p>
            ) : null}
            <div className="shop-orderbuy__actions">
              <Button size="md" onClick={() => void checkAgain()} disabled={checking || !checkable} data-testid="combined-check-again">
                Check again
              </Button>
              <Button size="md" variant="outline" onClick={onClose}>
                Close
              </Button>
            </div>
          </>
        ) : (
          <>
            <dl className="shop-orderbuy__terms">
              <div>
                <dt>From your Credits</dt>
                <dd data-testid="combined-credits">{credits}</dd>
              </div>
              <div>
                <dt>From your wallet</dt>
                <dd data-testid="combined-mana">{mana}</dd>
              </div>
            </dl>
            <p className="shop-orderbuy__note">One transaction pays both. Your Credits are used first; MANA covers the rest.</p>
            {changed && (phase.kind === "review" || phase.kind === "error") ? (
              <p className="shop-orderbuy__note" role="status" data-testid="purchase-changed">
                This listing changed. Close and review it again.
              </p>
            ) : null}
            {blocked ? <p className="shop-orderbuy__note" role="status">{blocked}</p> : null}
            {busy ? (
              <p className="shop-orderbuy__note" role="status" aria-live="polite">
                Confirm in your wallet…
              </p>
            ) : null}
            {phase.kind === "error" ? (
              <p className="shop-orderbuy__error" role="alert">
                {phase.message}
              </p>
            ) : null}
            {phase.kind === "error" && phase.held ? (
              <p className="shop-orderbuy__note">
                <Link to={phase.held.href} className="shop-orderbuy__link" data-testid="combined-held-item">
                  Open {phase.held.name}
                </Link>
              </p>
            ) : null}
            <div className="shop-orderbuy__actions">
              <Button size="md" onClick={() => void (changed ? undefined : start())} disabled={!!blocked || busy || changed} data-testid="combined-confirm">
                {busy ? "Working…" : `Pay ${credits} + ${mana}`}
              </Button>
              <Button size="md" variant="outline" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
