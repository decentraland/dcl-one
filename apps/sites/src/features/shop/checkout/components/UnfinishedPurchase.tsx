// The cart's notice of a purchase that isn't over: what became of each payment left, with its transaction, and the way on.
import { Alert, Button, type AlertTone } from "@dcl/one-ui";
import type { GroupResult } from "@dcl/one-ui/apps/shop/checkout/purchase/executor";
import { groupInFlight } from "@shop/cart/machine";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import type { CartLine, GroupProgress } from "@shop/model/purchase";
import { unanswered, UNANSWERED_TEXT } from "../unanswered";

/**
 * What the notice says of a payment that isn't done, and how serious that is: it failed (`error`), it has no answer or
 * waits for the buyer (`warning`), or there is nothing to do but wait (`info`).
 */
export function paymentState(
  payment: GroupProgress,
  result: GroupResult | undefined,
  { othersInFlight, canSendAgain, managed }: { othersInFlight: boolean; canSendAgain: boolean; managed: boolean },
): { text: string; tone: Extract<AlertTone, "error" | "warning" | "info"> } {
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
      return { text: "The reservation expired before it was used. Nothing was charged.", tone: "error" };
    case "failed":
      return { text: payment.failure?.message ?? (result?.status === "failed" ? result.failure.message : "Failed"), tone: "error" };
    default:
      // Never sent. While another payment of the checkout is in flight it is held (executor runGroups).
      return othersInFlight ? { text: "Waiting for another payment in this checkout to be confirmed.", tone: "info" } : { text: "Not paid yet.", tone: "warning" };
  }
}

const TONES = ["error", "warning", "info"] as const;

/** What a payment buys, in a few words; its items may have been taken out of the cart since. */
function itemsOf(payment: GroupProgress, names: Map<string, string>): string {
  const known = payment.lineIds.flatMap((id) => names.get(id) ?? []);
  if (known.length === 0) return "An item you removed";
  return known.length > 2 ? `${known[0]} and ${known.length - 1} more` : known.join(" and ");
}

function TransactionLink({ payment }: { payment: GroupProgress }) {
  const href = payment.txHash ? explorerTxUrl(payment.key.chainId, payment.txHash) : null;
  return href ? (
    <>
      {" "}
      <a href={href} target="_blank" rel="noopener noreferrer">
        View transaction
      </a>
    </>
  ) : null;
}

export default function UnfinishedPurchase({ titleId, payments, results, lines, canSendAgain, managed, canResume, signedIn, onCheckAgain, onResume, onStartOver }: {
  /** On the title, which is also why the cart can't be paid meanwhile. */
  titleId: string;
  /** Every payment of the checkout, done or not. */
  payments: GroupProgress[];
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
  const names = new Map(lines.map((l) => [l.id, l.display.name]));
  const left = payments
    .filter((p) => p.status !== "confirmed")
    .map((payment) => ({ payment, state: paymentState(payment, results[payment.keyId], { othersInFlight: inFlight, canSendAgain, managed }) }));
  const done = payments.filter((p) => p.status === "confirmed");
  return (
    <Alert
      tone={TONES.find((tone) => left.some((l) => l.state.tone === tone))}
      // The purchase window says a failure aloud as it happens.
      role="status"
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
          {left.map(({ payment, state }) => (
            <span key={payment.keyId} role="listitem">
              {itemsOf(payment, names)}: {state.text}
              <TransactionLink payment={payment} />
            </span>
          ))}
          {/* Their items left the cart as they were confirmed. */}
          {done.length > 0 ? (
            <span role="listitem">
              {done.length > 1 ? "Other payments" : "Another payment"} went through and won't be charged again.
              {done.map((payment) => (
                <TransactionLink key={payment.keyId} payment={payment} />
              ))}
            </span>
          ) : null}
        </span>
      ) : (
        left.map(({ payment, state }) => (
          <span key={payment.keyId}>
            {state.text}
            <TransactionLink payment={payment} />
          </span>
        ))
      )}
    </Alert>
  );
}
