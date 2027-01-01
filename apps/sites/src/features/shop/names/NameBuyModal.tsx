// from: shop@2d3bf62:app/src/components/NameBuyModal/NameBuyModal.tsx, marketplace@f3956826:
// webapp/src/components/Modals/ClaimNameFatFingerModal/ClaimNameFatFingerModal.tsx (the re-entry gate),
// catalyrst-v2 ui3/src/marketplace/workflows/MkClaimNameWizardView.tsx and pages/MkClaimNamePage.tsx (superseded)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace sources). Licensed under the Apache License, Version 2.0.
import { ERROR_COPY, relayLimitText, relayWaitText } from "@shop/checkout/lib/errors";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { assertReviewLive, ReviewEndedError } from "@shop/model/review";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";

import {
  Alert,
  Button,
  CartItem,
  CreditsPack,
  DclLogo,
  GeneralExternalLink,
  GeneralVerified,
  InputWebCreatorTools,
  Modal,
  PaymentOption,
  ProgressBar,
  ShopCreditsCardArt,
  ShopNameCardArt,
  Spinner,
} from "@dcl/one-ui";
import type { UnityCreditPack } from "@catalyst-api/credits/UnityCreditPack";
import { isShopApiError } from "@shop/api/client";
import { CARD_CLOSED, cardRefusal, decodeCardPurchases, type CardPurchases } from "@shop/credits/credits";
import { type ShopClient } from "@shop/api/shop";
import { chainLabel } from "@shop/model/chain";
import { creditsCeil, creditsFloor, formatMana, usdCents, type ManaWei } from "@shop/model/money";
import { offerQuote, type PurchaseOffer } from "@shop/model/purchase";
import { outageText, optionStateText } from "@shop/payment/copy";
import { presentPayment } from "@shop/payment/present";
import { landChainId } from "@/data/lib/shop/land-chain";
import { landNetwork } from "@shop/land/contracts";
import { erc20Abi, readContract, rpcReader, txHref, TxPendingError, TxRevertedError, type ChainReader } from "@dcl/one-ui/apps/shop/land/evm";
import { confirmBought } from "../market/lib/confirmed-sales";
import { useAssignName } from "./AssignName";
import { useLandWallet } from "../land/useLandWallet";
import { useResource } from "../land/useResource";
import { metaTxProviderShim } from "@dcl/one-ui/apps/shop/checkout/lib/authorizations";
import { chainContracts } from "@/data/lib/shop/checkout/chain/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { CLEARING_FIRST } from "@shop/market/lib/allowance";
import { useTxWatch } from "../market/components/useTxWatch";
import { nonceKnown } from "@shop/market/lib/sent";
import { ALLOWANCE_CLEARED, APPROVAL_CONFIRMED, APPROVAL_DROPPED, APPROVAL_REVERTED, APPROVAL_STILL_PENDING, RELOAD_IF_CANCELLED, SALE_DROPPED } from "../market/lib/tx";
import { NAME_PRICE_WEI } from "@shop/names/name";
import {
  relayedUseCreditsSubmitter,
  walletUseCreditsSubmitter,
  creditsChainFor,
  InsufficientManaError,
  NameApprovalPendingError,
  NameCreditsClosedError,
  creditsUndecided,
  NameNotRegisteredError,
  NameRouteCostTooHighError,
  NameSettlementUnknownError,
  NameTakenError,
  pollAcrossNameStatus,
  registerNameWithEthereumMana,
  registerNameWithUsdCredits,
  settlePendingRegistration,
  type NameBuyStage,
  type UseCreditsSubmitter,
} from "./names";
import { lookAtName, type NameWait } from "./lookAtName";
import { clearNameResume, stashNameResume } from "./resume";
import { noteSpentCredits } from "@shop/credits/spentCredits";
import { pageLocalStorage } from "@web-core/pageStorage";
import { useCardSwitch } from "../credits/cardSwitch";
import { readCreditsAgain, useReturningCredits } from "../credits/hooks";
import { CreditsOnHoldNotice, CreditsOnHoldText } from "../checkout/components/CreditsOnHold";
import { grantedPackArt } from "../credits/packArt";
import { bindTopUpReturn, clearTopUpHandoffs, stashTopUpReturn } from "../credits/returns";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { CreditsAmount, ManaAmount } from "../discovery/components/PriceTag";
import styles from "@dcl/one-ui/apps/shop/ShopNameBuyModal.module.css";
import "./names.css";
import { creditsToUsd, newCheckoutId, reportNameBought, reportNameCheckoutClicked, reportNamePurchased } from "../market/lib/funnelEvents";

type Rail = "credits" | "mana" | "mixed";
/** Confirm; Buy Credits (`packs`), its order being created (`ordering`) and, back from the checkout, Credits added
 *  (`added`); the purchase (`completing`) and how it ended, or what it still waits for: `pending`, paid and being
 *  registered; `unconfirmed`, sent with no receipt yet, so it can still fail; `approval-pending`, only its MANA approval
 *  was sent. Those three keep checking (`useTxWatch`) and move on by themselves. */
type Phase = "confirm" | "packs" | "ordering" | "added" | "completing" | "success" | "pending" | "unconfirmed" | "approval-pending" | "error";

const POLYGON_MANA: Record<number, string> = { 137: "0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4", 80002: "0x7ad72b9f944ea9793cf4055d88f81138cc2c63a0" };

/** Where a pack checkout started here comes back to once its Credits land: this page, which reopens the dialog. */
const NAMES_PATH = "/shop/names";

/** How far the registration has got, on the Completing step's bar. The bar never fills before the step ends. */
const STAGE_PROGRESS: Record<NameBuyStage, number> = {
  preparing: 1,
  clearing: 1,
  "awaiting-confirmation": 2,
  approving: 2,
  confirming: 3,
  registering: 4,
};

/** Completing (Credits)'s bar: the order is being created, and the browser leaves for the checkout once it is. */
const ORDER_PROGRESS = 4;

/** The Confirm step's line once what the wallet was asked first confirmed while the dialog waited for it. */
const STEP_CONFIRMED = {
  approve: APPROVAL_CONFIRMED,
  clear: ALLOWANCE_CLEARED,
};

/** How often the crossing to Ethereum is asked about: it takes minutes, and the bridge's own service answers. */
const CROSSING_POLL_MS = 10_000;

/** A pack's price, as the packs and the Total show it. */
const usd = (amount: number) => `$${amount.toFixed(2)}`;

export type NameBuyModalProps = {
  name: string;
  offer: PurchaseOffer;
  onClose(): void;
  client?: ShopClient;
  readerFor?: (chainId: number) => ChainReader;
  submitUseCredits?: UseCreditsSubmitter;
  iapMode?: boolean;
  /**
   * The Credits a pack checkout started from this dialog just added, for this NAME: the buyer is back from it, and the
   * dialog opens on Credits added, whose DONE goes on to Confirm.
   */
  creditsAdded?: number;
  /** DONE on Credits added: the Credits were seen, so the page doesn't open on them again. */
  onAddedSeen?(): void;
  timing?: { wait?: { pollMs?: number; timeoutMs?: number }; acrossPoll?: { intervalMs?: number; maxAttempts?: number; fetchImpl?: typeof fetch }; watchMs?: number };
};

/** Nothing here signs the purchase. `first`: what the buyer does before another try. */
class NoSignerError extends Error {
  readonly first: "signIn" | "connect";
  constructor(first: "signIn" | "connect", text: string) {
    super(text);
    this.first = first;
  }
}

function escapeName(name: string): string {
  return name.replace(/[^A-Za-z0-9]/g, "");
}

export default function NameBuyModal({ name, offer, onClose, client: givenClient, readerFor, submitUseCredits, iapMode = false, creditsAdded, onAddedSeen, timing }: NameBuyModalProps) {
  const client = givenClient ?? shopClient();
  const wallet = useLandWallet();
  // One nobody knows how it signed in may be an email account: it signs in again, and reads nothing of a wallet.
  const noSigner = (connect: string) => (wallet.signInUnknown ? new NoSignerError("signIn", "Sign in again to continue.") : new NoSignerError("connect", connect));
  const navigate = useNavigate();
  const ethChain = landChainId();
  const polygonChain = creditsChainFor(ethChain);
  const reader = (chainId: number) => (readerFor ? readerFor(chainId) : rpcReader(chainId));
  const formId = useId();

  // After a Credits purchase, or a 402 that found the Credits short, the balance shown is stale until a load started
  // after it settles: `useResource` keeps the old figure "ready" until its reload effect runs (and while it loads), so
  // its status alone would paint the old balance for a frame. Only a load started after it settles it: "fresh" when it
  // answers, "failed" when it can't. A reload aborts the load in flight only once its effect runs, so a load from before
  // can still answer in between: each read again bumps `balanceReads`, and a load settles nothing unless it was started
  // after the latest one. A first read that fails stays "fresh": with no figure shown, the server decides.
  const [balanceRead, setBalanceRead] = useState<"fresh" | "stale" | "failed">("fresh");
  const balanceReads = useRef(0);
  // The node's card switch, from the same read (`cardPurchases`): off, no Credits are offered for sale
  // here, and a note says why. Unknown until the read lands.
  const [card, setCard] = useState<CardPurchases | undefined>(undefined);
  const credits = useResource(
    wallet.account
      ? (signal) => {
          const read = balanceReads.current;
          const latest = () => !signal.aborted && read === balanceReads.current;
          return client.credits.balance(wallet.account!, { signal }).then(
            (r) => {
              if (latest()) {
                setBalanceRead("fresh");
                setCard(decodeCardPurchases(r.cardPurchases));
              }
              return usdCents(Number(r.usd?.balanceCents ?? 0));
            },
            (e: unknown) => {
              if (latest()) setBalanceRead((was) => (was === "stale" ? "failed" : was));
              throw e;
            },
          );
        }
      : null,
    [wallet.account, client],
  );
  // The switch BUY CREDITS follows (`useCardSwitch`): the read's answer, or open once it has been pending for
  // CARD_READ_BOUND_MS, so a slow read lets the pack be bought (the node refuses a payment itself while it is off). No
  // account, or a read that failed before any answered, leaves the node's own refusal to say so.
  const cardSwitch = useCardSwitch(!wallet.account ? "open" : (card ?? (credits.status === "error" ? "open" : undefined)), wallet.account);
  const cardClosed = cardSwitch === "paused" ? cardSwitch : null;
  const cardPending = cardSwitch === undefined;
  const queries = useQueryClient();
  const readBalanceAgain = () => {
    balanceReads.current += 1;
    setBalanceRead("stale");
    credits.reload();
    readCreditsAgain(queries);
  };
  // The shared balance is read again while Credits are on hold: once they are back, this dialog's own reads them too.
  const returning = useReturningCredits(wallet.account);
  const wasReturning = useRef(0);
  const { reload: reloadCredits } = credits;
  useEffect(() => {
    const now = returning?.credits ?? 0;
    if (now < wasReturning.current) reloadCredits();
    wasReturning.current = now;
  }, [returning, reloadCredits]);
  const ethMana = useResource<bigint>(
    wallet.session.kind === "web3" && wallet.account ? (signal) => readContract<bigint>(reader(ethChain), landNetwork(ethChain).mana, erc20Abi, "balanceOf", [wallet.account], signal) : null,
    [wallet.account, wallet.session.kind, ethChain],
  );
  const polygonMana = useResource<bigint>(
    wallet.session.kind === "web3" && wallet.account && POLYGON_MANA[polygonChain]
      ? (signal) => readContract<bigint>(reader(polygonChain), POLYGON_MANA[polygonChain]!, erc20Abi, "balanceOf", [wallet.account], signal)
      : null,
    [wallet.account, wallet.session.kind, polygonChain],
  );

  const view = useMemo(
    () => presentPayment(offer, wallet.session, { creditsBalance: credits.data ?? null, manaBalance: (ethMana.data ?? null) as ManaWei | null }),
    [offer, wallet.session, credits.data, ethMana.data],
  );
  const mixed = useMemo(() => {
    if (polygonMana.data == null) return null;
    const alt = presentPayment(offer, wallet.session, { creditsBalance: credits.data ?? null, manaBalance: polygonMana.data as ManaWei, report: () => {} });
    const creditsOpt = alt.options.find((o) => o.method === "credits");
    const opt = alt.options.find((o) => o.method === "mana");
    return creditsOpt?.state.kind === "topUpRequired" ? (opt?.mixed ?? null) : null;
  }, [offer, wallet.session, credits.data, polygonMana.data]);

  const creditsOpt = view.options.find((o) => o.method === "credits") ?? null;
  const manaOpt = view.options.find((o) => o.method === "mana") ?? null;
  // The rail the buyer picked; until they pick one, and whenever theirs can't pay, the dialog's own choice.
  const [chosen, setChosen] = useState<Rail | null>(null);
  const [phase, setPhase] = useState<Phase>(creditsAdded ? "added" : "confirm");
  const [reentry, setReentry] = useState("");
  const [stage, setStage] = useState<NameBuyStage>("preparing");
  const [error, setError] = useState<{ text: string; retryUnsafe: boolean; /** It may still go through, or spent its Credits: none are said to come back beside it. */ undecided: boolean; creditsClosed?: boolean; /** What it takes before another try: a new sign-in, or a wallet. */ first?: "signIn" | "connect" } | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [closedCredits, setClosedCredits] = useState(false);
  // The rail the purchase used, kept from BUY on: the balances reload after it, which can change `rail`, and every
  // step after Confirm (the price on the error step, the transaction link) is about the purchase that ran.
  const [paidWith, setPaidWith] = useState<Rail | null>(null);
  // Who it is for, kept with it: the wallet may move to another account while the dialog waits.
  const [buyer, setBuyer] = useState<string | null>(null);
  // What the wallet was asked before the purchase, while that is what the dialog waits for; then, back on Confirm, done.
  const [firstStep, setFirstStep] = useState<"clear" | "approve">("approve");
  const [stepDone, setStepDone] = useState(false);
  const started = useRef(false);
  // The Credits and MANA split the purchase ran with: the balances reload after it, which changes the one offered.
  const paid = useRef<typeof mixed>(null);
  // The buyer's confirmation (`@shop/model/review`), begun on Buy and ended when the dialog goes.
  const attempts = useReviewAttempts();
  // Only the purchase holds the dialog open. A Credits order being created can still be left: closing ends its attempt,
  // so an answer that comes later opens no checkout and saves nothing.
  const busy = phase === "completing";

  const creditsQuote = offerQuote(offer, "credits");
  const priceCredits = creditsQuote?.method === "credits" ? creditsCeil(creditsQuote.quoted) : null;
  const manaQuote = manaOpt?.quote?.method === "mana" ? manaOpt.quote.amount : null;
  const matches = reentry.trim().toLowerCase() === name.toLowerCase();
  // The balance read again after a 402 couldn't be read: the figure shown is known to be stale, so Credits isn't offered
  // on it. Opening the dialog again reads it again.
  const unchecked = balanceRead === "failed";
  const creditsState = closedCredits || unchecked ? ({ kind: "unavailable", missing: null } as const) : creditsOpt?.state;
  const shortBy = creditsState?.kind === "topUpRequired" ? creditsCeil(creditsState.short) : 0;
  // The buyer's own Credits coming back are enough: there is nothing to buy but the wait.
  const waitCovers = returning !== null && returning.credits >= shortBy;

  // The payment rows (`payment-option`): an offered rail that can't pay is a disabled row, and the dialog picks the
  // buyer's rail, else the primary one, else the first that can pay.
  const offered: Rail[] = [...(creditsOpt ? (["credits"] as const) : []), ...(manaOpt ? (["mana"] as const) : [])];
  const canPay = (r: Rail) => (r === "credits" ? creditsState?.kind === "ready" : r === "mana" ? manaOpt?.state.kind === "ready" : false);
  const fallback: Rail = canPay(view.primary) ? view.primary : (offered.find(canPay) ?? view.primary);
  const rail: Rail = chosen !== null && offered.includes(chosen) && canPay(chosen) ? chosen : fallback;
  // The Credits arrived while a pack was being chosen (the ones on hold came back): there is none to buy any more.
  const creditsPay = canPay("credits");
  useEffect(() => {
    if (phase === "packs" && creditsPay) setPhase("confirm");
  }, [phase, creditsPay]);
  // Nothing can pay and the Credits are short: the step is Not enough funds, whose action buys Credits.
  const noFunds = creditsState?.kind === "topUpRequired" && !offered.some(canPay);
  const showRows = offered.length > 1 && !noFunds;
  const rowsRef = useRef<HTMLFieldSetElement>(null);
  const creditsBlocked = !canPay("credits");
  const manaBlocked = !canPay("mana");
  // One nobody knows how it signed in, whose wallet here isn't known to be its own: it signs in again, and that wallet is
  // asked for nothing, not even another network. Buy waits while the wallet hasn't said.
  const signsInAgain = wallet.signInUnknown && wallet.accountMismatch;
  const wrongNetwork = rail === "mana" && !!wallet.provider && !wallet.walletUnread && !signsInAgain && !wallet.onChain(ethChain);

  const chosenReady =
    !wallet.walletUnread &&
    (rail === "credits"
      ? creditsState?.kind === "ready"
      : rail === "mana"
        ? manaOpt?.state.kind === "ready" && !wrongNetwork
        : !!mixed && !!wallet.provider && (!!wallet.signer || signsInAgain));

  // Buy Credits: the node's packs in its order, read while the step or its order is up, and the first that covers the
  // shortfall picked until the buyer picks another (none when none covers it).
  const packsUp = !iapMode && (phase === "packs" || phase === "ordering");
  const packs = useResource<UnityCreditPack[]>(
    packsUp ? (signal) => client.packs.list({ signal }).then((r) => [...(r.packs ?? [])].sort((a, b) => a.order - b.order)) : null,
    [client],
  );
  const packList = packs.data ?? [];
  const [pickedPack, setPickedPack] = useState<string | null>(null);
  const activePack = packList.find((p) => p.id === pickedPack) ?? packList.find((p) => p.credits >= shortBy) ?? null;
  // The order is for the pack and buyer it was pressed on: another pack or account, a dismissal or an unmount ends it,
  // and a request signed or answered after that opens no checkout.
  const orderKey = activePack && wallet.account ? `${activePack.id}|${wallet.account.toLowerCase()}` : null;
  const [orderedFor, setOrderedFor] = useState<string | null>(null);
  const packAttempts = useReviewAttempts(orderedFor !== null && orderedFor !== orderKey);
  const [orderError, setOrderError] = useState<string | null>(null);
  // Back from the checkout through the browser's page cache, the page comes back as it was left: Completing (Credits).
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      // The order it was left on is over: the next BUY CREDITS, for any pack, starts a new one.
      if (e.persisted) {
        setOrderedFor(null);
        setPhase((p) => (p === "ordering" ? "packs" : p));
      }
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  // Focus on every step change (each one unmounts the control that had it): the title is a reading position, not a
  // control. A coarse pointer starts on the title, so the phone's keyboard doesn't cover the rows and BUY.
  const titleRef = useRef<HTMLSpanElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const buyCreditsRef = useRef<HTMLButtonElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const stepsRef = useRef<HTMLDivElement>(null);
  const [coarse] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches);
  const confirmFocus = coarse ? titleRef : fieldRef;
  // A row the buyer is on can stop being one: it turns disabled when its balance answers short (the browser then drops
  // focus to the page at its next rendering update; right after the commit the input still has it), or the rows go
  // away (Not enough funds) and take the focus with them. Focus goes to the row now checked, so the buyer hears the
  // method and balance that will pay; with none left, to BUY CREDITS, or to the title. By design, focus on the page body,
  // however it got there (a tap on blank space included), comes back into the dialog the same way when a balance
  // changes; focus on the NAME field or a button stays where it is.
  useLayoutEffect(() => {
    const rows = rowsRef.current;
    const focused = document.activeElement;
    const dropped = focused === null || focused === document.body;
    const disabled = focused instanceof HTMLInputElement && focused.disabled && !!rows?.contains(focused);
    if (!dropped && !disabled) return;
    (rows?.querySelector<HTMLInputElement>("input:checked:enabled") ?? buyCreditsRef.current ?? titleRef.current)?.focus();
  }, [creditsBlocked, manaBlocked, rail]);
  const lastPhase = useRef<Phase>(phase);
  // How Buy Credits was reached: from Confirm the selected pack takes the focus once the packs show; back from an order
  // that failed, the title keeps it, over the error.
  const packsFrom = useRef<Phase | null>(null);
  useLayoutEffect(() => {
    const from = lastPhase.current;
    lastPhase.current = phase;
    if (from === phase) return;
    if (phase === "packs") packsFrom.current = from;
    const focused = document.activeElement;
    if (focused && stepsRef.current?.contains(focused)) return;
    const target =
      phase === "confirm"
        ? from === "packs"
          ? buyCreditsRef
          : confirmFocus
        : phase === "packs"
          ? { current: from === "ordering" ? titleRef.current : (stepsRef.current?.querySelector<HTMLElement>('input[name="shop-namebuy-pack"]:checked') ?? titleRef.current) }
          : phase === "completing" || phase === "ordering"
            ? statusRef
            : phase === "added"
              ? doneRef
              : titleRef;
    (target.current ?? titleRef.current)?.focus();
  }, [phase, confirmFocus]);
  // The packs show after their step does: while its title holds the focus (or nothing does), the selected pack takes it.
  useEffect(() => {
    if (phase !== "packs" || packs.status !== "ready" || packsFrom.current === "ordering") return;
    const focused = document.activeElement;
    if (focused === null || focused === document.body || focused === titleRef.current) {
      stepsRef.current?.querySelector<HTMLElement>('input[name="shop-namebuy-pack"]:checked')?.focus();
    }
  }, [phase, packs.status]);

  async function buyCredits() {
    // The button's `disabled` is what stops a press; this only guards a call from anywhere else.
    const pack = activePack;
    if (phase !== "packs" || !pack || !wallet.account || !orderKey || cardPending || cardClosed) return;
    const review = packAttempts.begin();
    setOrderedFor(orderKey);
    setOrderError(null);
    setPhase("ordering");
    try {
      // The Shop client reads the review before the order is signed and right before it is sent.
      const order = await client.packs.order({ packId: pack.id, source: "website" }, { review });
      // A late answer for an order the buyer left opens nothing and writes nothing: the hand-offs may be a newer
      // dialog's. They are written only for the checkout this answer opens.
      assertReviewLive(review);
      const { url, orderId } = order;
      const open = url ? () => window.location.assign(url) : orderId ? () => navigate(`/shop/credits?order=${encodeURIComponent(orderId)}`) : null;
      if (!open) throw new Error("The checkout returned neither a redirect nor an order.");
      // The NAME first (saving it drops any other top-up's hand-offs), then the way back here, bound to this order: the
      // credits page comes back only for the order it credited, so another pack bought later never reopens this NAME.
      // With no NAME saved, or no order to bind it to, no way back is left, and the credits page shows its own success.
      const saved = stashNameResume(name);
      const back = saved && !!orderId;
      if (back) {
        stashTopUpReturn(NAMES_PATH);
        bindTopUpReturn(orderId);
      }
      try {
        open();
      } catch (e) {
        // A navigation that throws opens no checkout: what this attempt wrote would reopen the NAME on a later visit.
        // A write that failed saved nothing, and a NAME still there is another checkout's.
        if (saved) clearNameResume();
        if (back) clearTopUpHandoffs();
        throw e;
      }
    } catch (e) {
      setOrderedFor(null);
      // The node refused the order by its card switch (closed since the dialog read it): the note names the switch, as
      // the credits page and the cart do, not a failure.
      const refused = cardRefusal(e);
      if (refused) setOrderError(CARD_CLOSED[refused]);
      else if (!(e instanceof ReviewEndedError)) setOrderError("We couldn't start the Credits checkout. Nothing was charged; please try again.");
      setPhase((p) => (p === "ordering" ? "packs" : p));
    }
  }

  /** The credit of a purchase sent and not known to be done: once it is, it no longer shows as on hold. */
  const creditSent = useRef<string | null>(null);
  // Names this press of the buy button on its purchase event.
  const checkoutId = useRef<string | null>(null);
  async function buy() {
    if (started.current || !matches || !chosenReady || !wallet.account) return;
    started.current = true;
    checkoutId.current = newCheckoutId();
    void reportNameCheckoutClicked(name, rail !== "mana");
    paid.current = rail === "mixed" ? mixed : null;
    setPaidWith(rail);
    setBuyer(rail === "mana" ? wallet.signer : wallet.account);
    setStepDone(false);
    const review = attempts.begin();
    setPhase("completing");
    setError(null);
    setStage("preparing");
    try {
      if (signsInAgain) throw new NoSignerError("signIn", "Sign in again to continue.");
      if (rail === "mana") {
        if (!wallet.provider) throw noSigner("Connect your wallet to register with MANA.");
        // It is here, on another account: moving it back is what it takes, and then another try.
        if (!wallet.signer) throw new Error(ERROR_COPY.otherAccount);
        const out = await registerNameWithEthereumMana({
          name,
          review,
          buyer: wallet.signer,
          provider: wallet.provider,
          sessionKind: wallet.session.kind,
          chainId: ethChain,
          wait: timing?.wait,
          onProgress: setStage,
        });
        setTxHash(out.originTxHash);
        setPhase(out.status === "registered" ? "success" : out.status);
      } else {
        const managed = wallet.session.kind !== "web3";
        const creditsChain = creditsChainFor(landChainId());
        const manager = chainContracts(creditsChain)?.creditsManager?.address ?? null;
        // The NAME's useCredits is signed only as confirmed here: its price credited, no more MANA than this rail shows, and
        // a route for this NAME and this account.
        const confirmed =
          manager &&
          confirmIntent({
            kind: "name",
            account: wallet.account,
            chainId: creditsChain,
            manager,
            priceWei: NAME_PRICE_WEI,
            manaWei: rail === "mixed" && mixed ? mixed.manaWei : 0n,
            name,
          });
        const unbound = wallet.provider ?? wallet.host?.provider?.() ?? null;
        const signerProvider = unbound && confirmed ? intentProvider(unbound, confirmed, () => review.live()) : unbound;
        const provider = signerProvider && managed ? metaTxProviderShim(signerProvider, creditsChain) : signerProvider;
        const submit =
          submitUseCredits ?? (signerProvider ? (managed ? relayedUseCreditsSubmitter(signerProvider) : walletUseCreditsSubmitter(signerProvider)) : null);
        if (!provider || !submit) {
          throw managed
            ? new NoSignerError("signIn", "Your sign-in can't confirm purchases right now. Sign in again to continue.")
            : noSigner("This purchase needs a wallet to confirm it. Connect your wallet and try again.");
        }
        const quoted = creditsQuote?.method === "credits" ? creditsQuote.quoted : null;
        if (quoted === null) throw new Error("The Credits price is unavailable right now.");
        const out = await registerNameWithUsdCredits({
          name,
          review,
          buyer: wallet.account,
          creditsCents: rail === "mixed" && mixed ? mixed.creditsCents : quoted,
          quotedCents: quoted,
          maxManaWei: rail === "mixed" && mixed ? mixed.manaWei : undefined,
          provider,
          client,
          submit,
          wait: timing?.wait,
          acrossPoll: timing?.acrossPoll,
          onProgress: setStage,
        });
        creditSent.current = out.status === "registered" ? null : out.creditId;
        setTxHash(out.originTxHash);
        setPhase(out.status === "registered" ? "success" : out.status);
        readBalanceAgain();
      }
    } catch (e) {
      // The node may hold its Credits a while. Nothing waits for this read: a try before it answers is the node's to judge.
      if (rail !== "mana") {
        credits.reload();
        readCreditsAgain(queries);
      }
      // A purchase that was sent is answered as `unconfirmed`: what is thrown as still confirming is the MANA approval.
      if (e instanceof TxPendingError) {
        setTxHash(e.txHash);
        setFirstStep(e instanceof NameApprovalPendingError ? e.step : "approve");
        setPhase("approval-pending");
      } else failed(e);
    } finally {
      started.current = false;
    }
  }

  /** `sent`: it was sent, and found out later. */
  function failed(e: unknown, sent = false) {
    const closed = e instanceof NameCreditsClosedError;
    if (closed) setClosedCredits(true);
    // The server found the Credits short: the balance shown was stale. It is read again, and TRY AGAIN waits for it,
    // so it offers what can pay (the other row, or Not enough funds and its BUY CREDITS) instead of the same BUY.
    const creditsShort = isShopApiError(e) && e.status === 402;
    if (creditsShort) {
      readBalanceAgain();
    }
    const text =
      e instanceof NameRouteCostTooHighError
        ? "Registering a NAME with Credits is temporarily unavailable due to high network costs. Please try again later."
        : closed
          ? "Registering a NAME with Credits is not available right now. Nothing was charged."
          : e instanceof NameNotRegisteredError
            ? "The NAME could not be registered on Ethereum. The payment was recovered by Decentraland; contact support if it does not show in your history."
            : e instanceof NameSettlementUnknownError
              ? ["We couldn't confirm whether the purchase went through. Check your purchase history before trying again.", relayWaitText(e.cause)].filter(Boolean).join(" ")
              : e instanceof NameTakenError
                ? "This NAME has just been registered by someone else. Nothing was charged."
                : e instanceof InsufficientManaError
                  ? `Your wallet does not hold enough MANA on ${chainLabel(ethChain)} to register this NAME.`
                  : (e as { code?: number } | null)?.code === 4001
                    ? "The request was declined. Nothing was charged."
                    : creditsShort
                      ? "Your Credits balance does not cover this NAME. Top up to continue."
                      : relayLimitText(e) || (e as { message?: string } | null)?.message || "Couldn't register the name. Please try again.";
    setError({ text, retryUnsafe: e instanceof NameNotRegisteredError || e instanceof NameSettlementUnknownError, undecided: sent || creditsUndecided(e), creditsClosed: closed, first: e instanceof NoSignerError ? e.first : undefined });
    setPhase("error");
  }

  const withMana = paidWith === "mana";
  const waits: NameWait | null =
    phase === "approval-pending"
      ? withMana
        ? firstStep === "clear"
          ? "clearing"
          : "approval"
        : "payment-approval"
      : phase === "unconfirmed"
        ? withMana
          ? "registration"
          : "payment"
        : phase === "pending"
          ? "crossing"
          : null;
  useTxWatch(
    waits && txHash && buyer ? `${waits}:${txHash}:${buyer}:${wallet.account}` : null,
    () =>
      lookAtName({
        waits: waits!,
        hash: txHash!,
        name,
        buyer: buyer!,
        ethChain,
        creditsChain: polygonChain,
        across: () => pollAcrossNameStatus(txHash!, { ...timing?.acrossPoll, maxAttempts: 1, originChainId: polygonChain }),
      }),
    (end) => {
      if (phase === "approval-pending") {
        if (end !== "confirmed") return failed(new Error(end === "reverted" ? APPROVAL_REVERTED : APPROVAL_DROPPED));
        // The purchase itself is the buyer's to confirm again, with what pays it and its price in front of them.
        setStepDone(true);
        return setPhase("confirm");
      }
      if (withMana) settlePendingRegistration(buyer!, name);
      else {
        if (end === "confirmed" && creditSent.current) noteSpentCredits(pageLocalStorage(), buyer!, [creditSent.current]);
        readBalanceAgain();
      }
      if (end === "confirmed") return setPhase(waits === "payment" ? "pending" : "success");
      if (waits === "crossing") return failed(new NameNotRegisteredError(), true);
      if (end === "reverted") return failed(new TxRevertedError(txHash!), true);
      // Another transaction took the place of a Credits payment: it may be the same payment, sent again, and its NAME is
      // minutes away. Nothing read here tells that from a cancelled one.
      failed(withMana ? new Error(SALE_DROPPED) : new NameSettlementUnknownError(), true);
    },
    timing?.watchMs ?? (waits === "crossing" ? CROSSING_POLL_MS : undefined),
  );

  // With no nonce to go by, one cancelled in the wallet looks as if it were still confirming. What holds the next try back
  // is this page's memory for an approval, and this tab's storage for a registration.
  const cancelHint = !!txHash && !nonceKnown(txHash);

  const titleText =
    phase === "packs" || phase === "ordering"
      ? "Buy Credits"
      : phase === "success" || phase === "added"
        ? "Purchase complete!"
        : phase === "pending"
          ? "Your NAME is being registered"
          : phase === "unconfirmed"
            ? "Waiting for confirmation"
            : phase === "error"
              ? "Something went wrong"
              : "Buy NAME";

  // The header's balance line, read from the balance and hidden while it loads (a reload after a purchase or a 402
  // included), so the dialog never shows a stale one.
  const balance =
    wallet.account && balanceRead === "fresh" && credits.status === "ready" && credits.data != null ? (
      <span className={styles.balance}>
        My Credits Balance: <CreditsAmount credits={creditsFloor(credits.data)} size="sm" colour full />
      </span>
    ) : undefined;

  // Confirm prices the rail picked now; the steps after it, the rail the purchase used.
  const priceRail: Rail = phase === "confirm" || paidWith === null ? rail : paidWith;
  const priceAmount =
    priceRail === "mana" && manaQuote !== null ? (
      <ManaAmount wei={manaQuote as ManaWei} network="ethereum" size="lg" />
    ) : priceCredits !== null ? (
      <CreditsAmount credits={priceCredits} size="lg" colour full />
    ) : (
      <span className={styles.noPrice}>—</span>
    );

  const cartItem = (
    <CartItem
      art={<ShopNameCardArt name={name} size="regular" />}
      title={`${name}.dcl.eth`}
      creator={{ name: "Decentraland NAMEs", avatar: <DclLogo size={20} /> }}
      price={priceAmount}
    />
  );

  const creditsRowNote =
    creditsState?.kind === "topUpRequired"
      ? "Not enough Credits"
      : closedCredits
        ? "Not available right now"
        : unchecked
          ? "Balance couldn't be checked"
          : creditsState && creditsState.kind !== "ready"
            ? optionStateText("credits", creditsState)
            : null;
  const manaRowNote = manaOpt?.state.kind === "insufficientMana" ? "Not enough MANA" : manaOpt ? optionStateText("mana", manaOpt.state) : null;

  // Why the chosen rail can't pay yet, or what changed, when its row doesn't say it all (one rail, or a step to take).
  const notes = [
    rail === "mana" && wrongNetwork ? (
      <Alert
        key="network"
        tone="warning"
        action={
          <Button size="sm" variant="secondary" disabled={wallet.pendingChainId !== null} onClick={() => void wallet.switchTo(ethChain)}>
            {wallet.pendingChainId !== null ? "Confirm in your wallet…" : `Switch to ${chainLabel(ethChain)}`}
          </Button>
        }
      >
        Your wallet is on {wallet.chainId ? chainLabel(wallet.chainId) : "another network"}. Registering with MANA runs on {chainLabel(ethChain)}.
      </Alert>
    ) : null,
    closedCredits ? (
      <Alert key="closed" tone="warning">
        Registering a NAME with Credits is not available right now.{wallet.session.kind === "web3" ? " You can still register it with MANA from your wallet." : ""}
      </Alert>
    ) : unchecked ? (
      <Alert key="unchecked" tone="warning">
        Your Credits balance couldn't be checked. Close this window and open it again to retry.
        {wallet.session.kind === "web3" ? " You can still register it with MANA from your wallet." : ""}
      </Alert>
    ) : creditsState?.kind === "signInRequired" ? (
      <Alert
        key="signIn"
        tone="info"
        action={
          wallet.host?.onSignIn ? (
            <Button size="sm" onClick={() => wallet.host?.onSignIn?.()}>
              Sign in
            </Button>
          ) : undefined
        }
      >
        Sign in to pay with Credits.
      </Alert>
    ) : !showRows && !noFunds && creditsState?.kind === "unavailable" ? (
      <Alert key="outage" tone="warning">
        {outageText("credits", creditsState.missing)}
      </Alert>
    ) : null,
    noFunds && cardClosed && !iapMode ? (
      <Alert key="card" tone="info" data-testid="namebuy-card-closed">
        {CARD_CLOSED[cardClosed]}
      </Alert>
    ) : null,
  ].filter((note) => note !== null);

  const steps = (
    <div ref={stepsRef} className={styles.steps} data-step={phase}>
      {phase === "confirm" ? (
        <form
          id={formId}
          className={styles.confirm}
          onSubmit={(e) => {
            e.preventDefault();
            if (!noFunds) void buy();
          }}
        >
          {stepDone ? <Alert tone="info">{STEP_CONFIRMED[firstStep]}</Alert> : null}
          {noFunds ? (
            waitCovers ? (
              <CreditsOnHoldNotice />
            ) : (
              <Alert tone="warning">
                Insufficient Funds. You will need to buy {shortBy.toLocaleString("en-US")} Credits to purchase this NAME.
                {returning ? <> <CreditsOnHoldText {...returning} /></> : null}
              </Alert>
            )
          ) : null}
          {cartItem}
          <div className={styles.confirmBox}>
            <p className={styles.confirmTitle}>Please confirm your NAME</p>
            <p className={styles.confirmText}>You&apos;ve selected @{escapeName(name)}. Re-enter the NAME to confirm your selection.</p>
            <InputWebCreatorTools
              ref={fieldRef}
              label="Re-enter the NAME"
              labelHidden
              value={reentry}
              onChange={(e) => setReentry(e.target.value.replace(/[^a-zA-Z0-9]/g, ""))}
              placeholder={name}
              autoComplete="off"
              spellCheck={false}
              error={reentry && !matches ? "Names do not match" : undefined}
            />
          </div>
          {showRows ? (
            <fieldset ref={rowsRef} className={styles.rows}>
              <legend className={styles.legend}>Payment method</legend>
              {creditsOpt ? (
                <PaymentOption
                  name="shop-namebuy-rail"
                  value="credits"
                  checked={rail === "credits"}
                  onSelect={() => setChosen("credits")}
                  disabled={!canPay("credits")}
                  unavailableText={creditsRowNote ?? undefined}
                  currency="credits"
                  label="Credits"
                  balanceLabel="Credits Balance:"
                  balance={credits.status === "ready" && credits.data != null ? creditsFloor(credits.data).toLocaleString("en-US") : "—"}
                  price={priceCredits !== null ? priceCredits.toLocaleString("en-US") : "—"}
                />
              ) : null}
              {manaOpt ? (
                <PaymentOption
                  name="shop-namebuy-rail"
                  value="mana"
                  checked={rail === "mana"}
                  onSelect={() => setChosen("mana")}
                  disabled={!canPay("mana")}
                  unavailableText={manaRowNote ?? undefined}
                  currency="mana"
                  label={`${chainLabel(ethChain)} MANA`}
                  balanceLabel="MANA Balance:"
                  balance={ethMana.status === "ready" && ethMana.data != null ? formatMana(ethMana.data as ManaWei, { group: true, decimals: 2 }) : "—"}
                  price={manaQuote !== null ? formatMana(manaQuote, { group: true }) : "—"}
                />
              ) : null}
            </fieldset>
          ) : null}
          {notes.length ? <div className={styles.notes}>{notes}</div> : null}
        </form>
      ) : null}

      {phase === "packs" ? (
        <div className={styles.packsStep}>
          {waitCovers ? <CreditsOnHoldNotice /> : <Alert tone="warning">
            Insufficient Funds. You will need to buy {shortBy.toLocaleString("en-US")} Credits to purchase this NAME.{" "}
            {returning ? <><CreditsOnHoldText {...returning} />{" "}</> : null}
            {/* In a new tab: the dialog, and the NAME it holds, stay as they are. */}
            <a className={styles.learnMore} href="/shop/credits" target="_blank" rel="noopener noreferrer">
              Learn more<span className={styles.txLinkHint}> (opens in a new tab)</span>
            </a>
          </Alert>}
          {cardClosed ? (
            <Alert tone="info" data-testid="namebuy-card-closed">
              {CARD_CLOSED[cardClosed]}
            </Alert>
          ) : packs.status === "ready" && packList.length ? (
            <>
              <fieldset className={styles.packs}>
                <legend className={styles.legend}>Choose a Credits pack</legend>
                {packList.map((p) => (
                  <CreditsPack
                    key={p.id}
                    name="shop-namebuy-pack"
                    value={p.id}
                    checked={activePack?.id === p.id}
                    onSelect={setPickedPack}
                    credits={p.credits.toLocaleString("en-US")}
                    usd={usd(p.usd)}
                  />
                ))}
              </fieldset>
              {activePack ? (
                <div className={styles.total} data-testid="namebuy-total">
                  <span className={styles.totalLabel}>Total</span>
                  <span className={styles.totalAmount}>
                    <CreditsAmount credits={activePack.credits} size="md" colour full />
                    <span className={styles.totalUsd}>{usd(activePack.usd)} USD</span>
                  </span>
                </div>
              ) : null}
            </>
          ) : packs.status === "error" ? (
            <Alert
              tone="error"
              action={
                <a className={styles.learnMore} href="/shop/credits">
                  Get Credits
                </a>
              }
            >
              The Credits packs couldn&apos;t be loaded.
            </Alert>
          ) : null}
          {orderError ? <Alert tone="error">{orderError}</Alert> : null}
        </div>
      ) : null}

      {phase === "added" && creditsAdded ? (
        <div className={styles.added}>
          <div className={styles.addedArt}>
            <ShopCreditsCardArt image={grantedPackArt(creditsAdded)} />
          </div>
          <p className={styles.doneText}>Your purchase was successful! {creditsAdded.toLocaleString("en-US")} Credits added to your account.</p>
        </div>
      ) : null}

      {phase === "completing" || phase === "ordering" ? (
        <div className={styles.completing}>
          <DclLogo size={48} />
          <div className={styles.progress}>
            <p ref={statusRef} className={styles.statusLine} role="status" tabIndex={-1}>
              {phase === "ordering"
                ? "Completing transaction..."
                : stage === "clearing"
                ? CLEARING_FIRST
                : stage === "awaiting-confirmation"
                ? withMana || wallet.session.kind === "web3"
                  ? "Confirm in your wallet to continue."
                  : "Confirming your purchase…"
                : stage === "approving"
                  ? "Approving MANA…"
                  : stage === "registering"
                    ? "Registering your NAME…"
                    : "Completing transaction..."}
            </p>
            <ProgressBar className={styles.bar} aria-label="Purchase progress" value={phase === "ordering" ? ORDER_PROGRESS : STAGE_PROGRESS[stage]} max={5} />
            {phase === "completing" && stage === "registering" ? (
              <p className={styles.note}>Registering a NAME crosses to Ethereum and can take a few minutes. The NAME will appear in My items.</p>
            ) : null}
          </div>
        </div>
      ) : null}

      {phase === "success" || waits ? (
        <div className={styles.done}>
          {waits ? (
            <Spinner variant="light" size={64} label="Checking with the network" />
          ) : (
            <div className={styles.doneArt}>
              <ShopNameCardArt name={name} size="regular" />
            </div>
          )}
          {phase === "success" ? (
            // A NAME lands on Ethereum, whose index shows it in My Items only minutes later.
            <p className={styles.doneText}>Your purchase was successful! {name} shows in My Items in a few minutes.</p>
          ) : phase === "approval-pending" ? (
            <p className={styles.doneText} role="status">
              {APPROVAL_STILL_PENDING} You can also close this and buy it later.
              {cancelHint && RELOAD_IF_CANCELLED}
            </p>
          ) : phase === "unconfirmed" ? (
            <p className={styles.doneText} role="status">
              Your purchase was sent, and the network hasn&apos;t confirmed it yet. We&apos;ll keep checking here. You can also close this: if it goes through, your NAME will appear in My items, so check there before
              you buy it again.
              {cancelHint && withMana && " If you cancelled it in your wallet, close this tab and open the Shop again to try again."}
            </p>
          ) : (
            <p className={styles.doneText} role="status">
              <b>Your payment went through.</b> The NAME is still being registered on Ethereum, which can take a few minutes. We&apos;ll keep checking here. You can also close this: it will appear in My items when it
              lands.
            </p>
          )}
          {/* A wallet's own transaction, on every outcome; a web2 account, whose purchase is relayed for it, gets no link. */}
          {txHash && wallet.session.kind === "web3" ? (
            <a className={styles.txLink} href={txHref(paidWith === "mana" ? ethChain : polygonChain, txHash)} target="_blank" rel="noreferrer">
              View transaction{" "}
              <GeneralExternalLink size={14} className={styles.txLinkMark} aria-hidden="true" />
              <span className={styles.txLinkHint}>(opens in a new tab)</span>
            </a>
          ) : null}
        </div>
      ) : null}

      {phase === "error" && error ? (
        <>
          {cartItem}
          <Alert tone="error">
            {error.text}
            {returning && paidWith !== "mana" && !error.undecided ? <> <CreditsOnHoldText {...returning} /></> : null}
          </Alert>
        </>
      ) : null}
    </div>
  );

  useEffect(() => {
    if (phase === "success" && buyer) confirmBought({ kind: "name", name }, buyer, ethChain);
  }, [phase, buyer, name, ethChain]);
  const told = useRef(false);
  useEffect(() => {
    if (phase !== "success" || !paidWith || told.current) return;
    told.current = true;
    void reportNameBought({ name, rail: paidWith, txHash });
  }, [phase, paidWith, name, txHash]);
  // Paid for, registered or still being registered: the purchase event, once, with what this rail charged.
  const paidFor = useRef(false);
  useEffect(() => {
    if ((phase !== "success" && phase !== "pending") || !paidWith || paidFor.current) return;
    paidFor.current = true;
    const leg = paidWith === "mixed" ? paid.current : null;
    const credits = paidWith === "mana" ? null : leg ? leg.credits : priceCredits;
    const manaWei = paidWith === "credits" ? null : leg ? leg.manaWei : manaQuote;
    const manaUsdCents = manaOpt?.quote?.method === "mana" ? manaOpt.quote.usdCents : undefined;
    const usd = paidWith !== "mana" ? (credits === null ? null : creditsToUsd(credits)) : typeof manaUsdCents === "number" ? manaUsdCents / 100 : priceCredits === null ? null : creditsToUsd(priceCredits);
    void reportNamePurchased({ checkoutId: checkoutId.current ?? newCheckoutId(), rail: paidWith, credits, manaWei, usd, txHash, settlement: phase === "success" ? "registered" : "pending" });
  }, [phase, paidWith, txHash, priceCredits, manaQuote, manaOpt]);
  const assign = useAssignName(phase === "success" ? { name, account: buyer } : null, onClose);
  const myItems = (
    <Button size="lg" viewport="responsive" variant={phase === "success" && !assign.action ? undefined : "secondary"} onClick={() => navigate("/shop/my-items")}>
      My items
    </Button>
  );
  const actions =
    phase === "confirm" ? (
      <>
        <Button size="lg" viewport="responsive" variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        {noFunds && !iapMode && !cardClosed ? (
          <Button key="open-packs" ref={buyCreditsRef} size="lg" viewport="responsive" onClick={() => setPhase("packs")}>
            Buy Credits
          </Button>
        ) : (
          <Button size="lg" viewport="responsive" type="submit" form={formId} disabled={noFunds || !matches || !chosenReady}>
            Buy
          </Button>
        )}
      </>
    ) : phase === "packs" ? (
      <>
        <Button
          size="lg"
          viewport="responsive"
          variant="secondary"
          onClick={() => {
            setOrderError(null);
            setPhase("confirm");
          }}
        >
          Cancel
        </Button>
        {/* While the card switch is read, BUY CREDITS waits for it, up to CARD_READ_BOUND_MS. */}
        {cardClosed ? null : (
          <Button key="order" size="lg" viewport="responsive" disabled={!activePack || !wallet.account || cardPending} onClick={() => void buyCredits()}>
            Buy Credits
          </Button>
        )}
      </>
    ) : phase === "added" ? (
      <div className={styles.addedAction}>
        <Button
          ref={doneRef}
          size="lg"
          viewport="responsive"
          onClick={() => {
            onAddedSeen?.();
            setPhase("confirm");
          }}
        >
          Done
        </Button>
      </div>
    ) : phase === "success" ? (
      // Desktop: MY ITEMS then ASSIGN, the main action last. A phone stacks them with ASSIGN on top, as drawn. Without a
      // profile to put the NAME on, MY ITEMS alone.
      <div className={styles.doneActions}>
        {myItems}
        {assign.action ? (
          <Button size="lg" viewport="responsive" loading={assign.action.loading} onClick={assign.action.onClick}>
            {assign.action.label}
          </Button>
        ) : null}
      </div>
    ) : phase === "pending" || phase === "unconfirmed" ? (
      myItems
    ) : phase === "approval-pending" ? (
      // No Try again: the dialog goes back to Confirm by itself once the approval confirms.
      <Button size="lg" viewport="responsive" onClick={onClose}>
        Close
      </Button>
    ) : phase === "error" && error ? (
      error.retryUnsafe ? (
        <Button size="lg" viewport="responsive" onClick={onClose}>
          Close
        </Button>
      ) : error.first === "signIn" && wallet.host?.onSignIn ? (
        <Button size="lg" viewport="responsive" onClick={() => wallet.host?.onSignIn?.()}>
          Sign in
        </Button>
      ) : error.first === "connect" && wallet.host?.onConnectWallet ? (
        <Button size="lg" viewport="responsive" onClick={() => wallet.host?.onConnectWallet?.()}>
          Connect a wallet
        </Button>
      ) : (
        // After a 402 it waits (busy) for the balance read again. It can't be left waiting without an account: the page
        // checks the NAME again when the session changes, which closes this dialog.
        <Button size="lg" viewport="responsive" loading={balanceRead === "stale"} onClick={() => setPhase("confirm")}>
          Try again
        </Button>
      )
    ) : undefined;

  if (assign.dialog) return assign.dialog;
  return (
    <Modal
      layout="purchase"
      title={
        <span ref={titleRef} className={styles.titleFocus} tabIndex={-1}>
          {titleText}
        </span>
      }
      titleIcon={phase === "success" ? <GeneralVerified size={32} /> : undefined}
      subtitle={balance}
      actions={actions}
      initialFocusRef={phase === "added" ? doneRef : confirmFocus}
      dismissible={!busy}
      closeButton={!busy}
      onClose={onClose}
    >
      {steps}
    </Modal>
  );
}
