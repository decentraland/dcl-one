// from: shop@94584a5c:app/src/components/ImportListings/ImportListings.tsx, app/src/components/MigrateModal, app/src/lib/import.ts
// "Bring your listings into the Shop": a creator's classic MANA listings of their OWN collections become
// credit-buyable primary listings at a price they confirm (suggested from the server's credit quote of the
// old MANA price). Owned tokens are resales and are not offered: they keep their MANA listing (SHOP.md,
// the listing-import restriction). Items import one at a time, each telling which wallet prompt or wait
// it is in; a failure after the old listing came down says the item is now unlisted.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { Alert, Button, Checkbox, EmptyState, InputWebCreatorTools, ManaAmount as SharedManaAmount, Modal, ShopManaText } from "@dcl/one-ui";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { CENTS_PER_CREDIT, formatMana, formatUsd, parseManaWei, usdCents } from "@shop/model/money";
import { shopPath } from "@shop/route-pages";
import { marketplaceForTrade } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import type { ChainId } from "@shop/model/chain";
import { liveWhile, ReviewEndedError } from "@shop/model/review";
import { signedInAs } from "@/data/lib/auth/typed-data";
import { relayLimitText } from "@shop/checkout/lib/errors";
import { relayRefused } from "../../market/purchase/outcome";
import { GaslessCancelFailedError, onChainTrade, primaryListingUses, randomSalt, usdCentsToUsdWei, type Trade } from "../../market/lib/trades";
import { useSignInNow } from "@dcl/one-ui/apps/shop/checkout/sign-in-turn";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { LoadFailure, Loading, useRelaysOnly, useShopAccountKind, useShopProvider, useSignsInApp, useWalletBlock, writeFailureText } from "../../market/components/kit";
import { PayFeeAlert, payOffer, type PayOffer } from "../../market/components/payFee";
import { retryOf, warningText } from "../../market/components/tryAgain";
import type { Exit } from "@shop/checkout/chain/attempts";
import { answersWarning } from "@shop/checkout/lib/last-try";
import { useMarketplace } from "@dcl/one-ui/apps/shop/capabilities";
import { useImportable } from "../hooks";
import {
  countConfirmations,
  importListing,
  IMPORTED_LISTING_TERM_MS,
  OLD_LISTING_CHANGED_MESSAGE,
  OldListingChangedError,
  prepareImportRow,
  RELIST_FAILED_MESSAGE,
  RelistFailedError,
  type ImportItem,
  type ImportPhase,
} from "../lib/import";
import { cancellationMayBeSent, cancellationNotSent, cancellationPending, forgetSettled, oldListingDown, seenDown, settleMoving, useMovingListings, watchDown, type MovingListing } from "../lib/movingListings";
import { reportShopFailure } from "../../market/lib/failureReport";
import { reportListingMigrated } from "../../market/lib/funnelEvents";
import { failureFor, WalletAccountChangedError } from "../../market/lib/tx";
import styles from "./SellerForms.module.css";

/** An email account is asked nothing: its in-app signer signs each step as it comes. */
const IN_APP_TEXT: Partial<Record<ImportPhase["step"], string>> = {
  cancelling: "Taking the old listing down",
  signing: "Signing the new listing",
};

const PHASE_TEXT: Record<ImportPhase["step"], string> = {
  cancelling: "Taking the old listing down: confirm in your wallet",
  "confirming-cancel": "Waiting for the old listing to be cancelled on chain",
  authorising: "Letting the Shop mint this collection (once)",
  signing: "Sign the new listing in your wallet",
  publishing: "Publishing",
  indexing: "Waiting for the old listing to clear",
};

/** The step of a row that the wallet sends, once its creator chose to pay. */
type Paid = { step: "cancellation" | "approval" };

type Outcome = { state: "done" } | { state: "failed"; message: string; /** Its creator can pay for this step: the relay sent nothing. */ pays?: Paid & { offer: PayOffer }; /** An earlier try to send it from the wallet may still go through: the one retry its creator may choose. */ warned?: { exit: Exit; since: number } } | { state: "working"; phase: string };

/** An email account's old listing for a row, as read when the dialog opened (`prepareImportRow`). */
type PreparedRow = { kind: "reading" } | { kind: "ready"; trade: Trade } | { kind: "unread" } | { kind: "changed" };

const UNREAD_ROW = "We couldn't check this listing.";
/** An email account's row whose old listing's cancellation may have gone out, in this dialog or an earlier one. */
const UNSURE_ROW = "We couldn't confirm whether its old listing was removed. If it's still for sale, remove it from sale in Create, then put it on sale in My Store.";
/** A row whose old listing came down in another attempt (another tab's, or one this dialog doesn't know): nothing is sent for it. */
const DOWN_ELSEWHERE_ROW = "Its old listing was already removed. If it isn't in the Shop yet, put it on sale in My Store.";

const HOLD_TEXT: Record<string, string> = { down: DOWN_ELSEWHERE_ROW, unsure: UNSURE_ROW };
/** The relay took nothing, for no limit it names: the old listing is as it was. */
const UNSENT_ROW = "We couldn't remove its old listing right now, so nothing changed. Try again in a moment.";

/** The sign-in was replaced while the rows went one by one. */
const ENDED_ROW = "Your sign-in changed before this listing was moved, so nothing changed. Try again.";

/** What a row says of a failure with its old listing still up. An email account has no wallet to check. */
function rowFailureText(e: unknown, inApp: boolean, mayBeSent: boolean): string {
  const cause = failureFor(e instanceof GaslessCancelFailedError ? e.original : e, inApp);
  if (inApp && mayBeSent) return UNSURE_ROW;
  if (cause instanceof ReviewEndedError || (inApp && cause instanceof WalletAccountChangedError)) return ENDED_ROW;
  if (inApp && relayRefused(cause)) return relayLimitText(cause) ?? UNSENT_ROW;
  return writeFailureText(cause, inApp);
}

/**
 * An email account's old listings, each read and matched to its row as the dialog opens, before anything is confirmed:
 * its in-app signer cancels only those. The sign-in is taken before the reads, and an answer read under another one is
 * read again; `again` reads them all again. Null for a browser wallet, whose wallet shows its user what it signs.
 */
function usePreparedRows(on: boolean, creations: readonly ImportItem[], account: string | null | undefined, again: number) {
  const [state, setState] = useState<{ rows: Record<string, PreparedRow>; signedIn: () => boolean } | null>(null);
  const [reread, setReread] = useState(0);
  useEffect(() => {
    if (!on || !account) {
      setState(null);
      return;
    }
    let current = true;
    const signedIn = signedInAs(account);
    setState({ rows: Object.fromEntries(creations.map((c) => [c.oldTradeId, { kind: "reading" } as PreparedRow])), signedIn });
    for (const item of creations) {
      void prepareImportRow(item, account)
        .then(
          (trade): PreparedRow => ({ kind: "ready", trade }),
          (e: unknown): PreparedRow => ({ kind: e instanceof OldListingChangedError ? "changed" : "unread" }),
        )
        .then((row) => {
          if (!current) return;
          if (!signedIn()) {
            current = false;
            setReread((n) => n + 1);
            return;
          }
          setState((s) => (s?.signedIn === signedIn ? { ...s, rows: { ...s.rows, [item.oldTradeId]: row } } : s));
        });
    }
    return () => {
      current = false;
    };
  }, [on, account, creations, again, reread]);
  return on ? state : null;
}

/** A row's warning that an earlier try may still go through: only its own button does it again. */
const warnedOf = (outcome: Outcome | undefined) => (outcome?.state === "failed" ? outcome.warned : undefined);

/**
 * The import dialog, the Shop's purchase modal: the creations to price in its body, Cancel and List in its actions, and
 * the owned resales that stay in MANA under them.
 */
export function ImportListingsView({ creations, owned, onClose }: { creations: ImportItem[]; owned: ImportItem[]; onClose: (reread?: boolean) => void }) {
  // Resales (tokens the account owns) are the Marketplace's (market/access.tsx): their panel and its "Change price"
  // only for a seller, a web3 wallet; a creator's own listings are the Shop's and always shown.
  const marketplace = useMarketplace("web3");
  const qc = useQueryClient();
  const { account } = useShopWallet();
  // Gasless on Polygon (a relayed cancellation and approval, a signed listing): an email account's in-app signer moves its
  // own listings too.
  const provider = useShopProvider({ managed: true });
  const block = useWalletBlock("Moving listings into the Shop", { managed: true });
  const inApp = useSignsInApp();
  const relayOnly = useRelaysOnly();
  const phaseText = (step: ImportPhase["step"]) => (inApp ? IN_APP_TEXT[step] : undefined) ?? PHASE_TEXT[step];
  const [selected, setSelected] = useState<Record<string, boolean>>(() => Object.fromEntries(creations.map((c) => [c.oldTradeId, c.suggestedCredits !== null])));
  const [prices, setPrices] = useState<Record<string, string>>(() => Object.fromEntries(creations.map((c) => [c.oldTradeId, c.suggestedCredits ? String(c.suggestedCredits) : ""])));
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  // The items whose old MANA listing is known to be gone (a relist failed after its cancellation): never cancelled
  // again, and explained as unlisted whatever a later attempt fails with, until they list or the dialog closes.
  const [removed, setRemoved] = useState<Record<string, boolean>>({});
  /** A browser wallet's rows whose old listing's cancellation may have gone out. */
  const maybeSent = useRef(new Set<string>());
  const [running, setRunning] = useState(false);
  // The seller's confirmation of this run (`@shop/model/review`), ended when the screen goes.
  const attempts = useReviewAttempts();
  const accountKind = useShopAccountKind();
  const [confirmations, setConfirmations] = useState<{ total: number } | null>(null);
  // An email account's rows whose old listing's cancellation may have gone out with no word of how it ended: nothing
  // more is sent for them. This dialog's own, and every attempt's this browser keeps for the account (`cancellationPending`),
  // from an earlier dialog or another tab, whatever its message says: dismissing it holds them still.
  const [unsure, setUnsure] = useState<Record<string, boolean>>({});
  const moving = useMovingListings(account ?? null);
  const pending = useMemo(() => new Set(inApp ? moving.filter((m) => m.state === "sent").map((m) => m.id) : []), [inApp, moving]);
  // Old listings seen to come down by an attempt this dialog didn't make: the launcher no longer offers them, and an open
  // dialog neither cancels nor lists them. Only this dialog's own failed relists (`removed`) list again, with no cancellation.
  // Remembered for the dialog's life, as seen here or in another tab: a cleanup of those records (`forgetSettled`, in any
  // tab) never makes one actionable again. The run reads the ref at each row's turn; the view, its copy.
  const observedDown = useRef(new Set<string>());
  const [observed, setObserved] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!account) return;
    return watchDown(account, (ids) => {
      const fresh = ids.filter((id) => !observedDown.current.has(id));
      if (fresh.length === 0) return;
      for (const id of fresh) observedDown.current.add(id);
      setObserved(new Set(observedDown.current));
    });
  }, [account]);
  const down = useMemo(() => new Set([...observed, ...moving.filter((m) => m.state === "removed").map((m) => m.id)]), [observed, moving]);
  // Why nothing more is sent for a row, for its checkbox, its words and what the run takes: its old listing came down in
  // another attempt, or its cancellation may have gone out.
  const holds = useMemo(() => {
    const hold = ({ oldTradeId: id }: ImportItem): "down" | "unsure" | null => {
      const state = outcomes[id]?.state;
      if (down.has(id) && !removed[id] && state !== "done" && state !== "working") return "down";
      return unsure[id] || pending.has(id) ? "unsure" : null;
    };
    return new Map(creations.map((c) => [c.oldTradeId, hold(c)]));
  }, [creations, outcomes, down, removed, unsure, pending]);
  const held = (c: ImportItem) => !!holds.get(c.oldTradeId);
  const [again, setAgain] = useState(0);
  const prepared = usePreparedRows(inApp, creations, account, again);

  const chosen = useMemo(
    () => creations.filter((c) => selected[c.oldTradeId] && outcomes[c.oldTradeId]?.state !== "done" && !holds.get(c.oldTradeId) && !warnedOf(outcomes[c.oldTradeId])),
    [creations, selected, outcomes, holds],
  );
  // An email account lists only rows whose old listing was read and matched (or is known to be down already).
  const preparedRow = (c: ImportItem) => (removed[c.oldTradeId] ? null : (prepared?.rows[c.oldTradeId] ?? null));
  // A row read as changed asks to close and open the dialog again: closing reads the list again, so it opens as it is now.
  const close = () => onClose(creations.some((c) => preparedRow(c)?.kind === "changed"));
  const unprepared = inApp && (!prepared || chosen.some((c) => !removed[c.oldTradeId] && preparedRow(c)?.kind !== "ready"));
  const priceOf = (c: ImportItem) => {
    const v = Number(prices[c.oldTradeId]);
    return /^\d+$/.test(prices[c.oldTradeId] ?? "") && v >= 1 ? v : null;
  };
  const invalid = chosen.some((c) => priceOf(c) === null);
  const totalCents = chosen.reduce((n, c) => n + (priceOf(c) ?? 0) * CENTS_PER_CREDIT, 0);

  useEffect(() => {
    if (!account || chosen.length === 0) return;
    let live = true;
    void countConfirmations(chosen, account).then((n) => live && setConfirmations(n));
    return () => {
      live = false;
    };
  }, [account, chosen]);

  /** `one`: that row alone, with the step its creator chose to pay for, or the retry they chose after its warning. */
  async function run(one?: { item: ImportItem; from?: Eip1193Provider; step?: Paid["step"]; exit?: Exit }) {
    const attempt = attempts.begin(one?.exit);
    const paying = one?.from ?? provider;
    if (!paying || !account) return;
    // An email account's run takes the sign-in its rows were read under: once it ends, nothing more is signed or sent.
    if (inApp && (!prepared || unprepared)) return;
    if (prepared && !prepared.signedIn()) {
      setAgain((n) => n + 1);
      return;
    }
    const review = prepared ? liveWhile(attempt, prepared.signedIn) : attempt;
    const signer = account.toLowerCase();
    setRunning(true);
    for (const item of one ? [one.item] : chosen) {
      // Read again as each row's turn comes: another tab may have left its cancellation unsure, or taken it down.
      if (inApp && cancellationPending(account, item.oldTradeId)) {
        setUnsure((u) => ({ ...u, [item.oldTradeId]: true }));
        setOutcomes((o) => ({ ...o, [item.oldTradeId]: { state: "failed", message: UNSURE_ROW } }));
        continue;
      }
      if (!removed[item.oldTradeId] && (observedDown.current.has(item.oldTradeId) || seenDown(account, item.oldTradeId))) {
        setOutcomes((o) => ({ ...o, [item.oldTradeId]: { state: "failed", message: DOWN_ELSEWHERE_ROW } }));
        continue;
      }
      const price = priceOf(item)!;
      const moving = { id: item.oldTradeId, name: item.name, contractAddress: item.contractAddress, itemId: item.itemId ?? "" };
      const attempt = randomSalt();
      // Whether this row's cancellation may have gone out with no word of how it ended.
      let mayBeSent = false;
      setOutcomes((o) => ({ ...o, [item.oldTradeId]: { state: "working", phase: "Starting" } }));
      try {
        // One listing per item, as confirmed here: every unit left, at this price, paid to this account.
        const expiresAtMs = Date.now() + IMPORTED_LISTING_TERM_MS;
        const confirmed = confirmIntent({
          kind: "listing",
          account,
          chainId: item.chainId as ChainId,
          asset: { kind: "item", contract: item.contractAddress, itemId: BigInt(item.itemId ?? "0") },
          price: { kind: "usdPegged", wei: BigInt(usdCentsToUsdWei(price * CENTS_PER_CREDIT)) },
          beneficiary: account,
          uses: primaryListingUses(item.available),
          expiresAtMs,
        });
        // An email account's old listing is cancelled as read, under a binding of its own; the new listing under another.
        const old = preparedRow(item);
        const venue = old?.kind === "ready" ? marketplaceForTrade({ contract: old.trade.contract, chainId: old.trade.chainId }) : undefined;
        const cancel =
          old?.kind === "ready" && venue
            ? {
                trade: old.trade,
                provider: intentProvider(
                  paying,
                  confirmIntent({ kind: "tradeCancel", account: signer, chainId: item.chainId as ChainId, venue: venue.address, trade: onChainTrade(old.trade, signer) as unknown as OnChainTrade }),
                  () => review.live(),
                ),
              }
            : undefined;
        // An email account's old listing is cancelled only as read: never read again in its place.
        if (inApp && !removed[item.oldTradeId] && !cancel) throw new OldListingChangedError();
        await importListing(item, price, {
          provider: intentProvider(paying, confirmed, () => review.live()),
          prepared: cancel,
          wallet: inApp ? undefined : paying,
          review,
          account,
          expiresAtMs,
          cancelOld: !removed[item.oldTradeId],
          relayOnly,
          paid: one?.step,
          // Kept from the moment it may be sent until the item is listed: the run may not be there to say how it ended.
          onCancellation: (step) => {
            mayBeSent = step === "may-be-sent";
            if (step === "may-be-sent") cancellationMayBeSent(account, attempt, moving);
            else if (step === "not-sent") cancellationNotSent(account, attempt, moving.id);
            else oldListingDown(account, moving);
          },
          onPhase: (p) => setOutcomes((o) => ({ ...o, [item.oldTradeId]: { state: "working", phase: p.step === "indexing" ? `${PHASE_TEXT.indexing} (attempt ${p.attempt} of ${p.of})` : phaseText(p.step) } })),
        });
        // For sale again. The old one is down, though the list may hold it a little longer.
        oldListingDown(account, moving, true);
        void reportListingMigrated({ contract: item.contractAddress, itemId: item.itemId ?? item.oldTradeId ?? null, priceCredits: price });
        setOutcomes((o) => ({ ...o, [item.oldTradeId]: { state: "done" } }));
      } catch (e) {
        const gone = !!removed[item.oldTradeId] || e instanceof RelistFailedError;
        if (gone) setRemoved((r) => ({ ...r, [item.oldTradeId]: true }));
        else if (mayBeSent) maybeSent.current.add(item.oldTradeId);
        if (!gone && inApp && mayBeSent) setUnsure((u) => ({ ...u, [item.oldTradeId]: true }));
        const message = gone ? RELIST_FAILED_MESSAGE : rowFailureText(e, inApp, mayBeSent);
        // A cancellation that may have gone out, now or before, is never paid for: it could be charged twice.
        const step = e instanceof GaslessCancelFailedError ? "cancellation" : "approval";
        const cause = e instanceof RelistFailedError || e instanceof GaslessCancelFailedError ? e.original : e;
        const payable = payOffer(cause);
        const offer = relayOnly || (step === "cancellation" && maybeSent.current.has(item.oldTradeId) && !payable?.call.exit) ? null : payable;
        const exit = relayOnly ? null : retryOf(cause);
        setOutcomes((o) => ({ ...o, [item.oldTradeId]: { state: "failed", message: offer && step === "cancellation" ? UNSENT_ROW : message, pays: offer ? { step, offer } : undefined, warned: exit ? { exit, since: Date.now() } : undefined } }));
        void reportShopFailure({ flow: "import_listings", error: e, chainId: item.chainId, account: accountKind });
      }
    }
    setRunning(false);
    // What was read before this run is not read for the next one.
    if (inApp) setAgain((n) => n + 1);
    await qc.invalidateQueries({ queryKey: ["importable"] });
    await qc.invalidateQueries({ queryKey: ["store-sale-state"] });
  }

  /** What a row's creator is asked to pay for, while the row asks it. */
  const paysFor = (c: ImportItem) => {
    const outcome = outcomes[c.oldTradeId];
    if (outcome?.state !== "failed" || !outcome.pays || running || held(c) || priceOf(c) === null || preparedRow(c)?.kind === "unread") return null;
    return { ...outcome.pays, message: outcome.message };
  };
  // A row's own choice comes first: listing the rest waits for it.
  const asking = creations.some((c) => paysFor(c) !== null);

  const resales = marketplace ? owned : [];
  const resalesTitle = useId();
  const allListed = creations.length > 0 && creations.every((c) => outcomes[c.oldTradeId]?.state === "done");
  const subtitle = creations.length > 0 ? `${creations.length} ${creations.length === 1 ? "creation" : "creations"} listed in MANA only` : undefined;

  const actions =
    creations.length === 0 ? (
      <>
        <Button size="lg" viewport="responsive" variant="secondary" onClick={close}>
          Close
        </Button>
        <Button size="lg" viewport="responsive" href={shopPath("myItems")}>
          My items
        </Button>
      </>
    ) : allListed ? (
      <Button size="lg" viewport="responsive" onClick={close}>
        Close
      </Button>
    ) : (
      <>
        <Button size="lg" viewport="responsive" variant="secondary" disabled={running} onClick={close}>
          Cancel
        </Button>
        {asking ? null : (
          <Button size="lg" viewport="responsive" disabled={!provider || !!block || running || chosen.length === 0 || invalid || unprepared} onClick={() => void run()}>
            {running ? "Listing…" : `List ${chosen.length} ${chosen.length === 1 ? "item" : "items"}`}
          </Button>
        )}
      </>
    );

  return (
    <Modal layout="purchase" title="Bring your listings into the Shop" subtitle={subtitle} actions={actions} dismissible={!running} closeButton={!running} closeOnBackdrop={false} onClose={close}>
      <div className={styles.body} data-testid="shop-import">
        {creations.length === 0 && resales.length === 0 ? (
          <EmptyState appearance="shop" titleAs="h2" variant="inline" title="You are all set!" subtitle="Nothing of yours is listed in MANA only." data-testid="shop-import-empty" />
        ) : null}
        {creations.length > 0 ? (
          <>
            <p className={styles.lead}>Your creations can now be priced in Credits. We suggest prices from today's MANA rate; adjust them before listing. Each item replaces its old MANA listing.</p>
            {block}
            <ul className={styles.importList}>
              {creations.map((c) => {
                const outcome = outcomes[c.oldTradeId];
                const wei = parseManaWei(c.manaWei);
                return (
                  <li key={c.oldTradeId} className={styles.importRow} data-testid="shop-import-row">
                    <label className={styles.importItem}>
                      <Checkbox
                        // A held or a warned row is left out, whatever was chosen for it.
                        checked={!!selected[c.oldTradeId] && !held(c) && !warnedOf(outcome)}
                        disabled={running || outcome?.state === "done" || held(c) || !!warnedOf(outcome)}
                        onCheckedChange={(checked) => setSelected((s) => ({ ...s, [c.oldTradeId]: checked }))}
                        aria-label={`Include ${c.name}`}
                      />
                      <span className={styles.importName}>{c.name}</span>
                      <span className={styles.importMana}>
                        {wei === null ? "—" : <SharedManaAmount amount={formatMana(wei, { group: true })} network="polygon" iconSize={16} />}
                      </span>
                    </label>
                    <InputWebCreatorTools
                      label={`Price in Credits for ${c.name}`}
                      labelHidden
                      inputMode="numeric"
                      value={prices[c.oldTradeId] ?? ""}
                      onChange={(e) => setPrices((p) => ({ ...p, [c.oldTradeId]: e.target.value }))}
                      disabled={running || outcome?.state === "done" || held(c)}
                      placeholder="Credits"
                    />
                    {(() => {
                      // An email account's row says first what its old listing's read found, unless the row is listed or moving.
                      const row = outcome?.state === "done" || outcome?.state === "working" || held(c) ? null : preparedRow(c);
                      if (row?.kind === "unread")
                        return (
                          <Alert
                            tone="error"
                            className={styles.importNotice}
                            actions={
                              <Button size="sm" variant="secondary" disabled={running} onClick={() => setAgain((n) => n + 1)}>
                                Try again
                              </Button>
                            }
                          >
                            {UNREAD_ROW}
                          </Alert>
                        );
                      const pays = paysFor(c);
                      if (pays) {
                        const { step, offer } = pays;
                        return (
                          <PayFeeAlert
                            testId="shop-import-pays"
                            className={styles.importNotice}
                            chainId={c.chainId as ChainId}
                            offer={offer}
                            before={removed[c.oldTradeId] ? "Its old listing was removed." : undefined}
                            unavailable={step === "approval" ? "Enabling sales for this collection with no network fee isn't available right now, and nothing was sent." : "Removing its old listing with no network fee isn't available right now, and nothing was sent."}
                            after={step === "approval" ? "This only enables sales for the collection. You sign the listing in the next step." : "This only removes the old listing. You sign the new one after it."}
                            onFails={(error) => setOutcomes((o) => ({ ...o, [c.oldTradeId]: { state: "failed", message: removed[c.oldTradeId] ? RELIST_FAILED_MESSAGE : rowFailureText(error, inApp, false) } }))}
                            onLater={() => setOutcomes((o) => ({ ...o, [c.oldTradeId]: { state: "failed", message: pays.message } }))}
                            onEnds={() => setOutcomes((o) => ({ ...o, [c.oldTradeId]: { state: "failed", message: pays.message } }))}
                            send={(from) => void run({ item: c, step, from, exit: offer.call.exit })}
                          />
                        );
                      }
                      if (row?.kind === "changed")
                        return (
                          <Alert tone="warning" role="alert" className={styles.importNotice}>
                            {OLD_LISTING_CHANGED_MESSAGE}
                          </Alert>
                        );
                      const warned = held(c) ? undefined : warnedOf(outcome);
                      if (warned)
                        return (
                          <Alert
                            tone="warning"
                            role="alert"
                            className={styles.importNotice}
                            actions={
                              <Button size="sm" variant="secondary" disabled={!provider || !!block || running || priceOf(c) === null} onClick={() => answersWarning(warned.since) && void run({ item: c, exit: warned.exit })}>
                                Try again
                              </Button>
                            }
                          >
                            {removed[c.oldTradeId] ? "Its old listing was removed. " : ""}
                            {warningText(warned.exit, false, "wait")}
                          </Alert>
                        );
                      return (
                        <p className={styles.importStatus} role={outcome?.state === "failed" || (held(c) && outcome?.state !== "working") ? "alert" : "status"}>
                          {outcome?.state === "done"
                            ? "Listed in the Shop"
                            : outcome?.state === "working"
                              ? outcome.phase
                              : row?.kind === "reading"
                                ? "Checking your listing…"
                                : outcome?.state === "failed"
                                  ? outcome.message
                                  : (HOLD_TEXT[holds.get(c.oldTradeId) ?? ""] ?? (c.suggestedCredits === null ? "Set a price" : ""))}
                        </p>
                      );
                    })()}
                  </li>
                );
              })}
            </ul>
            <p className={styles.note}>
              {chosen.length} {chosen.length === 1 ? "item" : "items"} selected · {formatUsd(usdCents(totalCents))}
              {confirmations && !inApp ? ` · ${confirmations.total} wallet confirmations` : ""}
            </p>
          </>
        ) : null}
        {resales.length > 0 ? (
          <section className={styles.body} aria-labelledby={resalesTitle} data-testid="shop-import-owned">
            <h3 className={styles.legend} id={resalesTitle}>
              Resales stay in MANA
            </h3>
            <p className={styles.note}>These are tokens you own, not your creations. Their listings stay as they are and buyers pay them in <ShopManaText network="polygon" />.</p>
            <ul className={styles.importList}>
              {resales.map((o) => {
                const wei = parseManaWei(o.manaWei);
                return (
                  <li key={o.oldTradeId} className={styles.importRow}>
                    <span className={styles.importItem}>
                      <span className={styles.importName}>{o.name}</span>
                      <span className={styles.importMana}>{wei === null ? "—" : <SharedManaAmount amount={formatMana(wei, { group: true })} network="polygon" iconSize={16} />}</span>
                    </span>
                    {o.tokenId && !running ? (
                      <Link className="mk-link" to={shopPath("tokenSell", { contractAddress: o.contractAddress, tokenId: o.tokenId })}>
                        Change price
                      </Link>
                    ) : o.tokenId ? (
                      // No way out of the dialog while a run is going: the busy dialog cannot be dismissed either.
                      <Button variant="inline" disabled>
                        Change price
                      </Button>
                    ) : (
                      <span />
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}
      </div>
    </Modal>
  );
}

/**
 * The import tool as a panel's content: what there is to move and the button that opens the dialog. My Store renders
 * it, and so can the Activity page's listings section.
 */
export default function ImportListings() {
  const { account, session: signedIn } = useShopWallet();
  const signIn = useSignInNow();
  const marketplace = useMarketplace("web3");
  const query = useImportable(account);
  // The dialog works on what it opened with, until it is closed: a refresh after a run (an import changes the listings
  // it read) may update the panel, but must not take away a row, its outcome or the warning of an item left unlisted.
  const [session, setSession] = useState<{ by: string; creations: ImportItem[]; owned: ImportItem[] } | null>(null);
  // Another sign-in, or none, ends the session for good, also at the same address: only the launcher opens a dialog, with
  // that sign-in's rows, and what the one before still waits for is shown to nobody.
  const current = account ? `${account.toLowerCase()}:${signedIn.kind}:${signIn}` : null;
  const [sessionBy, setSessionBy] = useState(current);
  if (sessionBy !== current) {
    setSessionBy(current);
    setSession(null);
  }
  const open = session && session.by === current ? session : null;
  const qc = useQueryClient();
  // A dialog closed over a row read as changed reads the list again: until that read ends, the launcher opens nothing, so
  // the next dialog opens with the list as it is now. A failed read shows its own retry.
  const [rereading, setRereading] = useState(false);
  const close = (reread = false) => {
    setSession(null);
    if (!reread) return;
    setRereading(true);
    void qc.invalidateQueries({ queryKey: ["importable"] }).finally(() => setRereading(false));
  };
  const dialog = open ? <ImportListingsView creations={open.creations} owned={open.owned} onClose={close} /> : null;
  const moving = useMovingListings(account);
  // An old listing seen to come down is not there to import again, whatever the list still says.
  const removed = useMemo(() => new Set(moving.filter((m) => m.state === "removed").map((m) => m.id)), [moving]);
  const list = query.isSuccess ? query.data.creations : null;
  const readAt = query.dataUpdatedAt;
  useEffect(() => {
    if (account && list) forgetSettled(account, list.map((c) => c.oldTradeId), readAt);
  }, [account, list, readAt, moving]);
  if (!account) return null;
  // The dialog keeps its place whatever the panel shows, so a panel that changes under it never remounts it.
  return (
    <>
      {dialog ? null : <LeftUnlisted account={account} moving={moving.filter((m) => !m.told)} query={query} />}
      <ImportPanel query={query} removed={removed} marketplace={marketplace} hidden={!!dialog} rereading={rereading} onOpen={(creations, owned) => current && setSession({ by: current, creations, owned })} />
      {dialog}
    </>
  );
}

/**
 * What an import left halfway, for its creator: the items whose old listing is gone with no new one this browser saw, and
 * those whose old listing may be. The second kind is read again on request: the list lags behind the chain.
 */
function LeftUnlisted({ account, moving, query }: { account: string; moving: readonly MovingListing[]; query: ReturnType<typeof useImportable> }) {
  const gone = moving.filter((m) => m.state === "removed" || (query.isSuccess && !query.data.creations.some((c) => c.oldTradeId === m.id)));
  // The first read may settle these: nothing is said of them before it.
  const unsure = query.isPending ? [] : moving.filter((m) => !gone.includes(m));
  const names = (rows: readonly MovingListing[]) => new Intl.ListFormat("en").format(rows.map((m) => m.name));
  const dismiss = (rows: readonly MovingListing[]) => (
    <Button size="sm" variant="secondary" onClick={() => settleMoving(account, (m) => rows.some((r) => r.id === m.id))}>
      Dismiss
    </Button>
  );
  return (
    <>
      {gone.length > 0 ? (
        <Alert tone="warning" className={styles.unlisted} data-testid="shop-import-unlisted" control={dismiss(gone)}>
          {names(gone)} may not be for sale: {gone.length === 1 ? "its old listing was removed and we couldn't confirm the new one. If it isn't for sale, list it" : "their old listings were removed and we couldn't confirm the new ones. If they aren't for sale, list them"} again from My Store.
        </Alert>
      ) : null}
      {unsure.length > 0 ? (
        <Alert
          tone="warning"
          className={styles.unlisted}
          data-testid="shop-import-unsure"
          control={
            <div className={styles.unlistedActions}>
              <Button size="sm" variant="secondary" aria-disabled={query.isFetching || undefined} onClick={() => void query.refetch()}>
                {query.isFetching ? "Checking…" : "Check again"}
              </Button>
              {dismiss(unsure)}
            </div>
          }
        >
          We couldn&apos;t confirm whether {unsure.length === 1 ? "the old listing of" : "the old listings of"} {names(unsure)} {unsure.length === 1 ? "was" : "were"} removed.
        </Alert>
      ) : null}
    </>
  );
}

function ImportPanel({
  query,
  removed,
  marketplace,
  hidden,
  rereading,
  onOpen,
}: {
  query: ReturnType<typeof useImportable>;
  /** The old listings seen to come down that the list may still hold. */
  removed: ReadonlySet<string>;
  marketplace: boolean;
  /** A dialog open over the panel: a first read in flight shows no spinner under it. */
  hidden: boolean;
  /** The list is being read again after a dialog closed over a changed row: nothing opens from the list read before. */
  rereading: boolean;
  onOpen: (creations: ImportItem[], owned: ImportItem[]) => void;
}) {
  if (query.isPending || rereading) return hidden ? null : <Loading label="Looking for listings to move…" />;
  if (query.isError) return <LoadFailure error={query.error} what="Your listings" onRetry={() => void query.refetch()} />;
  const { owned } = query.data;
  const creations = query.data.creations.filter((c) => !removed.has(c.oldTradeId));
  const resales = marketplace ? owned.length : 0;
  if (creations.length === 0 && resales === 0)
    return (
      <EmptyState appearance="shop" titleAs="h2" variant="inline" title="You are all set!" subtitle="Nothing of yours is listed in MANA only." actions={<Button size="md" href={shopPath("myItems")}>My items</Button>} data-testid="shop-import-empty" />
    );
  return (
    <div className={styles.launcher} data-testid="shop-import-launcher">
      <p className={styles.lead}>
        {creations.length > 0
          ? `${creations.length} of your ${creations.length === 1 ? "creations is" : "creations are"} listed in MANA only. Price ${creations.length === 1 ? "it" : "them"} in Credits to list ${creations.length === 1 ? "it" : "them"} in the Shop.`
          : `${resales} of your resales ${resales === 1 ? "stays" : "stay"} in MANA.`}
      </p>
      <Button size="md" onClick={() => onOpen(creations, owned)}>
        {creations.length > 0 ? "Review and list" : "See resales"}
      </Button>
    </div>
  );
}
