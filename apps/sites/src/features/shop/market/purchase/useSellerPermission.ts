// What a buy dialog knows of its seller's permission while it is open: read as it opens, and again when the buyer asks. The
// purchase reads it once more before each of its requests (`requireSellable`), so this only decides what is offered.

import { useQuery } from "@tanstack/react-query";

import type { SellerPermission } from "@dcl/one-ui/apps/shop/checkout/lib/sellerPermission";

export type SellerCheck = {
  /** Why Buy isn't offered, once that is known. */
  stop: Exclude<SellerPermission, "on"> | null;
  reading: boolean;
  again(): void;
};

/** `key`: what the listing is, null while there is none to check. Another opening of the dialog reads it again. */
export function useSellerPermission(key: readonly (string | number)[] | null, read: () => Promise<SellerPermission>): SellerCheck {
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: ["seller-permission", ...(key ?? [])],
    queryFn: read,
    enabled: key !== null,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Offline it fails and says so, instead of waiting for the network.
    networkMode: "always",
  });
  const found = error ? "unread" : data;
  return { stop: key === null || isFetching || !found || found === "on" ? null : found, reading: key !== null && isFetching, again: () => void refetch() };
}

/** What the dialog says when it can't offer Buy. */
export const SELLER_STOP: Record<Exclude<SellerPermission, "on">, string> = {
  off: "The seller isn't selling this item right now.",
  moved: "This listing is no longer available. Refresh the page to see it as it is now.",
  unread: "We couldn't check this listing. Try again in a moment.",
};

/** Read out while it is checked. */
export const CHECKING_SELLER = "Checking the listing…";
