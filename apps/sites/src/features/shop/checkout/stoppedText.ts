import type { GroupResult } from "@dcl/one-ui/apps/shop/checkout/purchase/executor";
import { groupInFlight } from "@shop/cart/machine";
import type { GroupProgress } from "@shop/model/purchase";

/** What the web Shop says of a purchase that stopped because only its discount ended. */
export const DISCOUNT_ENDED = "This discount has ended, so nothing was bought. Refresh the page to see the current price.";

/**
 * What the buyer reads of a purchase that stopped: `message`, unless the check before it proved that only its discount
 * ended. `partly`: something else of the same purchase went out (`partlyPaid`) or may hold Credits, so `message` stays.
 */
export const stoppedText = ({ message, discountEnded, maybeSent }: { message: string; discountEnded?: boolean; maybeSent?: true }, partly = false): string => (discountEnded && !maybeSent && !partly ? DISCOUNT_ENDED : message);

/** Whether a payment of the checkout went through, or may have. */
export const partlyPaid = (payments: readonly GroupProgress[], results: Readonly<Record<string, GroupResult>>): boolean =>
  payments.some((p) => p.status === "confirmed" || groupInFlight(p) || !!p.failure?.maybeSent) || Object.values(results).some((r) => r.status === "confirmed" || r.status === "pending");
