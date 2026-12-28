// from: shop@94584a5c:app/src/components/CartCheckoutModal/CartCheckoutModal.tsx (processing stages,
//       the signature counter, the held-credits failure), app/src/pages/Cart.tsx (partial purchases)
// The explicit confirmation groups: one per payment method, chain and settlement contract, each with
// what it pays, and during and after checkout its own progress (reserving, waiting for the network,
// confirmed, failed with the reason). Different chains cannot promise an atomic basket, so a group is
// never reported as done because another one was.

import { Alert, ShopCreditsAmount, ShopManaAmount, type AlertTone } from "@dcl/one-ui";
import type { CartGroup } from "@shop/cart/partition";
import { chainLabel } from "@shop/model/chain";
import { creditsFloor } from "@shop/model/money";
import type { CartLine, GroupProgress } from "@shop/model/purchase";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { contractAt } from "@dcl/one-ui/apps/shop/checkout/chain/contracts";
import type { GroupResult } from "@dcl/one-ui/apps/shop/checkout/purchase/executor";
import { unanswered, UNANSWERED_TEXT } from "../unanswered";
import "./checkoutgroups.css";

type Row = Pick<CartGroup, "keyId" | "key" | "lineIds"> & { total: CartGroup["total"] | null };

function venue(group: Row): string {
  const known = contractAt(group.key.chainId, group.key.contract)?.label;
  const call = group.key.call.kind;
  if (call === "storeBuy") return "Collection store";
  if (known?.startsWith("OffChainMarketplace") || call === "accept" || call === "acceptWithCoupon") return call === "acceptWithCoupon" ? "Marketplace, on sale" : "Marketplace";
  return known ?? "Contract";
}

type Tone = "idle" | "busy" | "done" | "failed" | "wait" | "held";

function statusText(group: Row, progress: GroupProgress | undefined, result: GroupResult | undefined, walletNeeded: boolean, othersInFlight: boolean, running: boolean, canSendAgain: boolean): { text: string; tone: Tone } {
  if (walletNeeded && (!progress || progress.status === "idle")) return { text: `Needs MANA on ${chainLabel(group.key.chainId)}`, tone: "wait" };
  if (!progress) return { text: "Ready to confirm", tone: "idle" };
  const wait = (progress.status === "submitted" || progress.status === "pending") && result?.status === "pending" ? result.wait : undefined;
  const lost = running ? null : unanswered(progress, canSendAgain);
  if (lost) return { text: wait ? `${UNANSWERED_TEXT[lost]} ${wait}` : UNANSWERED_TEXT[lost], tone: "wait" };
  if (wait) return { text: `Payment unconfirmed. Check your wallet before retrying. ${wait}`, tone: "wait" };
  switch (progress.status) {
    case "idle":
      // Held while another group of the checkout is in flight (executor runGroups), read from the live progress.
      if (othersInFlight) return { text: "Waiting for another payment in this checkout to be confirmed.", tone: "held" };
      return { text: "Ready to confirm", tone: "idle" };
    case "authorizing":
      return { text: group.key.method === "credits" ? "Reserving your Credits…" : "Preparing the MANA payment…", tone: "busy" };
    case "submitted":
      return { text: progress.txHash ? "Sent. Waiting for the network…" : progress.payment ? "Sent. Waiting for an answer…" : "Sent. Confirm in your wallet if it asks…", tone: "busy" };
    case "pending":
      return { text: "Waiting for the network to confirm it. This can take a few minutes.", tone: "busy" };
    case "confirmed":
      return { text: "Done", tone: "done" };
    case "expired":
      return { text: "The reservation expired before it was used. Nothing was charged.", tone: "failed" };
    case "failed":
      return { text: progress.failure?.message ?? (result?.status === "failed" ? result.failure.message : "Failed"), tone: "failed" };
  }
}

/** The states drawn as a notice. A payment held behind another only has to wait: nothing is wrong with it. */
const NOTICE: Partial<Record<Tone, AlertTone>> = { failed: "error", wait: "warning", held: "info" };

export type CheckoutGroupsProps = {
  groups: CartGroup[];
  lines: CartLine[];
  progress: GroupProgress[];
  results: Record<string, GroupResult>;
  walletNeededKeys: string[];
  /** A purchase or a check is under way: a payment with no answer yet may still get one. */
  running: boolean;
  /** Whether this browser may send an unanswered payment again (it has Web Locks). */
  canSendAgain: boolean;
};

export default function CheckoutGroups({ groups, lines, progress, results, walletNeededKeys, running, canSendAgain }: CheckoutGroupsProps) {
  const names = new Map(lines.map((l) => [l.id, l.display.name]));
  const shown: Row[] = groups.map((g) => ({ keyId: g.keyId, key: g.key, lineIds: g.lineIds, total: g.total }));
  for (const p of progress) if (!shown.some((g) => g.keyId === p.keyId)) shown.push({ keyId: p.keyId, key: p.key, lineIds: p.lineIds, total: null });
  if (shown.length === 0) return null;
  const inFlight = progress.some((p) => p.status === "submitted" || p.status === "pending");

  return (
    <ol className="shop-groups" aria-label="Payments in this checkout">
      {shown.map((group, i) => {
        const p = progress.find((x) => x.keyId === group.keyId);
        const status = statusText(group, p, results[group.keyId], walletNeededKeys.includes(group.keyId), inFlight, running, canSendAgain);
        const notice = NOTICE[status.tone];
        const tx = p?.txHash ? explorerTxUrl(group.key.chainId, p.txHash) : null;
        const txLink = tx ? (
          <a href={tx} target="_blank" rel="noopener noreferrer">
            View transaction
          </a>
        ) : null;
        const total = group.total;
        return (
          <li key={group.keyId} className="shop-group" data-method={group.key.method} data-tone={status.tone} data-testid="checkout-group">
            <div className="shop-group__head">
              <span className="shop-group__title">
                {shown.length > 1 ? `${i + 1}. ` : ""}
                {group.key.method === "credits" ? "Pay with Credits" : `Pay with MANA on ${chainLabel(group.key.chainId)}`}
              </span>
              {total ? (
                total.method === "credits" ? (
                  <ShopCreditsAmount credits={creditsFloor(total.charged)} />
                ) : (
                  <ShopManaAmount wei={total.amount} chainId={group.key.chainId} />
                )
              ) : null}
            </div>
            <p className="shop-group__via">
              {venue(group)} · {group.lineIds.map((id) => names.get(id) ?? "Item").join(", ")}
              {total?.method === "credits" && total.quoted > 0 && total.quoted !== total.charged ? " · charged in whole Credits" : ""}
            </p>
            {notice ? (
              <Alert tone={notice} className="shop-group__status" action={txLink}>
                {status.text}
              </Alert>
            ) : (
              <p className="shop-group__status" role="status">
                {status.text} {txLink}
              </p>
            )}
          </li>
        );
      })}
    </ol>
  );
}
