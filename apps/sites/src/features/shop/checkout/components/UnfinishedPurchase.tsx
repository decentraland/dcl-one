// The cart's notice of a purchase that isn't over: what became of each payment left, what Resume pays for it, and the way on.
import { Fragment, useState } from "react";
import { Alert, Button, ShopManaText, type AlertTone } from "@dcl/one-ui";
import type { GroupResult } from "@dcl/one-ui/apps/shop/checkout/purchase/executor";
import { groupInFlight } from "@shop/cart/machine";
import { lineUnits, type CartGroup } from "@shop/cart/partition";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { chainLabel, isPolygon } from "@shop/model/chain";
import { creditsFloor, formatMana } from "@shop/model/money";
import type { CartLine, GroupProgress } from "@shop/model/purchase";
import { unanswered, UNANSWERED_TEXT } from "../unanswered";

/**
 * What became of a payment that isn't done, null when it was never sent, and how serious that is: it failed (`error`), it
 * has no answer or waits for the buyer (`warning`), or there is nothing to do but wait (`info`).
 */
export function paymentState(
  payment: GroupProgress,
  result: GroupResult | undefined,
  { othersInFlight, canSendAgain, managed }: { othersInFlight: boolean; canSendAgain: boolean; managed: boolean },
): { text: string | null; tone: Extract<AlertTone, "error" | "warning" | "info"> } {
  const wait = groupInFlight(payment) && result?.status === "pending" ? result.wait : undefined;
  const lost = unanswered(payment, canSendAgain);
  if (lost) return { text: wait ? `${UNANSWERED_TEXT[lost]} ${wait}` : UNANSWERED_TEXT[lost], tone: "warning" };
  if (wait) return { text: `Payment unconfirmed. Check ${managed ? "My Items" : "your wallet"} before retrying. ${wait}`, tone: "warning" };
  switch (payment.status) {
    case "submitted":
      return { text: payment.txHash ? "Sent. Waiting for the network…" : payment.payment || managed ? "Sent. Waiting for an answer…" : "Sent. Confirm in your wallet if it asks…", tone: "info" };
    case "pending":
      return { text: "Waiting for the network to confirm it. This can take a few minutes.", tone: "info" };
    case "expired":
      // Once nothing is in flight, the notice adds that it is not paid yet.
      return { text: `The reservation expired before it was used.${othersInFlight ? " Nothing was charged." : ""}`, tone: "error" };
    case "failed":
      return { text: payment.failure?.message ?? (result?.status === "failed" ? result.failure.message : "Failed"), tone: "error" };
    default:
      // Never sent. While another payment of the checkout is in flight it is held (executor runGroups).
      return othersInFlight ? { text: "Waiting for another payment in this checkout to be confirmed.", tone: "info" } : { text: null, tone: "warning" };
  }
}

const TONES = ["error", "warning", "info"] as const;

/** What a payment buys, in a few words; null when all its items were taken out of the cart since. */
function itemsOf(payment: GroupProgress, names: Map<string, string>): string | null {
  const known = payment.lineIds.flatMap((id) => names.get(id) ?? []);
  if (known.length === 0) return null;
  return known.length > 2 ? `${known[0]} and ${known.length - 1} more` : known.join(" and ");
}

/**
 * What Resume pays: the payment as the checkout keeps it, whatever way to pay its items have in the cart now. Without
 * `priced`, its price can't be told.
 */
function NotPaidYet({ payment, items, priced }: { payment: GroupProgress; items: string | null; priced: CartGroup | undefined }) {
  const { method, chainId } = payment.key;
  const total = priced?.total;
  const what = items ?? "an item you removed";
  if (method === "credits") {
    const credits = total?.method === "credits" ? creditsFloor(total.charged) : null;
    return <>Not paid yet: {credits === null ? `${what}, to be paid in Credits` : `${what} for ${credits} ${credits === 1 ? "Credit" : "Credits"}`}.</>;
  }
  const network = isPolygon(chainId) ? "polygon" : "ethereum";
  return (
    <>
      Not paid yet: {what}
      {total?.method === "mana" ? " for " : ", to be paid in "}
      <ShopManaText network={network} amount={total?.method === "mana" ? formatMana(total.amount, { group: true }) : undefined} /> on {chainLabel(chainId)}.
    </>
  );
}

export default function UnfinishedPurchase({ titleId, payments, unpaid, results, lines, canSendAgain, managed, canResume, signedIn, onCheckAgain, onResume, onStartOver }: {
  /** On the title, which is also why the cart can't be paid meanwhile. */
  titleId: string;
  /** Every payment of the checkout, done or not. */
  payments: GroupProgress[];
  /** The ones not sent yet, priced as Resume charges them. One whose price can't be told isn't here. */
  unpaid: CartGroup[];
  results: Record<string, GroupResult>;
  lines: CartLine[];
  /** Whether this browser may send an unanswered payment again (it has Web Locks). */
  canSendAgain: boolean;
  /** An email account: it has no wallet of its own to open. */
  managed: boolean;
  canResume: boolean;
  signedIn: boolean;
  onCheckAgain(): void;
  onResume(): void;
  onStartOver(): void;
}) {
  const inFlight = payments.some(groupInFlight);
  const names = new Map(lines.map((l) => [l.id, lineUnits(l) > 1 ? `${l.display.name} × ${lineUnits(l)}` : l.display.name]));
  const left = payments
    .filter((p) => p.status !== "confirmed")
    .map((payment) => ({ payment, state: paymentState(payment, results[payment.keyId], { othersInFlight: inFlight, canSendAgain, managed }) }));
  const [waited, setWaited] = useState(inFlight);
  if (inFlight && !waited) setWaited(true);
  const done = payments.filter((p) => p.status === "confirmed");
  const links = [...left.map((l) => l.payment), ...done].flatMap((p) => {
    const href = p.txHash ? explorerTxUrl(p.key.chainId, p.txHash) : null;
    return href ? [{ keyId: p.keyId, href }] : [];
  });
  /** Its transaction; numbered beside another's, so that each link says which one it opens. */
  const transaction = ({ keyId }: GroupProgress) => {
    const at = links.findIndex((l) => l.keyId === keyId);
    return at < 0 ? null : (
      <Fragment key={keyId}>
        {" "}
        <a href={links[at]!.href} target="_blank" rel="noopener noreferrer">
          {links.length > 1 ? `View transaction ${at + 1}` : "View transaction"}
        </a>
      </Fragment>
    );
  };
  const became = ({ payment, state }: (typeof left)[number], named: boolean) => {
    const items = itemsOf(payment, names);
    return (
      <>
        {inFlight && named ? `${items ?? "An item you removed"}: ` : null}
        {state.text}
        {inFlight ? null : (
          <>
            {state.text === null ? null : " "}
            <NotPaidYet payment={payment} items={items} priced={unpaid.find((g) => g.keyId === payment.keyId)} />
          </>
        )}
        {transaction(payment)}
      </>
    );
  };
  return (
    <Alert
      tone={TONES.find((tone) => left.some((l) => l.state.tone === tone))}
      // The purchase window says a failure aloud as it happens, except of a payment that was only waited for here.
      role={waited && !inFlight && left.some((l) => l.state.tone === "error") ? "alert" : "status"}
      data-testid="cart-unfinished"
      title={<span id={titleId}>{inFlight ? "A purchase from this cart is still being confirmed" : "A purchase from this cart didn't finish"}</span>}
      actions={
        <>
          <Button size="sm" onClick={inFlight ? onCheckAgain : onResume} disabled={!signedIn || (!inFlight && !canResume)} data-testid="resume-checkout">
            {inFlight ? "Check again" : "Resume"}
          </Button>
          {!inFlight ? (
            <Button size="sm" variant="outline" onClick={onStartOver}>
              Start over
            </Button>
          ) : null}
        </>
      }
    >
      {payments.length > 1 ? (
        // The Alert's message is a paragraph, which takes no list element.
        <span className="shop-cart__reasons shop-cart__payments" role="list" aria-label="Payments in this checkout">
          {left.map((one) => (
            <span key={one.payment.keyId} role="listitem">
              {became(one, true)}
            </span>
          ))}
          {/* Their items left the cart as they were confirmed. */}
          {done.length > 0 ? (
            <span role="listitem">
              {done.length > 1 ? "Other payments" : "Another payment"} went through and won't be charged again.
              {done.map(transaction)}
            </span>
          ) : null}
        </span>
      ) : (
        left.map((one) => <span key={one.payment.keyId}>{became(one, false)}</span>)
      )}
    </Alert>
  );
}
