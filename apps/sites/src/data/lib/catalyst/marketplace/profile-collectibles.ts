import { z } from "zod";

import { ENDPOINTS } from "@shop/api/endpoints";
import { formatManaPrice, parseManaWei } from "@shop/model/money";

import { shopEndpointPath } from "../../account/credits";

import { CatalystError, getJSON, type GetOptions } from "../client";
import { withDeadline } from "../../request-deadline";
import { tryQuoteCreditItems } from "./credit-quotes";
import { cardPayment, type CardPayment, type CardSaleFacts } from "./index";
import { dataTotalOf } from "../envelope";
import { CatalogItemSchema, NftSchema, OrderSchema } from "../generated-schemas/market";
import { warnInvalid } from "../warn";

export type CreationsCategory = "wearable" | "emote";

export const OPTIONAL_ASSET_CATEGORIES = ["ens", "parcel", "estate"] as const;
export type OptionalAssetCategory = (typeof OPTIONAL_ASSET_CATEGORIES)[number];
export type AssetCategory = "wearable" | "emote" | OptionalAssetCategory;

export type Rarity = "common" | "uncommon" | "rare" | "epic" | "legendary" | "exotic" | "mythic" | "unique";

const RARITIES = new Set<string>(["common", "uncommon", "rare", "epic", "legendary", "exotic", "mythic", "unique"]);

export type CollectibleTraits = {
  category?: string;
  bodyShapes: string[];
  isSmart: boolean;
};

export type ProfileCreation = {
  id: string;
  contractAddress: string;
  itemId: string;
  name: string;
  thumbnail?: string;
  rarity?: Rarity;
  network: "ethereum" | "polygon";
  /**
   * What the card may show, by the Shop's own card rule (`cardPayment`): a credit-eligible primary
   * sale is priced in credits (or says the quote is unavailable, never a MANA fallback); anything
   * else is MANA, or nothing when it is not for sale. `resalesUnknown`: off its primary sale, from a
   * catalogue that names no resales, so whether a copy is for sale is not known here.
   */
  payment: ProfilePayment;
  traits: CollectibleTraits;
};

export type ProfilePayment = CardPayment | { kind: "resalesUnknown" };

export const CREATIONS_QUOTES_TIMEOUT_MS = 1_000;

export type ProfileAsset = {
  id: string;
  contractAddress: string;
  tokenId: string;
  category: string;
  name: string;
  image?: string;
  rarity?: Rarity;
  network: "ethereum" | "polygon";
  price?: string;
  traits: CollectibleTraits;
};

export type CollectiblePage<T> = { items: T[]; received: number; total: number };

const CreationRowSchema = CatalogItemSchema.pick({
  id: true,
  itemId: true,
  name: true,
  thumbnail: true,
  contractAddress: true,
  rarity: true,
  network: true,
  price: true,
  minListingPrice: true,
  isOnSale: true,
  chainId: true,
  category: true,
}).extend({
  data: z.record(z.string(), z.unknown()).nullish(),
  available: z.number().nullish().transform((v) => v ?? null),
  urn: z.string().nullish(),
  // The Shop's item catalogue keeps no resale listings: its rows leave the cheapest one out, which is not the same
  // as a catalogue saying there is none (null).
  minListingPrice: z.string().nullish(),
});

const AssetRowSchema = z.object({
  nft: NftSchema.pick({
    id: true,
    category: true,
    contractAddress: true,
    tokenId: true,
    name: true,
    image: true,
    network: true,
  }).extend({
    name: z.string().nullish(),
    data: z.record(z.string(), z.unknown()).nullish(),
  }),
  order: OrderSchema.pick({ price: true }).nullish(),
});

const PageSchema = dataTotalOf(z.unknown());

function requirePage(raw: unknown, path: string): { data: unknown[]; total: number } {
  const page = PageSchema.safeParse(raw);
  if (!page.success) throw new CatalystError("the response did not have the paged shape", path);
  return page.data;
}

function collect<T>(rows: unknown[], parse: (raw: unknown) => T | null): T[] {
  const out: T[] = [];
  for (const raw of rows) {
    const row = parse(raw);
    if (row) out.push(row);
  }
  return out;
}

/** Only https images: the site is served over https, so an http one would be mixed content. */
function httpsUrl(value: string | null | undefined): string | undefined {
  const url = value?.trim() ?? "";
  return /^https:\/\//i.test(url) ? url : undefined;
}

function rarityOf(value: unknown): Rarity | undefined {
  return typeof value === "string" && RARITIES.has(value.toLowerCase()) ? (value.toLowerCase() as Rarity) : undefined;
}

function networkOf(value: string): "ethereum" | "polygon" {
  return value === "ETHEREUM" ? "ethereum" : "polygon";
}

export function manaPrice(wei: string | null | undefined): string | undefined {
  const amount = parseManaWei(wei ?? undefined);
  return amount !== null && amount > 0n ? formatManaPrice(amount) : undefined;
}

function traitsBlock(data: Record<string, unknown> | null | undefined): Record<string, unknown> | undefined {
  const block = data?.wearable ?? data?.emote;
  return block && typeof block === "object" ? (block as Record<string, unknown>) : undefined;
}

function traitsOf(block: Record<string, unknown> | undefined): CollectibleTraits {
  const shapes = Array.isArray(block?.bodyShapes) ? block.bodyShapes : [];
  return {
    category: typeof block?.category === "string" && block.category ? block.category : undefined,
    bodyShapes: shapes.filter((shape): shape is string => typeof shape === "string"),
    isSmart: block?.isSmart === true,
  };
}

type ParsedCreation = {
  card: Omit<ProfileCreation, "payment">;
  sale: CardSaleFacts;
  resalesKnown: boolean;
  urn?: string;
};

function toCreation(raw: unknown): ParsedCreation | null {
  const row = CreationRowSchema.safeParse(raw);
  if (!row.success) {
    warnInvalid("ProfileCreation", row.error.issues);
    return null;
  }
  const item = row.data;
  const card = {
    id: item.id,
    contractAddress: item.contractAddress.toLowerCase(),
    itemId: item.itemId,
    // A blank name would leave the card link and its actions without an accessible name.
    name: item.name.trim() || "Untitled",
    thumbnail: httpsUrl(item.thumbnail),
    rarity: rarityOf(item.rarity),
    network: networkOf(item.network),
    traits: traitsOf(traitsBlock(item.data)),
  };
  return {
    card,
    sale: { ...item, minListingPrice: item.minListingPrice ?? null },
    resalesKnown: item.minListingPrice !== undefined,
    urn: item.urn ?? undefined,
  };
}

async function creditPrices(rows: ParsedCreation[], signal?: AbortSignal): Promise<(string | null)[]> {
  const refs = rows.map(({ card }) => ({ itemId: card.itemId, collection: card.contractAddress }));
  try {
    return await withDeadline((deadline) => tryQuoteCreditItems(refs, { signal: deadline }), CREATIONS_QUOTES_TIMEOUT_MS, signal);
  } catch {
    signal?.throwIfAborted();
    return rows.map(() => null);
  }
}

function coordinate(value: unknown): string | null {
  const text = typeof value === "number" || typeof value === "string" ? String(value).trim() : "";
  return text ? text : null;
}

function assetName(category: string, name: string | null | undefined, data: Record<string, unknown> | null | undefined): string {
  if (category === "ens") {
    const subdomain = (data?.ens as { subdomain?: unknown } | undefined)?.subdomain;
    // The catalyst names an unnamed token by its capitalized category ("Ens"); a NAME's own name ends in .dcl.eth.
    const given = name === "Ens" ? "" : (name ?? "");
    const label = given.replace(/\.dcl\.eth$/i, "").trim() || (typeof subdomain === "string" ? subdomain.trim() : "");
    return label || "Untitled";
  }
  const given = (name ?? "").trim();
  const placeholder = (category === "parcel" || category === "estate") && given.toLowerCase() === category;
  if (given && !placeholder) return given;
  const parcel = data?.parcel as { x?: unknown; y?: unknown } | undefined;
  // The catalyst sends a missing coordinate as "", not null.
  const x = coordinate(parcel?.x);
  const y = coordinate(parcel?.y);
  if (category === "parcel" && x !== null && y !== null) return `Parcel ${x},${y}`;
  if (category === "estate") return "Estate";
  return "Untitled";
}

function toAsset(raw: unknown): ProfileAsset | null {
  const row = AssetRowSchema.safeParse(raw);
  if (!row.success) {
    warnInvalid("ProfileAsset", row.error.issues);
    return null;
  }
  const { nft, order } = row.data;
  const block = traitsBlock(nft.data);
  const category = nft.category.toLowerCase();
  return {
    id: nft.id,
    contractAddress: nft.contractAddress.toLowerCase(),
    tokenId: nft.tokenId,
    category,
    name: assetName(category, nft.name, nft.data),
    image: httpsUrl(nft.image),
    rarity: rarityOf(block?.rarity),
    network: networkOf(nft.network),
    price: manaPrice(order?.price),
    traits: traitsOf(block),
  };
}

async function pricedCreations(rows: ParsedCreation[], signal?: AbortSignal): Promise<ProfileCreation[]> {
  const credits = rows.length > 0 ? await creditPrices(rows, signal) : [];
  return rows.map(({ card, sale, resalesKnown }, index) => {
    const payment = cardPayment(sale, credits[index] ?? null);
    return { ...card, payment: payment.kind === "none" && !resalesKnown ? { kind: "resalesUnknown" } : payment };
  });
}

/**
 * An item URN in one spelling: lowercase, with Ethereum named `ethereum` (the catalogue also takes
 * `mainnet` and answers `ethereum`). The URN is the one key a worn item and its catalogue row share:
 * a `collections-v1` URN names its collection and item by name, where the row has a contract
 * address and a number.
 */
function urnKey(urn: string): string {
  return urn.toLowerCase().replace(":mainnet:", ":ethereum:");
}

function itemsPath(): string {
  return shopEndpointPath(ENDPOINTS.catalogItems, {});
}

export async function fetchWornCollectibles(urns: readonly string[], opts: GetOptions = {}): Promise<ProfileCreation[]> {
  const path = itemsPath();
  const byNetwork = (network: "matic" | "ethereum") => urns.filter((urn) => urnKey(urn).split(":")[2] === network);
  const read = async (network: "MATIC" | "ETHEREUM", wanted: string[]): Promise<ParsedCreation[]> => {
    const query = new URLSearchParams({ network, first: String(wanted.length) });
    for (const urn of wanted) query.append("urn", urn);
    return collect(requirePage(await getJSON<unknown>(`${path}?${query}`, opts), path).data, toCreation);
  };
  const reads: Promise<ParsedCreation[]>[] = [];
  const matic = byNetwork("matic");
  const ethereum = byNetwork("ethereum");
  if (matic.length > 0) reads.push(read("MATIC", matic));
  if (ethereum.length > 0) reads.push(read("ETHEREUM", ethereum));
  const results = await Promise.allSettled(reads);
  // A visitor who left aborts every read; that is no partial answer.
  opts.signal?.throwIfAborted();
  const failed = results.find((result) => result.status === "rejected");
  if (failed && results.every((result) => result.status === "rejected")) throw failed.reason;
  const order = new Map(urns.map((urn, index) => [urnKey(urn), index]));
  const position = (row: ParsedCreation) => (row.urn ? order.get(urnKey(row.urn)) : undefined) ?? urns.length;
  const rows = results
    .flatMap((result) => (result.status === "fulfilled" ? result.value : []))
    .sort((a, b) => position(a) - position(b));
  return pricedCreations(rows, opts.signal);
}

export async function fetchProfileCreations(
  creator: string,
  params: { category: CreationsCategory; first: number; skip?: number },
  opts: GetOptions = {},
): Promise<CollectiblePage<ProfileCreation>> {
  const path = itemsPath();
  const page = requirePage(
    await getJSON<unknown>(path, {
      ...opts,
      query: {
        creator: creator.trim().toLowerCase(),
        category: params.category,
        first: params.first,
        skip: params.skip ?? 0,
        sortBy: "newest",
      },
    }),
    path,
  );
  return {
    items: await pricedCreations(collect(page.data, toCreation), opts.signal),
    received: page.data.length,
    total: page.total,
  };
}

type OwnedAssetsParams = { category?: AssetCategory; first: number; skip?: number };

async function readOwnedAssets(owner: string, params: OwnedAssetsParams, opts: GetOptions) {
  const path = "/marketplace-api/v1/nfts";
  return requirePage(
    await getJSON<unknown>(path, {
      ...opts,
      query: {
        owner: owner.trim().toLowerCase(),
        category: params.category,
        first: params.first,
        skip: params.skip ?? 0,
        sortBy: "newest",
      },
    }),
    path,
  );
}

export async function fetchProfileAssets(
  owner: string,
  params: OwnedAssetsParams,
  opts: GetOptions = {},
): Promise<CollectiblePage<ProfileAsset>> {
  const page = await readOwnedAssets(owner, params, opts);
  return { items: collect(page.data, toAsset), received: page.data.length, total: page.total };
}

export async function fetchProfileAssetCount(owner: string, category: OptionalAssetCategory, opts: GetOptions = {}) {
  const page = await readOwnedAssets(owner, { category, first: 1 }, opts);
  return page.total;
}
