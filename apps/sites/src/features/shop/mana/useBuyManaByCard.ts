import { useShopQuery } from "@dcl/one-ui";
import { isShopApiError } from "@shop/api/client";

import { sitesUnsignedShopClient } from "@/data/lib/auth/shop-client";

/** Whether this node sells MANA by card: `pending` until it answers, then `on` or `off`. */
export type BuyManaByCard = "pending" | "on" | "off";

/**
 * Asks the node whether its Transak on-ramp is set up, with no side effect: an unsigned order read is refused with 401
 * before Transak is called when it is, and answers 503 (the six `TRANSAK_*` settings unset) when it isn't
 * (services/catalyst/shop/src/market/transak.rs, `order`). Anything else, an older node without the route included,
 * reads as off, so a Buy MANA button falls back to the wallets page instead of opening a dialog that cannot work.
 */
export async function probeBuyManaByCard(): Promise<boolean> {
  try {
    await sitesUnsignedShopClient().onramp.transakOrder("availability");
    return false;
  } catch (error) {
    return isShopApiError(error) && error.status === 401;
  }
}

/** The answer is kept for ten minutes: a node's Transak setup changes only with a deploy. */
export function useBuyManaByCard(): BuyManaByCard {
  const { data } = useShopQuery(["transak-available"], () => probeBuyManaByCard(), { staleMs: 10 * 60_000 });
  return data === undefined ? "pending" : data ? "on" : "off";
}
