import { z } from "zod";

import { itemRoute, tokenRoute } from "@shop/discovery/lib/routes";
import { landCategoryOf } from "@shop/land/contracts";
import { parseEvmAddress } from "@shop/model/address";
import { CHAIN } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";

const API = "/api/shop-catalog";
const search = z.string().trim().max(100).optional();
export const ORG_PAGE_LIMIT = 1000;
const pageNumber = z.int().min(1).max(ORG_PAGE_LIMIT);
const page = z.string().regex(/^[1-9]\d{0,3}$/).transform(Number).pipe(pageNumber);
export const orgAddress = z.string().refine((address) => parseEvmAddress(address) !== null).toLowerCase();
export const orgId = z.string().refine((id) => /^(0|[1-9]\d{0,77})$/.test(id) && BigInt(id) < (1n << 256n));
const landAddress = orgAddress.refine((address) => landCategoryOf(address)?.network.chainId === CHAIN.ETHEREUM);

const request = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("items"),
    page,
    q: search,
    category: z.enum(["wearable", "emote"]).optional(),
    sort: z.enum(["newest", "price-asc", "price-desc", "name", "relevance", "discount"]).optional(),
    deals: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  }),
  z.strictObject({ op: z.literal("item"), contractAddress: orgAddress, itemId: orgId }),
  z.strictObject({
    op: z.literal("lands"),
    page,
    search,
    section: z.enum(["parcels", "estates"]).optional(),
    sortBy: z.enum(["recently_listed", "cheapest", "newest", "name"]).optional(),
  }),
  z.strictObject({ op: z.literal("land"), contractAddress: landAddress, tokenId: orgId }),
]);

export type OrgRequest = z.output<typeof request>;

const media = z.string().max(1024).regex(/^\/api\/shop-catalog-media\/org\/[a-zA-Z0-9_/-]+$/);
const orgRow = z.strictObject({
  name: z.string().max(512),
  category: z.enum(["wearable", "emote", "parcel", "estate"]),
  contractAddress: orgAddress,
  itemId: orgId.optional(),
  tokenId: orgId.optional(),
  rarity: z.string().max(64).optional(),
  description: z.string().max(4096).optional(),
  priceCredits: z.int().nonnegative().optional(),
  manaWei: orgId.optional(),
  compareAtCredits: z.int().nonnegative().optional(),
  /** Unix milliseconds. For LAND this is the end of the open order. */
  saleEndsAt: z.int().positive().optional(),
  available: z.int().nonnegative().optional(),
  x: z.int().optional(),
  y: z.int().optional(),
  size: z.int().nonnegative().optional(),
  image: media.optional(),
  preview: z.boolean().optional(),
  entityId: z.string().regex(/^(?:baf[a-z2-7]{40,100}|Qm[1-9A-HJ-NP-Za-km-z]{44})$/).optional(),
  body: z.enum(["male", "female"]).optional(),
  audio: media.optional(),
  wearableCategory: z.string().max(64).optional(),
});

export const orgResultSchema = z.strictObject({
  rows: z.array(orgRow).max(48),
  page: pageNumber,
  pageCount: pageNumber,
  hasNext: z.boolean(),
  partial: z.boolean(),
});
export type OrgRow = z.output<typeof orgRow>;
export type OrgResult = z.output<typeof orgResultSchema>;

/** Page URLs can have unrelated tracking parameters. Only the resource accepts an explicit operation. */
export function parseOrgRequest({ pathname, searchParams }: URL): OrgRequest | null {
  if (searchParams.get("catalog") !== "org" || searchParams.getAll("view").includes("mobile-iap")) return null;
  const params = new URLSearchParams(searchParams);
  if (new Set(params.keys()).size !== params.size) return null;
  params.delete("catalog");
  const path = pathname.replace(/\/$/, "");
  let input: Record<string, string>;
  if (path === API) {
    input = Object.fromEntries(params);
  } else if (path === shopPath("items") || path === shopPath("overview") || (path === "/shop" && !params.has("tab"))) {
    input = { op: "items", ...pick(params, ["page", "q", "category", "sort", "deals"]) };
  } else if (path === shopPath("lands")) {
    input = { op: "lands", ...pick(params, ["page", "section", "search", "sortBy"]) };
  } else {
    const match = /^\/shop\/(item|token)\/([^/]+)\/([^/]+)$/.exec(path);
    if (!match) return null;
    const [, type, contractAddress, id] = match;
    input = type === "item" ? { op: "item", contractAddress, itemId: id } : { op: "land", contractAddress, tokenId: id };
  }
  // The first page has no page parameter. An explicit value must always validate.
  if ((input.op === "items" || input.op === "lands") && !params.has("page")) input.page = "1";
  const result = request.safeParse(input);
  return result.success ? result.data : null;
}

function pick(params: URLSearchParams, keys: string[]) {
  return Object.fromEntries([...params].filter(([key]) => keys.includes(key)));
}

function link(path: string, input: OrgRequest, api: boolean): string {
  const params = new URLSearchParams({ catalog: "org" });
  if (api) params.set("op", input.op);
  const detail = input.op === "item" || input.op === "land";
  if (api || !detail) {
    for (const [name, value] of Object.entries(input)) {
      if (name !== "op" && value !== undefined && !(name === "page" && value === 1)) params.set(name, String(value));
    }
  }
  return `${path}?${params}`;
}

export function orgHref(input: OrgRequest): string {
  const path = input.op === "item" ? itemRoute(input.contractAddress, input.itemId)
    : input.op === "land" ? tokenRoute(input.contractAddress, input.tokenId)
    : shopPath(input.op);
  return link(path, input, false);
}

export function orgApiUrl(input: OrgRequest): string {
  return link(API, input, true);
}
