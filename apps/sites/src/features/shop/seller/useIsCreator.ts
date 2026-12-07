// from: shop@053885fd:app/src/hooks/useIsCreator.ts
// Whether this account has published a collection: the store dashboard's tab depends on it, since to a buyer that
// page is an empty room. The public collections feed rather than the Builder's: the Builder's needs a signed
// identity and returns drafts too, and "has published something" is the question here. `first: 1` reads only the
// total, so this costs one small request. Read through the Shop's own query cache, as the frame that shows the tab
// reads everything else: it can render outside a TanStack provider.

import { useShopQuery } from "@dcl/one-ui";
import { fetchAccountCollections } from "@shop/market/lib/api";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";

export function useIsCreator(address: string | null | undefined): boolean {
  const account = address?.toLowerCase() ?? null;
  const { data } = useShopQuery(account ? ["is-creator", account] : null, async () => (await fetchAccountCollections(shopClient(), account!, { first: 1 })).total > 0, {
    staleMs: 5 * 60_000,
  });
  return data === true;
}
