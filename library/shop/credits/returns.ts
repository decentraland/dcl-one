// from: shop@94584a5c:app/src/pages/GetCredits.tsx (clearResumeHandoffs), app/src/lib/resume-buy.ts,
//       app/src/lib/resume-name.ts, app/src/lib/cart-checkout.ts (RESUME_CART_KEY)
// The hand-off a purchase leaves when it sends the buyer to buy credits: where to come back to once the
// credits land. ONE entry, not one per surface: upstream's three independent keys could outlive an
// abandoned top-up and be claimed by an unrelated one, charging a basket the buyer had walked away from.
// Anything that ends a top-up without resuming (a cancel, an unpaid order, a failure, a grant still in
// flight) drops it.
//
// Buy now's top-up (upstream's RESUME_BUY_KEY) adds the record of what the buyer confirmed. The page it returns
// to, `<item>?buy=resume`, is a link anyone can make; the dialog finishes the purchase on its own only with this
// tab's record of the same account, item page and cart line, at that Credits price or less, AND for the pack order
// that top-up created: the credits page hands the order it credited to the page it returns to, so an abandoned
// Buy now top-up is never finished by another one. Any other top-up drops the record. Both records carry the attempt
// that wrote them, so a late failure of an older attempt never drops a newer one.

import type { CartStorage } from "../cart/storage";
import { RESUME_CART_KEY } from "../checkout/persistenceKeys";

const KEY = "dcl-shop-topup-return:v1";
const BUY_NOW_KEY = "dcl-shop-buynow-return:v1";
const MAX_AGE_MS = 2 * 60 * 60 * 1000;

/**
 * `orderId`: the pack order the top-up created; a return bound to one resumes only after that order. `confirmAgain`: continued later, it waits for the buyer's press.
 */
export type TopUpReturn = { path: string; at: number; attempt?: string; orderId?: string; confirmAgain?: true };

export type BuyNowReturn = {
  path: string;
  account: string;
  lineId: string;
  /** The Credits price the buyer confirmed: the purchase finishes on its own only at this price or less. */
  credits: number;
  attempt: string;
  /** The pack order the top-up created; without it the record never resumes. */
  orderId?: string;
  at: number;
};

export function createTopUpReturns(store: () => CartStorage | null) {
  function read<T>(key: string): T | null {
    try {
      const raw = store()?.getItem(key) ?? null;
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }

  /**
   * Remembers where to resume after the credits land (same-origin /shop paths only). A top-up without `attempt` replaces Buy now's record too.
   */
  function stashTopUpReturn(path: string, now: number = Date.now(), attempt?: string): void {
    if (!path.startsWith("/shop") || path.startsWith("//")) return;
    try {
      const s = store();
      if (!attempt) s?.removeItem(BUY_NOW_KEY);
      s?.setItem(KEY, JSON.stringify({ path, at: now, ...(attempt ? { attempt } : {}) }));
    } catch {
      // The purchase is still in the cart or on its page; the buyer returns by hand.
    }
  }

  /**
   * Reads and clears the hand-off for the order the credits page just credited; a return bound to another order is dropped.
   */
  function takeTopUpReturn(now: number = Date.now(), orderId?: string): TopUpReturn | null {
    const s = store();
    try {
      const raw = s?.getItem(KEY) ?? null;
      s?.removeItem(KEY);
      const parsed = raw ? (JSON.parse(raw) as TopUpReturn) : null;
      if (!parsed || typeof parsed.path !== "string" || !parsed.path.startsWith("/shop") || now - parsed.at > MAX_AGE_MS) return null;
      if (parsed.orderId && parsed.orderId !== orderId) {
        s?.removeItem(BUY_NOW_KEY);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  /**
   * Continuing an unpaid pack order keeps only that order's own hand-off, so its credits finish only what it was bought for.
   * The cart's hand-off is never paid automatically: the buyer comes back and confirms again.
   */
  function keepHandoffsOf(orderId: string): void {
    const s = store();
    try {
      const back = read<TopUpReturn>(KEY);
      if (!back || back.orderId !== orderId) s?.removeItem(KEY);
      else if (!back.attempt) s?.setItem(KEY, JSON.stringify({ ...back, confirmAgain: true }));
      s?.removeItem(RESUME_CART_KEY);
      if (read<BuyNowReturn>(BUY_NOW_KEY)?.orderId !== orderId) s?.removeItem(BUY_NOW_KEY);
    } catch {
      // Nothing was stored.
    }
  }

  /** Forget every pending resume: the top-up ended without one. */
  function clearTopUpHandoffs(): void {
    const s = store();
    try {
      s?.removeItem(KEY);
      s?.removeItem(RESUME_CART_KEY);
      s?.removeItem(BUY_NOW_KEY);
    } catch {
      // Nothing was stored.
    }
  }

  /**
   * Buy now leaves for the pack checkout, returning to `<path>?buy=resume` with the record of what was confirmed. Returns the attempt for `dropBuyNowTopUp`.
   */
  function stashBuyNowTopUp(r: { path: string; account: string; lineId: string; credits: number }, now: number = Date.now()): string {
    const attempt = `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    stashTopUpReturn(`${r.path}?buy=resume`, now, attempt);
    try {
      // The one hand-off, in this direction too: a cart top-up left behind must not pay the basket later.
      store()?.removeItem(RESUME_CART_KEY);
      const record: BuyNowReturn = { path: r.path.toLowerCase(), account: r.account.toLowerCase(), lineId: r.lineId, credits: r.credits, attempt, at: now };
      store()?.setItem(BUY_NOW_KEY, JSON.stringify(record));
    } catch {
      // The buyer comes back to the item and confirms again by hand.
    }
    return attempt;
  }

  /**
   * The pack order the cart's top-up created (a return with no attempt); another order's grant never takes it.
   */
  function bindTopUpReturn(orderId: string): void {
    try {
      const back = read<TopUpReturn>(KEY);
      if (back && !back.attempt && !back.orderId) store()?.setItem(KEY, JSON.stringify({ ...back, orderId }));
    } catch {
      // Unbound, the return still resumes for the next grant, as before.
    }
  }

  /** The pack order this attempt's top-up created: the only one whose grant may finish the purchase. */
  function bindBuyNowTopUp(attempt: string, orderId: string): void {
    try {
      const s = store();
      const back = read<TopUpReturn>(KEY);
      if (back?.attempt === attempt) s?.setItem(KEY, JSON.stringify({ ...back, orderId }));
      const record = read<BuyNowReturn>(BUY_NOW_KEY);
      if (record?.attempt === attempt) s?.setItem(BUY_NOW_KEY, JSON.stringify({ ...record, orderId }));
    } catch {
      // Unbound, the record never resumes: the buyer confirms again by hand.
    }
  }

  /** Drop the hand-off this attempt left, and nothing a newer attempt wrote since. */
  function dropBuyNowTopUp(attempt: string): void {
    const s = store();
    try {
      if (read<TopUpReturn>(KEY)?.attempt === attempt) s?.removeItem(KEY);
      if (read<BuyNowReturn>(BUY_NOW_KEY)?.attempt === attempt) s?.removeItem(BUY_NOW_KEY);
    } catch {
      // Nothing was stored.
    }
  }

/**
 * Reads and clears Buy now's record if it is this page's and this account's, recent, and for the order `orderId` the credits page handed over.
 */
  function takeBuyNowReturn(path: string, account: string | null, orderId: string | null, now: number = Date.now()): BuyNowReturn | null {
    const r = read<Partial<BuyNowReturn>>(BUY_NOW_KEY);
    try {
      store()?.removeItem(BUY_NOW_KEY);
    } catch {
      // Nothing to clear.
    }
    if (!r || !account || typeof r.path !== "string" || typeof r.account !== "string" || typeof r.lineId !== "string" || typeof r.credits !== "number") return null;
    if (typeof r.at !== "number" || typeof r.attempt !== "string" || !r.orderId || r.orderId !== orderId) return null;
    if (r.path !== path.toLowerCase() || r.account !== account.toLowerCase() || now - r.at > MAX_AGE_MS || r.at > now) return null;
    return r as BuyNowReturn;
  }

  return {
    stashTopUpReturn,
    takeTopUpReturn,
    keepHandoffsOf,
    clearTopUpHandoffs,
    stashBuyNowTopUp,
    bindTopUpReturn,
    bindBuyNowTopUp,
    dropBuyNowTopUp,
    takeBuyNowReturn,
  };
}
