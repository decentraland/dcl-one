// from: shop@2d3bf62:app/src/pages/GetCredits.tsx (+GetCredits.styles.ts), app/src/components/Faq/Faq.tsx
//       (+Faq.styles.ts, the buyer FAQ in its on-dark skin), app/src/intl/en.json (getCredits.*, faq.buyers.*);
//       v2 ui3/src/marketplace/pages/MkCreditsHub.tsx, sites marketplace.credits.tsx and marketplace.packs.tsx
//       (supersedes both)
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import { Alert, Button, CreditsCard, EmptyState, GeneralRightArrow, ProgressBar, ShopCreditMark, ShopCreditsCardArt, ShopManaLine, Skeleton } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { SHOP_QUERY_KEYS } from "@shop/checkout/lib/after-purchase";
import { CURRENCY, formatAmount } from "@shop/checkout/lib/currency";
import { EnsureQueryClient, useShopServices } from "../checkout/services";
import {
  CARD_CLOSED,
  cancelCreditOrder,
  cardPurchasesOf,
  cardRefusal,
  creditOrderPill,
  fetchUserCreditOrders,
  resumeCreditOrder,
  type CreditOrder,
} from "@shop/credits/credits";
import { useBalance, useCreditPacks } from "./hooks";
import { isIapMode } from "@dcl/one-ui/apps/shop/iap";
import { packBonus, recommendedPackId, type CreditPack } from "@shop/credits/packs";
import { createPackCheckout, pollCreditGrant } from "@dcl/one-ui/apps/shop/credits/payments";
import { clearTopUpHandoffs, keepHandoffsOf, takeTopUpReturn } from "./returns";
import { bundledArtFor, grantedPackArt } from "./packArt";
import checkCircle from "./assets/check-circle.svg?url";
import loaderLogo from "./assets/loader-logo.svg?url";
import accessibility from "../ShopAccessibility.module.css";
import "./creditspage.css";

type Phase = "select" | "redirecting" | "processing" | "success" | "pending" | "unconfirmed" | "error";

const FAQ: { q: string; a: string }[] = [
  {
    q: "What are Credits?",
    a: "Credits are Decentraland\u2019s in-app currency for purchasing new Wearables and Emotes in the Shop.\nBuy a Credit pack, then use your balance to collect creator-made items and build a look that\u2019s uniquely yours.",
  },
  {
    q: "What can I buy with Credits?",
    a: "Credits can be used to purchase new Wearables, Emotes and NAMEs in the Decentraland Shop.\nLAND, estates, rentals and secondary-market items are paid in MANA.",
  },
  {
    q: "Where can I buy Credits?",
    a: "You can buy Credit packs right here on this page, up above. Credits are also available to purchase in-world and on mobile.\nFor the best pricing, we recommend purchasing through desktop or web. Mobile pricing may differ due to mobile platform fees.",
  },
  {
    q: "Where can I use my Credits?",
    a: "Credits are tied to your Decentraland account, not the device where you purchased them.\nBuy Credits on desktop or web and use them everywhere, including mobile.",
  },
  { q: "Do Credits expire?", a: "No. Credits do not expire and will remain in your account until you use them." },
  {
    q: "Can Credits be transferred or exchanged for cash?",
    a: "No. Credits are tied to your account and cannot be transferred to another account, withdrawn, or exchanged for cash.",
  },
];

function friendly(e: unknown): string {
  const err = e as { name?: string; message?: string; status?: number } | null;
  if (err?.name === "AbortError") return "You cancelled the request.";
  const refused = cardRefusal(e);
  if (refused) return CARD_CLOSED[refused];
  if (err?.status === 401 || /sign in/i.test(err?.message ?? "")) return "Sign in again to get Credits.";
  return "Something went wrong. You were not charged unless you finished paying; if you did, your Credits arrive on their own.";
}

/** A pack as the design system's Credits card. Its picture gives way to the bundled one when the node's fails to load. */
function Pack({ pack, index, group, picked, bonus, recommended, onPick, onBuy }: { pack: CreditPack; index: number; group: string; picked: boolean; bonus: ReturnType<typeof packBonus>; recommended: boolean; onPick(id: string): void; onBuy(pack: CreditPack): void }) {
  const [failed, setFailed] = useState(false);
  const amount = pack.credits.toLocaleString("en-US");
  return (
    <div
      className="shop-credits__pack"
      data-testid="pack"
      data-best={recommended || undefined}
      onErrorCapture={() => setFailed(true)}
      // A press anywhere on the card buys it, as its price button does. The card's radio only picks it, so the arrow keys
      // can go from one pack to the next.
      onClick={(event) => {
        if (!(event.target as Element).closest("button, input")) onBuy(pack);
      }}
    >
      <CreditsCard
        size="lg"
        name={group}
        value={pack.id}
        selected={picked}
        onSelect={onPick}
        amount={amount}
        creditsLabel={CURRENCY.name}
        price={`$${pack.usd.toFixed(2)}`}
        recommendedLabel={recommended ? "Recommended" : undefined}
        image={{ src: failed ? bundledArtFor(pack, index) : (pack.artUrl ?? bundledArtFor(pack, index)) }}
        action={{ kind: "button", label: `Buy ${formatAmount(pack.credits)}${bonus ? `, ${bonus.bonus} more than ${bonus.baseline} at the entry rate` : ""}`, onClick: () => onBuy(pack) }}
      />
    </div>
  );
}

function PackGrid({ packs, loading, onSelect }: { packs: CreditPack[]; loading: boolean; onSelect(pack: CreditPack): void }) {
  const group = useId();
  const [picked, setPicked] = useState<string | null>(null);
  if (loading) {
    return (
      <div className="shop-credits__grid" role="status" aria-label={`Loading ${CURRENCY.name} packs\u2026`}>
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="shop-credits__skeleton" tone="overlay" data-testid="pack-skeleton" />
        ))}
      </div>
    );
  }
  const recommended = recommendedPackId(packs);
  return (
    <div className="shop-credits__grid" role="group" aria-label={`${CURRENCY.name} packs`}>
      {packs.map((pack, i) => (
        <Pack key={pack.id} pack={pack} index={i} group={group} picked={picked === pack.id} bonus={packBonus(pack, packs)} recommended={pack.id === recommended} onPick={setPicked} onBuy={onSelect} />
      ))}
    </div>
  );
}

/** The questions, each opening under its own line, as the design draws them: a chevron, the question and a rule. */
function Faq({ entries }: { entries: { q: string; a: string }[] }) {
  const titleId = useId();
  return (
    <section className="shop-credits-faq" data-testid="faq" aria-labelledby={titleId}>
      <h2 id={titleId} className="shop-credits-faq__title" data-testid="faq-title">
        Learn More About {CURRENCY.name}
      </h2>
      {entries.map((entry) => (
        <details key={entry.q} className="shop-credits-faq__item" data-testid="faq-item">
          <summary className="shop-credits-faq__question" data-testid="faq-question">
            <GeneralRightArrow size={16} aria-hidden="true" className="shop-credits-faq__chevron" />
            {entry.q}
          </summary>
          <div className="shop-credits-faq__answer" data-testid="faq-answer">
            {entry.a
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean)
              .map((line) => (
                <p key={line}>
                  <ShopManaLine network="ethereum">{line}</ShopManaLine>
                </p>
              ))}
          </div>
        </details>
      ))}
    </section>
  );
}

function RecentOrders({ address }: { address: string }) {
  const { client, openExternal } = useShopServices();
  const qc = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const [resuming, setResuming] = useState<string | null>(null);
  const { data } = useQuery({
    queryKey: [SHOP_QUERY_KEYS.creditOrders, address, "recent"],
    queryFn: () => fetchUserCreditOrders(address, { first: 5 }, client),
    staleTime: 30_000,
  });
  const orders = (data?.items ?? []).filter((o) => o.status !== "abandoned");
  if (orders.length === 0) return null;

  async function resume(order: CreditOrder) {
    setResuming(order.id);
    setNotice(null);
    // An older order finishes nothing a later purchase left behind, only what its own top-up left: Buy now's at the price
    // the buyer confirmed, the cart's waiting for a press.
    keepHandoffsOf(order.id);
    const result = await resumeCreditOrder(order.id, client);
    setResuming(null);
    if (result.kind === "url" && /^https:\/\/([a-z0-9-]+\.)*stripe\.com\//i.test(result.url)) {
      openExternal(result.url);
      return;
    }
    if (result.kind === "paid") setNotice("That order is already paid: its Credits are on the way.");
    else if (result.kind === "expired") setNotice("That checkout has expired. Choose a pack to start a new one.");
    else setNotice("We couldn't reopen that checkout right now. It may still be payable; try again in a moment.");
    void qc.invalidateQueries({ queryKey: [SHOP_QUERY_KEYS.creditOrders] });
  }

  return (
    <section className="shop-credits__orders" aria-labelledby="shop-credits-orders">
      <h2 id="shop-credits-orders">Recent Credit purchases</h2>
      {notice ? <p role="status">{notice}</p> : null}
      <ul>
        {orders.map((o) => {
          const pill = creditOrderPill(o.status);
          return (
            <li key={o.id} data-testid="credit-order">
              <span>{new Date(o.createdAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}</span>
              <span>{formatAmount(o.credits)}</span>
              <span className="shop-credits__pill" data-status={pill}>
                {pill === "SETTLED" ? "Completed" : pill === "FAILED" ? "Failed" : pill === "UNFINISHED" ? "Not paid yet" : "Processing"}
              </span>
              {o.status === "initiated" ? (
                <Button size="sm" variant="secondary" onClick={() => void resume(o)} disabled={resuming === o.id} data-testid="resume-order">
                  {resuming === o.id ? "Opening…" : "Continue"}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      <Link to="/shop/activity" className="shop-credits__link">
        All activity
      </Link>
    </section>
  );
}

function CreditsScreen() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const services = useShopServices();
  const wallet = useShopWallet();
  const account = wallet.account;
  const qc = useQueryClient();
  const { packs, isLoading } = useCreditPacks();
  // The node's card switch (`cardPurchases` on the wallet's balance read). Signed out, the packs show and a pick
  // asks for sign-in; a balance that can't be read leaves the node's own refusal to say so.
  const balance = useBalance(account);
  const card = !account || balance.isError ? "open" : cardPurchasesOf(balance.data);
  const [phase, setPhase] = useState<Phase>("select");
  const [granted, setGranted] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [canceledNote, setCanceledNote] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const handled = useRef(false);
  // Each pack bought here is the buyer's confirmation (`@shop/model/review`), ended when the page goes.
  const packCheckouts = useReviewAttempts();
  const faqRef = useRef<HTMLDivElement>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const clearReturnParams = useCallback(() => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("order");
        next.delete("canceled");
        return next;
      },
      { replace: true },
    );
  }, [setParams]);

  const pollForGrant = useCallback(
    async (orderId: string) => {
      setPhase("processing");
      const ac = new AbortController();
      abortRef.current = ac;
      try {
        const result = await pollCreditGrant(orderId, { signal: ac.signal, packs }, services.client);
        void qc.invalidateQueries({ queryKey: [SHOP_QUERY_KEYS.balance] });
        void qc.invalidateQueries({ queryKey: [SHOP_QUERY_KEYS.creditOrders] });
        if (result.status === "credited") {
          const credits = result.creditsGranted ?? 0;
          setGranted(credits > 0 ? credits : null);
          // Only a hand-off this order's top-up left: the page it returns to learns which order it was.
          const back = takeTopUpReturn(Date.now(), orderId);
          if (back) {
            // A continued order comes back without paying: the buyer confirms again what is there now.
            navigate(back.path, { state: { ...(back.confirmAgain ? {} : { resumeCheckout: true }), topUpOrder: orderId, ...(credits > 0 ? { creditsAdded: credits, ...(account ? { creditsFor: account.toLowerCase() } : {}) } : {}) } });
            return;
          }
          setPhase("success");
        } else if (result.status === "abandoned" || result.status === "initiated") {
          clearTopUpHandoffs();
          setCanceledNote(true);
          setPhase("select");
        } else if (result.status === "failed") {
          clearTopUpHandoffs();
          setError("We couldn't add your Credits. If you were charged, the payment is refunded.");
          setPhase("error");
        } else if (result.status === "missing") {
          // Never a "your payment went through" for an order this account has no record of. The node answers so for an
          // order another account paid for too, so the copy speaks for this account and points to the other.
          clearTopUpHandoffs();
          setError("We couldn't find that Credits purchase for this account. If you paid with another account, sign in with it to see your Credits.");
          setPhase("error");
        } else {
          clearTopUpHandoffs();
          setPhase(result.status === "pending" ? "pending" : "unconfirmed");
        }
      } catch (e) {
        clearTopUpHandoffs();
        setError(friendly(e));
        setPhase("error");
      }
    },
    [packs, services.client, qc, navigate, account],
  );

  useEffect(() => {
    if (handled.current || wallet.resolving) return;
    const orderId = params.get("order");
    const canceled = params.get("canceled") != null;
    if (canceled) {
      handled.current = true;
      if (orderId && account) void cancelCreditOrder(orderId, services.client);
      clearTopUpHandoffs();
      clearReturnParams();
      setCanceledNote(true);
      setPhase("select");
      return;
    }
    if (!orderId) return;
    handled.current = true;
    clearReturnParams();
    if (!account) {
      setError(`Your payment went through, but you're signed out. Sign in again with the same account to see your ${CURRENCY.name}.`);
      setPhase("error");
      return;
    }
    void pollForGrant(orderId);
  }, [params, account, wallet.resolving, services.client, clearReturnParams, pollForGrant]);

  async function startCheckout(pack: CreditPack) {
    if (!account) {
      wallet.host?.onSignIn?.();
      return;
    }
    setError(null);
    setCanceledNote(false);
    // A top-up started here finishes nothing elsewhere: one an earlier purchase left behind is not this one's.
    clearTopUpHandoffs();
    setPhase("redirecting");
    try {
      const session = await createPackCheckout(pack.id, packCheckouts.begin(), services.client);
      if (session.url) {
        services.openExternal(session.url);
        return;
      }
      void pollForGrant(session.orderId);
    } catch (e) {
      setError(friendly(e));
      setPhase("error");
    }
  }

  function reset() {
    abortRef.current?.abort();
    setPhase("select");
    setGranted(null);
    setError(null);
    setCanceledNote(false);
  }

  function scrollToFaq() {
    const el = faqRef.current;
    if (!el) return;
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView?.({ behavior: reduced ? "auto" : "smooth", block: "center" });
    el.focus({ preventScroll: true });
  }

  if (isIapMode()) {
    return (
      <main className="shop-credits" aria-labelledby="shop-credits-title">
        <section className="shop-credits__hero">
          <header className="shop-credits__head">
            <h1 id="shop-credits-title" className="shop-credits__title">
              {CURRENCY.name}
            </h1>
            <p className="shop-credits__sub">Get Credits in the Decentraland app. Your balance works everywhere in the Shop.</p>
          </header>
        </section>
      </main>
    );
  }

  return (
    <main className="shop-credits" aria-labelledby="shop-credits-title">
      {phase === "select" || phase === "redirecting" ? (
        <>
          <section className="shop-credits__hero" data-testid="credits-hero">
            <div className="shop-credits__panel">
              <div className="shop-credits__inner" data-hidden={phase === "redirecting" || undefined}>
                <header className="shop-credits__head">
                  <h1 id="shop-credits-title" className="shop-credits__title">
                    Stock up on {CURRENCY.name}
                  </h1>
                  <div className="shop-credits__subrow">
                    <p className="shop-credits__sub">
                      Choose a Credit pack, then shop creator-made Wearables and Emotes to build a look that’s uniquely yours.
                    </p>
                    <Button variant="inline" className="shop-credits__learn" onClick={scrollToFaq} data-testid="credits-learn-more">
                      Learn more
                    </Button>
                  </div>
                </header>

                {canceledNote ? (
                  <p className="shop-credits__note" role="status">
                    Payment canceled — no charge was made. Pick a pack whenever you’re ready.
                  </p>
                ) : null}

                {card === undefined || card === "open" ? (
                  <PackGrid packs={packs} loading={isLoading || card === undefined} onSelect={(p) => void startCheckout(p)} />
                ) : (
                  <p className="shop-credits__note" role="status" data-testid="credits-card-closed" data-card={card}>
                    {CARD_CLOSED[card]}
                  </p>
                )}
              </div>

              {phase === "redirecting" ? (
                <div className="shop-credits__redirect" role="status" aria-live="polite">
                  <img className="shop-credits__logo" data-size="lg" src={loaderLogo} alt="" width={72} height={72} />
                  <p>Redirecting to secure checkout…</p>
                </div>
              ) : null}
            </div>
          </section>

          {account ? <RecentOrders address={account} /> : null}

          <div className="shop-credits__faq" ref={faqRef} tabIndex={-1} data-testid="credits-faq">
            <Faq entries={FAQ} />
          </div>
        </>
      ) : null}

      {phase === "processing" ? (
        <section className="shop-credits__processing" role="status" aria-live="polite" data-testid="credits-processing">
          <img className="shop-credits__logo" src={loaderLogo} alt="" width={61} height={61} />
          <div className="shop-credits__processing-body">
            <p className="shop-credits__processing-title">
              <strong>Completing purchase</strong>…
            </p>
            <ProgressBar indeterminate className="shop-credits__progress" aria-label="Completing purchase" />
          </div>
        </section>
      ) : null}

      {phase === "success" ? (
        <section className="shop-credits__outcome">
          <div className="shop-credits__success" data-testid="credits-success">
            {/* The only live region: it says the amount too, which is drawn below for the eye. */}
            <Alert tone="success" size="lg" icon={<img src={checkCircle} alt="" width={44} height={44} />}>
              <strong>Your purchase was successful!</strong>
              {granted != null ? (
                <span className={accessibility.visuallyHidden}>
                  {" "}
                  {granted.toLocaleString("en-US")} {CURRENCY.name} added to your account.
                </span>
              ) : null}{" "}
              You can find your {CURRENCY.name} in your balance.
            </Alert>
            {granted != null ? (
              <div className="shop-credits__granted" aria-hidden="true">
                <span className="shop-credits__granted-art">
                  <ShopCreditsCardArt plain image={grantedPackArt(granted, packs)} />
                </span>
                <ShopCreditMark size={25} className="shop-credits__granted-mark" />
                <p>
                  <strong>
                    {granted.toLocaleString("en-US")} {CURRENCY.name}
                  </strong>{" "}
                  <span>Added to your account</span>
                </p>
              </div>
            ) : null}
            <div className="shop-credits__actions">
              <Button variant="secondary" size="xl" onClick={reset}>
                Buy more {CURRENCY.name}
              </Button>
              <Button size="xl" onClick={() => navigate("/shop/items")}>
                Start shopping
              </Button>
            </div>
          </div>
        </section>
      ) : null}

      {phase === "pending" || phase === "unconfirmed" ? (
        <section className="shop-credits__outcome">
          <EmptyState
            appearance="shop"
            titleAs="p"
            role="status"
            aria-live="polite"
            data-testid="credits-pending"
            icon={phase === "pending" ? <img src={checkCircle} alt="" width={64} height={64} /> : undefined}
            title={phase === "pending" ? `Your ${CURRENCY.name} are on the way!` : "Payment confirmation unavailable"}
            subtitle={
              phase === "pending"
                ? "Your payment went through. Your balance will update automatically once the Credits are added."
                : "We couldn’t confirm your payment yet. Check your recent purchases before trying again."
            }
          />
          <div className="shop-credits__outcome-actions">
            <Button variant="secondary" size="lg" onClick={() => navigate("/shop/items")}>
              Go shopping
            </Button>
            <Button size="lg" onClick={reset}>
              Got it
            </Button>
          </div>
        </section>
      ) : null}

      {phase === "error" ? (
        <section className="shop-credits__outcome">
          <EmptyState
            appearance="shop"
            titleAs="p"
            role="alert"
            data-testid="credits-error"
            title="Something went wrong"
            subtitle={error ?? undefined}
          />
          <div className="shop-credits__outcome-actions">
            <Button size="lg" onClick={reset}>
              Try again
            </Button>
          </div>
        </section>
      ) : null}
    </main>
  );
}

export default function CreditsPage() {
  return (
    <EnsureQueryClient>
      <CreditsScreen />
    </EnsureQueryClient>
  );
}
