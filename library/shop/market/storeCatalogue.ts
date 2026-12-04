// from: shop@053885fd:app/src/lib/storeCatalogue.ts
// The creator's published items from the public catalogue, and the Builder's catalogue completed with the collections
// it left out. The Builder can omit collections a creator published and sells (seen on real stores), and a sale from
// one of them then has no name, no thumbnail and no collection.

import { type ShopClient } from "../api/shop";
import type { PublishableItem } from "./collections";
import { RARITY_MAX_SUPPLY } from "./publishableInventory";

const PAGE = 100;

type RawRow = {
  id: string;
  name: string;
  contractAddress: string;
  itemId?: string | null;
  category: string;
  rarity?: string;
  thumbnail?: string;
  available?: string | number | null;
  /** Seconds. */
  createdAt?: number;
};

type RawCollection = { contractAddress: string; name?: string | null };

/**
 * The creator's published items from the public feeds. Supply comes from `available` against the rarity's cap, which
 * is the remaining supply the item page shows a buyer rather than a listing's stock.
 */
export async function fetchPublicCatalogue(creator: string, c: ShopClient, signal?: AbortSignal): Promise<PublishableItem[]> {
  const account = creator.toLowerCase();
  const [collections, rows] = await Promise.all([
    c.market.collections<{ data?: RawCollection[] }>({ creator: account, first: PAGE, skip: 0, sortBy: "newest" }, { signal }),
    fetchCreatorRows(account, c, signal),
  ]);
  const names = new Map((collections.data ?? []).map((collection) => [collection.contractAddress.toLowerCase(), collection.name ?? ""]));
  return rows.map((row) => {
    const contractAddress = row.contractAddress.toLowerCase();
    const rarity = (row.rarity ?? "common").toLowerCase();
    const max = RARITY_MAX_SUPPLY[rarity] ?? 0;
    const remaining = Number(row.available ?? 0) || 0;
    return {
      id: row.id,
      // Empty: the Builder's id is what its URLs take, and the Builder is exactly what did not return these.
      collectionId: "",
      collectionName: names.get(contractAddress) || row.name,
      contractAddress,
      blockchainItemId: String(row.itemId ?? ""),
      name: row.name,
      category: row.category,
      rarity,
      thumbnail: row.thumbnail ?? "",
      type: row.category === "emote" ? "emote" : "wearable",
      isPublished: true,
      isApproved: true,
      totalSupply: Math.max(0, max - remaining),
      maxSupply: max,
      remainingSupply: remaining,
      createdAt: row.createdAt ? row.createdAt * 1000 : undefined,
      minters: [],
    };
  });
}

/**
 * The Builder's catalogue, plus the public items of every collection the Builder did not return. Collections the
 * Builder does return are never replaced: its figures are the ones the rest of the page is built on. A public
 * collection at the same address as one of the Builder's, on another network, is left out too: the page keys a
 * collection by its address, and merging the two would put one network's items under the other's row. The added rows
 * are for display only; writes resolve against the Builder's items alone.
 */
export function withMissingCollections(builder: PublishableItem[], publicItems: PublishableItem[]): PublishableItem[] {
  const known = new Set(builder.map((item) => item.contractAddress.toLowerCase()));
  return [...builder, ...publicItems.filter((item) => !known.has(item.contractAddress.toLowerCase()))];
}

/** Every page of the creator's rows; a cancelled read stops before asking for the next one. */
async function fetchCreatorRows(creator: string, c: ShopClient, signal?: AbortSignal): Promise<RawRow[]> {
  const all: RawRow[] = [];
  for (let skip = 0; ; skip += PAGE) {
    if (signal?.aborted) throw new DOMException("The public catalogue read was cancelled", "AbortError");
    const res = await c.catalog.items<{ data?: RawRow[] }>({ creator, first: PAGE, skip, includeSocialEmotes: "false" }, { signal });
    const page = res.data ?? [];
    all.push(...page);
    if (page.length < PAGE) return all;
  }
}
