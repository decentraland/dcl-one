// from: shop@94584a5c:app/src/components/CreatorSales/CreatorSales.tsx, app/src/components/CreatorSaleModal/CreatorSaleModal.tsx,
//       app/src/lib/coupons.ts, app/src/lib/saleableCollections.ts
// A creator's discounts ("creator sales"): the running and scheduled ones with an End button, and the
// form that starts one on a collection. A discount lowers the Shop's credit price of the creator's own
// PRIMARY listings while it runs (the server applies coupons to collection items only); a classic MANA
// listing is left alone and the review says so. A node without its coupons index explains the outage.

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Alert, Button, Chip, EmptyState, FieldError, GeneralVerified, InputWebCreatorTools, Modal, WebSelect } from "@dcl/one-ui";
import { answersWarning } from "@shop/checkout/lib/last-try";
import type { ChainId } from "@shop/model/chain";
import { CENTS_PER_CREDIT, COUPON_PPM, creditsCeil, discountedCents, usdCents } from "@shop/model/money";
import { dataUnavailable } from "@shop/market/lib/api";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { formatDate, LoadFailure, Loading, useShopProvider, useSignsInApp, useWalletBlock, useWrite, WriteStatus } from "../../market/components/kit";
import { retryOf, warningText } from "../../market/components/tryAgain";
import { useCreatorSales } from "../hooks";
import {
  createCollectionSale,
  endSale,
  isSaleCapped,
  liveSaleStatus,
  MAX_SALE_DURATION_MS,
  MAX_SALE_PCT,
  MIN_SALE_PCT,
  postCoupon,
  type CreatorSale,
  type SaleInputProblem,
} from "../lib/coupons";
import type { SaleableCollection } from "@shop/market/saleableCollections";
import { settlementChainId } from "@/data/lib/shop/checkout/chain/config";
import { t } from "@shop/discovery/intl";
import { reportSaleAbandoned, reportSaleCreated, reportSaleReviewed, reportSaleStarted } from "../../market/lib/funnelEvents";
import styles from "./SellerForms.module.css";

const DAY = 86_400_000;
const PRESETS = [10, 20, 30, 50];
const DURATIONS = [1, 3, 7, 14, 30];

const PROBLEM_TEXT: Record<SaleInputProblem, string> = {
  collections: "Pick a collection.",
  pct: `A discount is between ${MIN_SALE_PCT}% and ${MAX_SALE_PCT}%.`,
  window: "The discount has to end after it starts, and in the future.",
  duration: "A discount runs for at most 30 days.",
  uses: "The unit limit is a whole number, at least 1.",
};

/** A discount's target: the collection on its chain, so a review is never carried to another collection. */
function saleTarget(chainId: ChainId, contractAddress: string): string {
  return `${chainId}:${contractAddress.toLowerCase()}`;
}

/** The terms a review showed and a submission publishes, kept for the result whatever the page does meanwhile. */
type SubmittedSale = { target: string; contractAddress: string; name: string; pct: number; endsAtMs: number; cap: string; discounted: number; classic: number; unlisted: number };

/** The sale price of `credits` under `pct` off, rounded up to whole credits as a charge is. */
export function salePrice(credits: number, pct: number): number {
  const cents = discountedCents(usdCents(credits * CENTS_PER_CREDIT), (pct * COUPON_PPM) / 100);
  return cents === null ? credits : creditsCeil(cents);
}

/**
 * The discount dialog, the Shop's purchase modal: the discount in its body, Cancel and Review (then Back and Start) in
 * its actions. `picker` goes at the top of the body, for a page that lets the creator choose the collection there;
 * until one is chosen (`collection` null) only the picker shows.
 */
export function SellerDiscountModal({
  collection,
  picker,
  available = 0,
  chainId = settlementChainId(),
  onClose,
  now = Date.now,
}: {
  collection: SaleableCollection | null;
  picker?: ReactNode;
  /** How many collections the picker offers, when none is chosen yet. */
  available?: number;
  chainId?: ChainId;
  onClose: () => void;
  now?: () => number;
}) {
  const qc = useQueryClient();
  // A discount is one signature, no transaction: an email account's in-app signer starts one too.
  const provider = useShopProvider({ managed: true });
  const block = useWalletBlock("Starting a discount", { managed: true });
  const inApp = useSignsInApp();
  const [pct, setPct] = useState(20);
  const [days, setDays] = useState(7);
  const [cap, setCap] = useState("");
  const { account } = useShopWallet();
  const write = useWrite(false, { flow: "creator_discount", chainId });
  // The review belongs to the collection (and chain) it was made for: a page that swaps or loses the collection, even
  // for a moment, sends the creator back to the form, and a review never comes back for a collection that returns.
  const target = collection ? saleTarget(chainId, collection.contractAddress) : null;
  // The review's collection and the moment it was opened: the end date it shows is the one the signature publishes.
  const [reviewed, setReviewed] = useState<{ target: string; at: number } | null>(null);
  const [submitted, setSubmitted] = useState<SubmittedSale | null>(null);
  const [lastTarget, setLastTarget] = useState(target);
  if (lastTarget !== target) {
    setLastTarget(target);
    setReviewed(null);
    // A failure belongs to the collection it was for; a write still running keeps its own terms (below).
    if (!write.busy && write.state.kind !== "done") write.reset();
  }
  const reviewing = reviewed !== null && reviewed.target === target;
  // The dialog opened: told once.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void reportSaleStarted({ collectionsAvailable: collection ? 1 : available, preselected: collection !== null });
  }, [collection, available]);
  /** Closes the dialog; one closed before a discount started is told as left. */
  const leave = () => {
    if (write.state.kind !== "done") void reportSaleAbandoned(!collection ? "pick" : reviewing ? "review" : "form");
    onClose();
  };
  // A write that failed after the page swapped the collection under it: its terms and error stay on screen until the
  // creator goes back, rather than vanishing into the new collection's form.
  const staleFailure = !write.busy && write.state.kind === "failed" && submitted !== null && submitted.target !== target;
  const items = collection?.items ?? [];
  const example = collection?.examplePriceCredits ?? null;
  const counts = {
    discounted: items.filter((i) => i.state === "discounted").length,
    classic: items.filter((i) => i.state === "classic").length,
    unlisted: items.filter((i) => i.state === "unlisted").length,
  };
  const problem = useMemo(() => {
    if (!Number.isInteger(pct) || pct < MIN_SALE_PCT || pct > MAX_SALE_PCT) return "pct" as const;
    if (days * DAY > MAX_SALE_DURATION_MS) return "duration" as const;
    if (cap && (!/^\d+$/.test(cap) || Number(cap) < 1)) return "uses" as const;
    return null;
  }, [pct, days, cap]);
  const subtitle = collection ? `${collection.name} · ${collection.listedCount} ${collection.listedCount === 1 ? "item" : "items"} listed` : undefined;

  // A wallet that changes mid-write keeps the dialog open on the write's progress: closing it would end the write.
  if (block || !provider)
    return (
      <Modal layout="purchase" title={t("myStore.newDiscount")} subtitle={subtitle} dismissible={!write.busy} closeButton={!write.busy} closeOnBackdrop={false} onClose={leave}>
        {block}
        {write.busy ? <WriteStatus state={write.state} /> : null}
      </Modal>
    );
  if (write.state.kind === "done" && submitted)
    return (
      <Modal
        layout="purchase"
        title="Discount started"
        titleIcon={<GeneralVerified size={32} />}
        onClose={onClose}
        actions={
          <Button size="lg" viewport="responsive" onClick={onClose}>
            Close
          </Button>
        }
      >
        <p className={styles.lead} role="status" data-testid="shop-sale-started">
          {submitted.pct}% off “{submitted.name}” until {formatDate(submitted.endsAtMs)}.
        </p>
      </Modal>
    );

  // What the review shows: the terms being published while a write runs, or whose write failed after a swap, whatever
  // the page does meanwhile; otherwise the form's own, ending a whole number of days after the review opened.
  const shown: SubmittedSale | null =
    write.busy || staleFailure
      ? submitted
      : reviewing && collection
        ? { target: target!, contractAddress: collection.contractAddress, name: collection.name, pct, endsAtMs: reviewed!.at + days * DAY, cap, ...counts }
        : null;

  const back = () => {
    setReviewed(null);
    if (staleFailure) {
      write.reset();
      setSubmitted(null);
    }
  };

  const submit = () => {
    // Only the reviewed collection, on the reviewed chain, with the terms on screen.
    if (!shown || write.busy || staleFailure) return;
    const sale = shown;
    setSubmitted(sale);
    void write.run(inApp ? "Signing the discount…" : "Sign the discount in your wallet…", "Discount started.", async (progress, review) => {
      const payload = await createCollectionSale({ provider, review, account: account ?? undefined, chainId, collections: [sale.contractAddress], discountPct: sale.pct, endsAtMs: sale.endsAtMs, uses: sale.cap ? Number(sale.cap) : undefined });
      progress("Publishing the discount…");
      try {
        const published = await postCoupon(payload, review);
        void reportSaleCreated({ saleId: published.id, discountPct: sale.pct, durationH: Math.round((sale.endsAtMs - now()) / 3_600_000), capped: !!sale.cap });
        await qc.invalidateQueries({ queryKey: ["creator-sales"] });
        return published.id;
      } catch (e) {
        const outage = dataUnavailable(e);
        if (outage) throw new Error("Discounts are not available right now. Nothing was published.", { cause: e });
        throw e;
      }
    });
  };

  return (
    <Modal
      layout="purchase"
      title={shown ? "Review your discount" : t("myStore.newDiscount")}
      subtitle={shown ? shown.name : subtitle}
      dismissible={!write.busy}
      closeButton={!write.busy}
      closeOnBackdrop={false}
      onClose={leave}
      actions={
        shown ? (
          <>
            <Button size="lg" viewport="responsive" variant="secondary" disabled={write.busy} onClick={back}>
              Back
            </Button>
            <Button size="lg" viewport="responsive" disabled={write.busy || staleFailure || shown.discounted === 0} onClick={submit}>
              {write.busy ? "Starting…" : "Start"}
            </Button>
          </>
        ) : (
          <>
            <Button size="lg" viewport="responsive" variant="secondary" onClick={leave}>
              Cancel
            </Button>
            <Button size="lg" viewport="responsive" disabled={!collection || !!problem} onClick={() => {
                if (!target) return;
                setReviewed({ target, at: now() });
                void reportSaleReviewed({ discountPct: pct, durationH: days * 24, capped: !!cap });
              }}>
              Review
            </Button>
          </>
        )
      }
    >
      <div className={styles.body} role="group" aria-label={shown ? `Discount ${shown.name}` : collection ? `Discount ${collection.name}` : "New discount"}>
        {!shown ? (
          <>
            {picker}
            {collection ? (
              <>
                <p className={styles.lead}>Your listed items show the lower price until it ends, then go back to their regular price by themselves.</p>
                <fieldset className={styles.fieldset}>
                  <legend className={styles.legend}>Discount</legend>
                  <div className={styles.presets}>
                    {PRESETS.map((p) => (
                      <Chip key={p} variant="filter" labelStyle="plain" label={`${p}%`} selected={pct === p} onClick={() => setPct(p)} />
                    ))}
                  </div>
                </fieldset>
                <InputWebCreatorTools label="Discount percentage" type="number" min={MIN_SALE_PCT} max={MAX_SALE_PCT} value={pct} onChange={(e) => setPct(Number(e.target.value))} />
                <WebSelect label="Runs for" value={days} onChange={(e) => setDays(Number(e.target.value))}>
                  {DURATIONS.map((d) => (
                    <option key={d} value={d}>
                      {d === 1 ? "1 day" : `${d} days`}
                    </option>
                  ))}
                </WebSelect>
                <InputWebCreatorTools label="Units at the discounted price (optional)" inputMode="numeric" value={cap} onChange={(e) => setCap(e.target.value)} placeholder="No limit" />
                {example !== null && !problem ? (
                  <p className={styles.note} data-testid="shop-sale-preview">
                    {salePrice(example, pct) < example
                      ? `Example: an item priced ${t("assetCard.credits", { count: example })} sells for ${t("assetCard.credits", { count: salePrice(example, pct) })} while the discount runs.`
                      : `An item priced ${t("assetCard.credits", { count: example })} would still sell for the same price: prices are whole Credits, so pick a bigger discount.`}
                  </p>
                ) : null}
                {problem ? <FieldError>{PROBLEM_TEXT[problem]}</FieldError> : null}
              </>
            ) : null}
          </>
        ) : (
          <ul className={styles.steps}>
            <li data-state="done">
              {shown.pct}% off, starts now, ends {formatDate(shown.endsAtMs)}
              {shown.cap ? `, for ${shown.cap} units` : ""}
            </li>
            <li data-state="done">
              {shown.discounted} {shown.discounted === 1 ? "item gets" : "items get"} the discount
            </li>
            {shown.classic > 0 ? (
              <li data-state="todo">
                {shown.classic} {shown.classic === 1 ? "item is" : "items are"} listed in MANA only and {shown.classic === 1 ? "is" : "are"} not discounted; move {shown.classic === 1 ? "it" : "them"} into the Shop first.
              </li>
            ) : null}
            {shown.unlisted > 0 ? (
              <li data-state="todo">
                {shown.unlisted} {shown.unlisted === 1 ? "item is" : "items are"} not listed and {shown.unlisted === 1 ? "stays" : "stay"} as {shown.unlisted === 1 ? "it is" : "they are"}
              </li>
            ) : null}
          </ul>
        )}
        {write.busy || staleFailure || submitted?.target === target ? <WriteStatus state={write.state} /> : null}
      </div>
    </Modal>
  );
}

function SaleRow({ sale, names }: { sale: CreatorSale; names: Record<string, string> }) {
  const qc = useQueryClient();
  const provider = useShopProvider();
  // An email account can't end one yet: it isn't shown a button that does nothing.
  const byEmail = useShopWallet().session.kind === "web2";
  const write = useWrite(false, { flow: "end_sale", chainId: sale.chainId });
  const status = liveSaleStatus(sale);
  const live = status === "active" || status === "scheduled";
  // An earlier try to end it may still go through: the row says so, and only then may it be pressed again.
  const exit = write.state.kind === "failed" ? retryOf(write.state.error) : null;
  const warnedAt = useMemo(() => (exit ? Date.now() : 0), [exit]);
  return (
    <li className="mk-row" data-testid="shop-creator-sale" data-collections={sale.collections.map((c) => c.toLowerCase()).join(",")} data-status={status}>
      <div className="mk-row__main">
        <span>
          {sale.discount / 10_000}% off · {sale.collections.map((c) => names[c.toLowerCase()] ?? c).join(", ")}
        </span>
        <span className="mk-row__sub">
          {status === "scheduled" ? `Starts ${formatDate(sale.checks.effective)}` : status === "active" ? `Ends ${formatDate(sale.checks.expiration)}` : status}
          {isSaleCapped(sale) ? ` · ${sale.state?.uses ?? 0} of ${sale.checks.uses} used` : sale.state ? ` · ${sale.state.uses} sold` : ""}
        </span>
      </div>
      <span className="mk-badge">{status}</span>
      {live && !byEmail ? (
        <Button
          size="sm"
          variant="secondary"
          disabled={!provider || write.busy || write.state.kind === "done"}
          onClick={() =>
            answersWarning(warnedAt) &&
            void write.run("Confirm in your wallet…", "Ended.", async (_progress, review) => {
              const hash = await endSale({ provider: provider!, review, sale });
              await qc.invalidateQueries({ queryKey: ["creator-sales"] });
              return hash;
            }, exit ?? undefined)
          }
        >
          {exit ? "Try again" : "End now"}
        </Button>
      ) : (
        <span />
      )}
      {exit ? (
        <Alert className="mk-write" tone="warning" role="alert">
          {warningText(exit, false, "fee")}
        </Alert>
      ) : (
        <WriteStatus state={write.state} />
      )}
    </li>
  );
}

export default function CreatorSales({ address, saleable, names }: { address: string; saleable: SaleableCollection[]; names: Record<string, string> }) {
  const sales = useCreatorSales(address);
  const [openFor, setOpenFor] = useState<string | null>(null);
  const collection = saleable.find((c) => c.contractAddress === openFor);
  return (
    <section className="mk-panel" aria-label="Discounts">
      <h2 className="mk-panel__title">Discounts</h2>
      {collection ? <SellerDiscountModal collection={collection} onClose={() => setOpenFor(null)} /> : null}
      {sales.isPending ? (
        <Loading label="Loading your discounts…" />
      ) : sales.isError ? (
        <LoadFailure error={sales.error} what="Discounts" onRetry={() => void sales.refetch()} />
      ) : sales.data.length === 0 ? (
        <EmptyState appearance="shop" titleAs="h2" variant="inline" title="No discounts yet" subtitle="Put a collection on sale for a few days to bring buyers back." data-testid="shop-empty" />
      ) : (
        <ul className="mk-list">
          {sales.data.map((s) => (
            <SaleRow key={s.id} sale={s} names={names} />
          ))}
        </ul>
      )}
      {saleable.length > 0 && !collection ? (
        <div className="mk-actions">
          {saleable.map((c) => (
            <Button key={c.contractAddress} size="sm" variant="secondary" onClick={() => setOpenFor(c.contractAddress)}>
              Discount {c.name}
            </Button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

