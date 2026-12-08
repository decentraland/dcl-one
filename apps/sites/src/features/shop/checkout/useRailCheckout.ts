// from: shop@3a322cf9:app/src/pages/Cart.tsx (onPay: a rail's button pays the cart on that rail). dcl-one keeps a
// method per line, so a rail first moves the lines to it; the cart then re-prices on that method before anything
// is charged. A charge goes out on its own only for an amount the buyer saw on the button they pressed: otherwise
// the re-priced cart stays on screen, with its new total, for a second press.
import { useEffect, useState } from "react";

import { revalidationIdentity } from "@shop/cart/revalidate";
import type { CartPartition } from "@shop/cart/partition";
import type { CartLine } from "@shop/model/purchase";
import type { PaymentMethod } from "@shop/model/settlement";
import type { CartRail } from "@shop/checkout/lib/cart-rails";
import type { CheckoutView } from "./useCheckout";

export const REPRICED_NOTICE = "Your cart is now priced for this payment. Check the total, then pay.";

type Pending = {
  target: string;
  shown: { manaWei: bigint; chainId: number } | null;
};

export function partitionMana(partition: CartPartition | null, chainId: number): bigint {
  let sum = 0n;
  for (const g of partition?.groups ?? []) if (g.total.method === "mana" && g.key.chainId === chainId) sum += g.total.amount;
  return sum;
}

export function useRailCheckout(co: CheckoutView, buyable: readonly CartLine[], openTopUp: () => void) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState<{ text: string; pricedFor: string | null } | null>(null);

  const proceed = (charge: boolean) => {
    if (co.canConfirm) {
      if (charge) void co.confirm();
      else setNotice({ text: REPRICED_NOTICE, pricedFor: co.pricedFor });
    } else if (co.topUp && co.review.kind === "current") openTopUp();
  };

  useEffect(() => {
    if (!pending || co.running) return;
    if (co.review.kind === "outage" || revalidationIdentity(co.lines) !== pending.target) {
      setPending(null);
      return;
    }
    if (co.review.kind === "checking" || co.pricedFor !== pending.target) return;
    setPending(null);
    const shown = pending.shown;
    proceed(!!shown && partitionMana(co.partition, shown.chainId) === shown.manaWei);
  });

  const move = (target: (l: CartLine) => PaymentMethod | null, shown: Pending["shown"]) => {
    setNotice(null);
    // A press is the buyer's own checkout: a resume armed by an earlier sign-in must not run one beside it.
    co.holdAutoConfirm();
    const moving = buyable.filter((l) => l.method !== target(l));
    if (moving.length === 0) {
      proceed(true);
      return;
    }
    const ids = new Set(moving.map((l) => l.id));
    for (const l of moving) co.setMethod(l.id, target(l));
    setPending({ target: revalidationIdentity(co.lines.map((l) => (ids.has(l.id) ? { ...l, method: target(l) } : l))), shown });
  };

  return {
    paying: pending !== null,
    notice: notice && notice.pricedFor === co.pricedFor && notice.pricedFor === revalidationIdentity(co.lines) ? notice.text : null,
    pay(rail: CartRail) {
      const method = rail.method;
      move((l) => (l.method === null && co.views[l.id]?.primary === method ? null : method), rail.method === "mana" ? { manaWei: rail.manaWei, chainId: rail.chainId } : null);
    },
    fallback() {
      move(() => null, null);
    },
  };
}
