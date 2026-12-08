// An outfit's item references: which catalogue item each one names. Ethereum and Polygon contracts can share an address,
// so a contract and an item ID can name an item on each network; the reference's network tells them apart.

import { normalizeDecimal } from "../../model/decimal";
import { catalogNetwork, type CatalogItem, type CatalogNetwork } from "./catalogItem";

/**
 * An outfit's item: contract and item ID, and its network when the outfit names it. Outfits saved before the network was
 * kept name none, and can then name two items (`resolveOutfitItem`).
 */
export type OutfitItemRef = { contractAddress: string; itemId: string; network?: CatalogNetwork };

function canonicalId(itemId: string): string {
  return normalizeDecimal(itemId) ?? itemId;
}

export function outfitItemKey(ref: Pick<OutfitItemRef, "contractAddress" | "itemId">): string {
  return `${ref.contractAddress.toLowerCase()}-${canonicalId(ref.itemId)}`;
}

export function outfitRefKey(ref: OutfitItemRef): string {
  return `${ref.network ?? "any"}:${outfitItemKey(ref)}`;
}

export function outfitRefOf(item: Pick<CatalogItem, "contractAddress" | "itemId" | "chainId" | "network">): OutfitItemRef | null {
  if (item.itemId == null) return null;
  const network = catalogNetwork(item);
  return { contractAddress: item.contractAddress.toLowerCase(), itemId: canonicalId(item.itemId), ...(network ? { network } : {}) };
}

export function parseOutfitItemRef(raw: unknown): OutfitItemRef | null {
  if (raw == null || typeof raw !== "object") return null;
  const { contractAddress, itemId, network } = raw as { contractAddress?: unknown; itemId?: unknown; network?: unknown };
  if (typeof contractAddress !== "string" || typeof itemId !== "string") return null;
  return { contractAddress, itemId, ...(network === "ETHEREUM" || network === "MATIC" ? { network } : {}) };
}

export function resolveOutfitItem(ref: OutfitItemRef, rows: readonly CatalogItem[]): CatalogItem | "ambiguous" | null {
  const key = outfitItemKey(ref);
  const named = rows.filter((r) => r.itemId != null && outfitItemKey({ contractAddress: r.contractAddress, itemId: r.itemId }) === key);
  if (ref.network) return named.find((r) => catalogNetwork(r) === ref.network) ?? null;
  if (new Set(named.map((r) => catalogNetwork(r) ?? "")).size > 1) return "ambiguous";
  return named[0] ?? null;
}

export function resolveOutfitItems(refs: readonly OutfitItemRef[], rows: readonly CatalogItem[]): CatalogItem[] {
  const items: CatalogItem[] = [];
  const taken = new Set<string>();
  for (const ref of refs) {
    const item = resolveOutfitItem(ref, rows);
    if (!item || item === "ambiguous") continue;
    const named = outfitRefOf(item);
    const key = named ? outfitRefKey(named) : item.id;
    if (taken.has(key)) continue;
    taken.add(key);
    items.push(item);
  }
  return items;
}
