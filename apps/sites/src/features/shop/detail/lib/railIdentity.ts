// The related rail's anchor: the network and catalogue item ID of what the page shows. Ethereum and Polygon contracts can
// share an address, so both come from the row that names the shown listing or token, never from the page's merged item:
// its placeholder says Polygon, and an item's metadata is read by contract and item ID alone.

import { catalogNetwork, type CatalogNetwork } from "@shop/discovery/lib/catalogItem";
import { itemIdFromTokenId } from "@shop/detail/lib/token-id";

export type RailRow = { chainId?: number | null; network?: string | null; itemId?: string | null } | null | undefined;

export type RailSources = {
  routeItemId: string | null;
  routeTokenId: string | null;
  shown: RailRow[];
  passed: RailRow;
  meta: RailRow;
};

export type RailIdentity = { network: CatalogNetwork | undefined; itemId: string | null };

export function railIdentity({ routeItemId, routeTokenId, shown, passed, meta }: RailSources): RailIdentity {
  let network: CatalogNetwork | undefined;
  for (const row of [...shown, passed, meta]) {
    network = row ? catalogNetwork(row) : undefined;
    if (network) break;
  }
  return { network, itemId: routeItemId ?? tokenItemId(routeTokenId, [...shown, passed], network) };
}

/**
 * A token's catalogue item ID: the one a row on the anchor's network resolved. A row on the other network, or one that
 * names none, is another token at a shared address, never this one's item. Only a collections-v2 token ID carries its
 * item (the item shifted above the issue number), and those are Polygon's; Ethereum's collections-v1 IDs don't, so
 * without a row they name no item and the read waits.
 */
function tokenItemId(routeTokenId: string | null, rows: RailRow[], network: CatalogNetwork | undefined): string | null {
  if (!network) return null;
  for (const row of rows) if (row?.itemId && catalogNetwork(row) === network) return row.itemId;
  return network === "MATIC" ? itemIdFromTokenId(routeTokenId) : null;
}
