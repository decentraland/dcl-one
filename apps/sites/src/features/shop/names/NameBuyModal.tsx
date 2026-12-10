// from: shop@2d3bf62:app/src/components/NameBuyModal/NameBuyModal.tsx, marketplace@f3956826:
// webapp/src/components/Modals/ClaimNameFatFingerModal/ClaimNameFatFingerModal.tsx (the re-entry gate),
// catalyrst-v2 ui3/src/marketplace/workflows/MkClaimNameWizardView.tsx and pages/MkClaimNamePage.tsx (superseded)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace sources). Licensed under the Apache License, Version 2.0.
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { assertReviewLive, ReviewEndedError } from "@shop/model/review";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from "react";
import { useNavigate } from "react-router";

import { Alert, Button, CartItem, DclLogo, GeneralExternalLink, GeneralVerified, InputWebCreatorTools, JumpInCTA, Modal, PaymentOption, ProgressBar, ShopNameCardArt } from "@dcl/one-ui";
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
import { erc20Abi, readContract, rpcReader, txHref, TxPendingError, type ChainReader } from "@dcl/one-ui/apps/shop/land/evm";
import { useLandWallet } from "../land/useLandWallet";
import { useResource } from "../land/useResource";
import { metaTxProviderShim } from "@dcl/one-ui/apps/shop/checkout/lib/authorizations";
import {
  relayedUseCreditsSubmitter,
  walletUseCreditsSubmitter,
  creditsChainFor,
  InsufficientManaError,
  NameCreditsClosedError,
  NameNotRegisteredError,
  NameRouteCostTooHighError,
  NameSettlementUnknownError,
  NameTakenError,
  registerNameWithEthereumMana,
  registerNameWithUsdCredits,
  type NameRegistrationStage,
  type UseCreditsSubmitter,
} from "./names";
import { clearNameResume, stashNameResume } from "./resume";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { CreditsAmount, ManaAmount } from "../discovery/components/PriceTag";
import styles from "@dcl/one-ui/apps/shop/ShopNameBuyModal.module.css";
import "./names.css";

type Rail = "credits" | "mana" | "mixed";
type Phase = "confirm" | "topUp" | "completing" | "success" | "pending" | "error";

const POLYGON_MANA: Record<number, string> = { 137: "0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4", 80002: "0x7ad72b9f944ea9793cf4055d88f81138cc2c63a0" };

/** The account's NAMEs, where a NAME is set as the avatar's name: the dialog signs no profile update itself. */
const MY_NAMES = "/shop/my-items?section=names";

/** How far the registration has got, on the Completing step's bar. The bar never fills before the step ends. */
const STAGE_PROGRESS: Record<NameRegistrationStage | "approving", number> = {
  preparing: 1,
  "awaiting-confirmation": 2,
  approving: 2,
  confirming: 3,
  registering: 4,
};

export type NameBuyModalProps = {
  name: string;
  offer: PurchaseOffer;
  onClose(): void;
  client?: ShopClient;
  readerFor?: (chainId: number) => ChainReader;
  submitUseCredits?: UseCreditsSubmitter;
  iapMode?: boolean;
  timing?: { wait?: { pollMs?: number; timeoutMs?: number }; acrossPoll?: { intervalMs?: number; maxAttempts?: number; fetchImpl?: typeof fetch } };
};

function escapeName(name: string): string {
  return name.replace(/[^A-Za-z0-9]/g, "");
}

/** A plain left click, which the dialog routes in the page; a modified one opens the link as the browser does. */
function plainClick(event: MouseEvent<HTMLElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export default function NameBuyModal({ name, offer, onClose, client: givenClient, readerFor, submitUseCredits, iapMode = false, timing }: NameBuyModalProps) {
  const client = givenClient ?? shopClient();
  const wallet = useLandWallet();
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
  const cardClosed = card === "paused" ? card : null;
  const readBalanceAgain = () => {
    balanceReads.current += 1;
    setBalanceRead("stale");
    credits.reload();
  };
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
  const [phase, setPhase] = useState<Phase>("confirm");
  const [reentry, setReentry] = useState("");
  const [stage, setStage] = useState<NameRegistrationStage | "approving">("preparing");
  const [error, setError] = useState<{ text: string; retryUnsafe: boolean; creditsClosed?: boolean } | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [closedCredits, setClosedCredits] = useState(false);
  // The rail the purchase used, kept from BUY on: the balances reload after it, which can change `rail`, and every
  // step after Confirm (the price on the error step, the transaction link) is about the purchase that ran.
  const [paidWith, setPaidWith] = useState<Rail | null>(null);
  const started = useRef(false);
  // The buyer's confirmation (`@shop/model/review`), begun on Buy and ended when the dialog goes.
  const attempts = useReviewAttempts();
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

  // The payment rows (`payment-option`): an offered rail that can't pay is a disabled row, and the dialog picks the
  // buyer's rail, else the primary one, else the first that can pay.
  const offered: Rail[] = [...(creditsOpt ? (["credits"] as const) : []), ...(manaOpt ? (["mana"] as const) : [])];
  const canPay = (r: Rail) => (r === "credits" ? creditsState?.kind === "ready" : r === "mana" ? manaOpt?.state.kind === "ready" : false);
  const fallback: Rail = canPay(view.primary) ? view.primary : (offered.find(canPay) ?? view.primary);
  const rail: Rail = chosen !== null && offered.includes(chosen) && canPay(chosen) ? chosen : fallback;
  // Nothing can pay and the Credits are short: the step is Not enough funds, whose action buys Credits.
  const noFunds = creditsState?.kind === "topUpRequired" && !offered.some(canPay);
  const showRows = offered.length > 1 && !noFunds;
  const rowsRef = useRef<HTMLFieldSetElement>(null);
  const creditsBlocked = !canPay("credits");
  const manaBlocked = !canPay("mana");
  const wrongNetwork = rail === "mana" && !!wallet.provider && !wallet.onChain(ethChain);

  const chosenReady =
    rail === "credits"
      ? creditsState?.kind === "ready"
      : rail === "mana"
        ? manaOpt?.state.kind === "ready" && !wrongNetwork
        : !!mixed && !!wallet.provider && !!wallet.signer;

  // Focus on every step change (each one unmounts the control that had it): the title is a reading position, not a
  // control. A coarse pointer starts on the title, so the phone's keyboard doesn't cover the rows and BUY.
  const titleRef = useRef<HTMLSpanElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const buyCreditsRef = useRef<HTMLButtonElement>(null);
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
  useLayoutEffect(() => {
    const from = lastPhase.current;
    lastPhase.current = phase;
    if (from === phase) return;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused !== document.body && stepsRef.current?.contains(focused)) return;
    const target =
      phase === "confirm"
        ? from === "topUp"
          ? buyCreditsRef
          : confirmFocus
        : phase === "topUp"
          ? { current: stepsRef.current?.querySelector<HTMLElement>('input[name="shop-namebuy-pack"]:checked') ?? titleRef.current }
          : phase === "completing"
            ? statusRef
            : titleRef;
    (target.current ?? titleRef.current)?.focus();
  }, [phase, confirmFocus]);

  async function buy() {
    if (started.current || !matches || !chosenReady || !wallet.account) return;
    started.current = true;
    setPaidWith(rail);
    const review = attempts.begin();
    setPhase("completing");
    setError(null);
    setStage("preparing");
    try {
      if (rail === "mana") {
        if (!wallet.provider || !wallet.signer) throw new Error("Connect your wallet to register with MANA.");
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
        setPhase("success");
      } else {
        const managed = wallet.session.kind !== "web3";
        const signerProvider = wallet.provider ?? wallet.host?.provider?.() ?? null;
        const provider = signerProvider && managed ? metaTxProviderShim(signerProvider, creditsChainFor(landChainId())) : signerProvider;
        const submit =
          submitUseCredits ?? (signerProvider ? (managed ? relayedUseCreditsSubmitter(signerProvider) : walletUseCreditsSubmitter(signerProvider)) : null);
        if (!provider || !submit) {
          throw new Error(managed ? "Your sign-in can't confirm purchases right now. Sign in again to continue." : "This purchase needs a wallet to confirm it. Connect your wallet and try again.");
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
        setTxHash(out.originTxHash);
        setPhase(out.status === "registered" ? "success" : "pending");
        readBalanceAgain();
      }
    } catch (e) {
      if (e instanceof TxPendingError) {
        setTxHash(e.txHash);
        setPhase("pending");
      } else {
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
                  ? "We couldn't confirm whether the purchase went through. Check your purchase history before trying again."
                  : e instanceof NameTakenError
                    ? "This NAME has just been registered by someone else. Nothing was charged."
                    : e instanceof InsufficientManaError
                      ? `Your wallet does not hold enough MANA on ${chainLabel(ethChain)} to register this NAME.`
                      : (e as { code?: number } | null)?.code === 4001
                        ? "You declined the request in your wallet. Nothing was charged."
                        : creditsShort
                          ? "Your Credits balance does not cover this NAME. Top up to continue."
                          : (e as { message?: string } | null)?.message || "Couldn't register the name. Please try again.";
        setError({ text, retryUnsafe: e instanceof NameNotRegisteredError || e instanceof NameSettlementUnknownError, creditsClosed: closed });
        setPhase("error");
      }
    } finally {
      started.current = false;
    }
  }

  const titleText =
    phase === "topUp"
      ? "Buy Credits"
      : phase === "success"
        ? "Purchase complete!"
        : phase === "pending"
          ? "Your NAME is being registered"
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
  const rate = manaQuote !== null && priceCredits ? formatMana((manaQuote / BigInt(priceCredits)) as ManaWei, { group: true, decimals: 2 }) : null;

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
          {noFunds ? (
            <Alert tone="warning">
              Insufficient Funds. You will need to buy {shortBy.toLocaleString("en-US")} Credits to purchase this NAME.
            </Alert>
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
                  rate={rate !== null ? `1 Credit = ${rate} MANA` : undefined}
                />
              ) : null}
            </fieldset>
          ) : null}
          {notes.length ? <div className={styles.notes}>{notes}</div> : null}
        </form>
      ) : null}

      {phase === "topUp" ? (
        <TopUp shortBy={shortBy} iapMode={iapMode} name={name} client={client} navigate={navigate} account={wallet.account} focusFrom={titleRef} />
      ) : null}

      {phase === "completing" ? (
        <div className={styles.completing}>
          <DclLogo size={48} />
          <div className={styles.progress}>
            <p ref={statusRef} className={styles.statusLine} role="status" tabIndex={-1}>
              {stage === "awaiting-confirmation"
                ? "Confirm in your wallet to continue."
                : stage === "approving"
                  ? "Approving MANA…"
                  : stage === "registering"
                    ? "Registering your NAME…"
                    : "Completing transaction..."}
            </p>
            <ProgressBar className={styles.bar} aria-label="Purchase progress" value={STAGE_PROGRESS[stage]} max={5} />
            {stage === "registering" ? (
              <p className={styles.note}>Registering a NAME crosses to Ethereum and can take a few minutes. The NAME will appear in My items.</p>
            ) : null}
          </div>
        </div>
      ) : null}

      {phase === "success" || phase === "pending" ? (
        <div className={styles.done}>
          <div className={styles.doneArt}>
            <ShopNameCardArt name={name} size="regular" />
          </div>
          {phase === "success" ? (
            <p className={styles.doneText}>Your purchase was successful! You can find your NAME in the My Items tab.</p>
          ) : (
            <p className={styles.doneText} role="status">
              <b>Your payment went through.</b> The NAME is still being registered on Ethereum and will appear in My items when it lands.
            </p>
          )}
          {/* A wallet's own transaction, on both outcomes; a web2 account, whose purchase is relayed for it, gets no link. */}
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
          <Alert tone="error">{error.text}</Alert>
        </>
      ) : null}
    </div>
  );

  const myItems = (
    <Button size="lg" viewport="responsive" variant="secondary" onClick={() => navigate("/shop/my-items")}>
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
          <Button ref={buyCreditsRef} size="lg" viewport="responsive" onClick={() => setPhase("topUp")}>
            Buy Credits
          </Button>
        ) : (
          <Button size="lg" viewport="responsive" type="submit" form={formId} disabled={noFunds || !matches || !chosenReady}>
            Buy
          </Button>
        )}
      </>
    ) : phase === "topUp" ? (
      <Button size="lg" viewport="responsive" variant="secondary" onClick={() => setPhase("confirm")}>
        Cancel
      </Button>
    ) : phase === "success" ? (
      // Desktop: MY ITEMS then ASSIGN, the main action last. A phone stacks them with ASSIGN on top, as drawn.
      <div className={styles.doneActions}>
        {myItems}
        <JumpInCTA
          size="lg"
          viewport="responsive"
          href={MY_NAMES}
          label="Assign to avatar"
          onClick={(event) => {
            if (!plainClick(event)) return;
            event.preventDefault();
            navigate(MY_NAMES);
          }}
        />
      </div>
    ) : phase === "pending" ? (
      myItems
    ) : phase === "error" && error ? (
      error.retryUnsafe ? (
        <Button size="lg" viewport="responsive" onClick={onClose}>
          Close
        </Button>
      ) : (
        // After a 402 it waits (busy) for the balance read again. It can't be left waiting without an account: the page
        // checks the NAME again when the session changes, which closes this dialog.
        <Button size="lg" viewport="responsive" loading={balanceRead === "stale"} onClick={() => setPhase("confirm")}>
          Try again
        </Button>
      )
    ) : undefined;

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
      initialFocusRef={confirmFocus}
      dismissible={!busy}
      closeButton={!busy}
      onClose={onClose}
    >
      {steps}
    </Modal>
  );
}

function TopUp({
  shortBy,
  iapMode,
  name,
  client,
  navigate,
  account,
  focusFrom,
}: {
  shortBy: number;
  iapMode: boolean;
  name: string;
  client: ShopClient;
  navigate: ReturnType<typeof useNavigate>;
  account: string | null;
  /** The step's title: while it holds the focus, the packs take it once they show, on the selected one. */
  focusFrom?: RefObject<HTMLElement | null>;
}) {
  const packs = useResource<UnityCreditPack[]>(iapMode ? null : (signal) => client.packs.list({ signal }).then((r) => [...(r.packs ?? [])].sort((a, b) => a.order - b.order)), [iapMode, client]);
  const closing = (packs.data ?? []).filter((p) => p.credits >= shortBy);
  const recommended = closing[0] ?? null;
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = (packs.data ?? []).find((p) => p.id === picked) ?? recommended;
  const activeRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (packs.status !== "ready" || !focusFrom) return;
    const focused = document.activeElement;
    if (focused === focusFrom.current || focused === document.body) activeRef.current?.focus();
  }, [packs.status, focusFrom]);
  // The order is for the pack and buyer it was pressed on: another pack or account, a dismissal or an unmount ends it,
  // and a request signed or answered after that opens no checkout.
  const orderKey = active && account ? `${active.id}|${account.toLowerCase()}` : null;
  const [orderedFor, setOrderedFor] = useState<string | null>(null);
  const attempts = useReviewAttempts(orderedFor !== null && orderedFor !== orderKey);
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => e.persisted && setBusy(false);
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  const buyCredits = async () => {
    if (!active || busy || !account || !orderKey) return;
    const review = attempts.begin();
    setOrderedFor(orderKey);
    setBusy(true);
    setError(null);
    try {
      // The Shop client reads the review before the order is signed and right before it is sent.
      const order = await client.packs.order({ packId: active.id, source: "website" }, { review });
      // A late answer for an order the buyer left opens nothing, and leaves the NAME to resume alone: it may be a
      // newer dialog's. The NAME is saved only for the checkout this answer opens.
      assertReviewLive(review);
      const { url, orderId } = order;
      const open = url ? () => window.location.assign(url) : orderId ? () => navigate(`/shop/credits?order=${encodeURIComponent(orderId)}`) : null;
      if (!open) throw new Error("The checkout returned neither a redirect nor an order.");
      const saved = stashNameResume(name);
      try {
        open();
      } catch (e) {
        // A navigation that throws opens no checkout: the NAME this attempt just saved would reopen on a later visit.
        // A write that failed saved nothing, and the NAME still there is another checkout's.
        if (saved) clearNameResume();
        throw e;
      }
    } catch (e) {
      setOrderedFor(null);
      const refused = cardRefusal(e);
      if (refused) setError(CARD_CLOSED[refused]);
      else if (!(e instanceof ReviewEndedError)) setError("We couldn't start the Credits checkout. Nothing was charged; please try again.");
      setBusy(false);
    }
  };
  return (
    <div className={styles.topUp} role="status">
      <p>
        <b className={styles.shortfall}>Insufficient Credits.</b> You need <b>{shortBy.toLocaleString("en-US")} more Credits</b> to purchase this NAME.
      </p>
      {iapMode ? null : packs.status === "ready" && packs.data.length ? (
        <>
          <fieldset className={styles.packs}>
            <legend>Buy Credits</legend>
            {packs.data.map((p) => (
              <label key={p.id}>
                <input ref={active?.id === p.id ? activeRef : undefined} type="radio" name="shop-namebuy-pack" checked={active?.id === p.id} onChange={() => setPicked(p.id)} />
                <span>{p.credits.toLocaleString("en-US")} Credits</span>
                <span>${p.usd.toLocaleString("en-US")}</span>
                {p.id === recommended?.id ? <em>Covers this NAME</em> : null}
              </label>
            ))}
          </fieldset>
          <Button size="sm" onClick={() => void buyCredits()} disabled={!active || busy || !account}>
            {busy ? "Opening checkout…" : "Buy Credits"}
          </Button>
        </>
      ) : packs.status === "error" ? (
        <a href="/shop/credits">Get Credits</a>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
