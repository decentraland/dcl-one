
import { createElement, useState, type ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";

import type { AuthIdentity } from "@web-core/auth/identity";
import { createShopClient, type ShopClient } from "@shop/api/shop";
import { shopCart, ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { type CartStore } from "@shop/cart/store";
import type { EvmAddress } from "@shop/model/address";
import { ShopServicesProvider } from "@dcl/one-ui/apps/shop/checkout/services";
import { missingOfferRoute, type OfferSource } from "@shop/checkout/offer-source";
import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import type { ShopTransport, TransportRequest } from "@shop/api/signer";
import { BOOK, ITEM, TOKEN } from "@shop/payment/fixtures";
import type { UnifiedListingRaw } from "@shop/discovery/api";
import { resetShopQueries } from "@shop/discovery/queryCache";
import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import type { RawCollectionItem } from "@shop/discovery/lib/catalogItem";
import { setShopClient } from "@play/shop/api";

export type CatalogScenario = "ok" | "empty" | "error" | "outage" | "loading";

export const COLLECTION = BOOK.collection;
export const CREATOR = BOOK.creator;
export const RESELLER = BOOK.reseller;
export const ITEM_ID = ITEM.toString();
export const TOKEN_ID = TOKEN.toString();

function thumb(hue: number, label: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" rx="24" fill="hsl(${hue} 70% 55%)"/><text x="64" y="76" font-size="28" text-anchor="middle" fill="white" font-family="sans-serif">${label}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const base = {
  source: "native" as const,
  acquisition: "trade" as const,
  seller: null,
  issuedId: null,
  compareAtCredits: null,
  saleEndsAt: null,
  saleUnitsLeft: null,
  coupon: null,
  network: "MATIC",
  chainId: 137,
  gender: "unisex" as const,
  creator: CREATOR,
  contractAddress: COLLECTION,
  tokenId: null,
  manaWei: null,
};

export const PRIMARY_WEARABLE: UnifiedListingRaw & { listingCount: number } = {
  ...base,
  tradeId: "trade-primary-7",
  listingType: "primary",
  itemId: ITEM_ID,
  name: "Nacho Hat",
  thumbnail: thumb(280, "Hat"),
  rarity: "epic",
  category: "wearable",
  wearableCategory: "hat",
  priceCredits: 12,
  available: 10,
  listingCount: 2,
};

export const STORE_EMOTE: UnifiedListingRaw & { listingCount: number } = {
  ...base,
  source: "legacy",
  acquisition: "store",
  tradeId: null,
  listingType: "primary",
  itemId: "8",
  name: "Hot Sax",
  thumbnail: thumb(20, "Sax"),
  rarity: "legendary",
  category: "emote",
  wearableCategory: "dance",
  emoteLoop: true,
  gender: null,
  priceCredits: 21,
  manaWei: "4020000000000000000",
  available: 48,
  listingCount: 1,
};

export function saleWearable(now: number = Date.now()): UnifiedListingRaw & { listingCount: number } {
  return {
    ...base,
    tradeId: "trade-sale-9",
    listingType: "primary",
    itemId: "9",
    name: "Flash Jacket",
    thumbnail: thumb(200, "Sale"),
    rarity: "rare",
    category: "wearable",
    wearableCategory: "upper_body",
    priceCredits: 14,
    compareAtCredits: 20,
    saleEndsAt: Math.floor(now / 1000) + 86_400,
    saleUnitsLeft: 3,
    available: 3,
    listingCount: 1,
  };
}

export const RESALE_WEARABLE: UnifiedListingRaw & { listingCount: number } = {
  ...base,
  tradeId: "trade-resale-42",
  listingType: "secondary",
  itemId: ITEM_ID,
  tokenId: TOKEN_ID,
  name: "Nacho Hat",
  thumbnail: thumb(280, "#42"),
  rarity: "epic",
  category: "wearable",
  wearableCategory: "hat",
  seller: RESELLER,
  issuedId: "42",
  priceCredits: 10,
  available: 1,
  listingCount: 1,
};

export const L1_MINT: UnifiedListingRaw & { listingCount: number } = {
  ...base,
  source: "legacy",
  acquisition: "store",
  tradeId: null,
  listingType: "primary",
  itemId: "3",
  name: "Genesis Boots",
  thumbnail: thumb(120, "L1"),
  rarity: "mythic",
  category: "wearable",
  wearableCategory: "feet",
  network: "ETHEREUM",
  chainId: 1,
  priceCredits: 60,
  manaWei: "12000000000000000000",
  available: 4,
  listingCount: 1,
};

export const UNPRICED_WEARABLE: UnifiedListingRaw & { listingCount: number } = {
  ...PRIMARY_WEARABLE,
  tradeId: "trade-unpriced-11",
  itemId: "11",
  name: "Unpriced Cape",
  thumbnail: thumb(330, "?"),
  priceCredits: 0,
  listingCount: 1,
};

export const UNIFIED_ROWS = [PRIMARY_WEARABLE, STORE_EMOTE, RESALE_WEARABLE, L1_MINT, UNPRICED_WEARABLE];

export function catalogRow(row: UnifiedListingRaw, onSale = true): RawCollectionItem {
  return {
    id: `${row.contractAddress}-${row.itemId}`,
    name: row.name,
    creator: row.creator,
    contractAddress: row.contractAddress,
    itemId: row.itemId,
    category: row.category,
    rarity: row.rarity,
    network: row.network,
    chainId: row.chainId,
    thumbnail: row.thumbnail,
    priceCredits: onSale ? row.priceCredits : 0,
    price: onSale ? (row.manaWei ?? (row.tradeId && row.priceCredits > 0 ? String(BigInt(row.priceCredits) * 10n ** 17n) : null)) : null,
    tradeId: onSale ? row.tradeId : null,
    available: row.available,
    isOnSale: onSale,
    data: row.category === "emote" ? { emote: { category: row.wearableCategory ?? undefined, loop: true } } : { wearable: { category: row.wearableCategory ?? undefined, bodyShapes: ["BaseMale", "BaseFemale"] } },
  };
}

export const COLLECTION_META = { contractAddress: COLLECTION, name: "Nacho Collection", creator: CREATOR, size: 3, isOnSale: true, chainId: 137, network: "MATIC" };

export const ITEM_META = {
  name: "Nacho Hat",
  thumbnail: PRIMARY_WEARABLE.thumbnail,
  utility: "Glows at night",
  urn: `urn:decentraland:matic:collections-v2:${COLLECTION}:${ITEM_ID}`,
  available: "10",
  creator: CREATOR,
  rarity: "epic",
  category: "wearable",
  chainId: 137,
  network: "MATIC",
  data: { wearable: { description: "A hat for the discerning nacho.", isSmart: false, category: "hat", bodyShapes: ["BaseMale", "BaseFemale"] } },
};

export function tokenNft(owner: string = RESELLER, onSale = true) {
  return {
    nft: {
      id: `${COLLECTION}-${TOKEN_ID}`,
      activeOrderId: null,
      category: "wearable",
      chainId: 137,
      contractAddress: COLLECTION,
      createdAt: 0,
      data: { wearable: { rarity: "epic", category: "hat" } },
      image: RESALE_WEARABLE.thumbnail,
      issuedId: "42",
      itemId: ITEM_ID,
      name: "Nacho Hat",
      network: "MATIC",
      openRentalId: null,
      owner,
      tokenId: TOKEN_ID,
      soldAt: 0,
      updatedAt: 0,
      url: "",
    },
    order: onSale ? { price: "2000000000000000000", tradeId: RESALE_WEARABLE.tradeId, owner } : null,
    rental: null,
  };
}

export const SUGGESTIONS = {
  items: { data: [{ ...catalogRow(PRIMARY_WEARABLE), creatorName: "Nacho" }], total: 1 },
  collections: { data: [{ contractAddress: COLLECTION, name: "Nacho Collection", creator: CREATOR, creatorName: "Nacho", items: 3, sales: 9 }] },
  creators: { data: [{ address: CREATOR, name: "Nacho", face: null }] },
};

const OUTAGE_BODY = JSON.stringify({ error: "Service Unavailable", message: "the items mirror has no complete pass yet", source: "itemsMirror", configure: "MARKETPLACE_MIRRORS_ENABLED" });

export type CatalogAnswers = Partial<Record<string, unknown | ((url: URL) => unknown)>>;

export function defaultAnswers(): Record<string, (url: URL) => unknown> {
  return {
    "/v3/catalog/unified": (url) => {
      const itemId = url.searchParams.get("itemId");
      const listingType = url.searchParams.get("listingType");
      const discounted = url.searchParams.get("discounted");
      let rows: UnifiedListingRaw[] = discounted === "true" ? [saleWearable()] : UNIFIED_ROWS;
      if (itemId) rows = [PRIMARY_WEARABLE, RESALE_WEARABLE, STORE_EMOTE, L1_MINT, UNPRICED_WEARABLE, saleWearable()].filter((r) => r.itemId === itemId);
      if (listingType) rows = rows.filter((r) => r.listingType === listingType);
      return { data: rows, total: rows.length };
    },
    "/v3/catalog/shop": () => ({ data: [PRIMARY_WEARABLE], total: 1 }),
    "/v3/catalog/items": (url) => {
      const onSale = url.searchParams.get("isOnSale");
      const rows = [PRIMARY_WEARABLE, STORE_EMOTE, L1_MINT].map((r) => catalogRow(r, onSale !== "false"));
      return { data: rows, total: rows.length };
    },
    "/v3/catalog/trending": () => ({ data: [PRIMARY_WEARABLE, STORE_EMOTE] }),
    "/v3/catalog/related": () => ({ data: [STORE_EMOTE] }),
    "/v3/catalog/suggested": () => ({ data: [], personalized: false, algorithm: "fixture" }),
    "/v3/catalog/suggest": () => SUGGESTIONS,
    "/v3/catalog/creators": () => ({ data: [] }),
    "/v1/collections": () => ({ data: [COLLECTION_META], total: 1 }),
    "/v1/items": (url) => {
      const itemId = url.searchParams.get("itemId");
      const known = UNIFIED_ROWS.find((r) => r.itemId === itemId);
      if (itemId && !known) return { data: [], total: 0 };
      return { data: [known && known !== PRIMARY_WEARABLE && known !== RESALE_WEARABLE ? { ...ITEM_META, name: known.name, thumbnail: known.thumbnail, rarity: known.rarity, category: known.category } : ITEM_META], total: 1 };
    },
    "/v1/nfts": (url) => {
      const owner = url.searchParams.get("owner");
      if (url.searchParams.get("tokenId")) {
        if (owner && owner !== RESELLER) return { data: [], total: 0 };
        return { data: [tokenNft()], total: 1 };
      }
      return { data: [], total: 0 };
    },
    "/v1/orders": () => ({ data: [], total: 0 }),
    "/v1/trades-mirror": () => ({ ok: true, data: { enabled: true, completedAt: new Date(Date.now() - 5 * 60_000).toISOString(), inProgress: false, pass: 12 } }),
  };
}

export function catalogTransport(scenario: CatalogScenario = "ok", overrides: CatalogAnswers = {}): ShopTransport & { calls: TransportRequest[] } {
  const calls: TransportRequest[] = [];
  const answers = { ...defaultAnswers(), ...overrides };
  const transport = async (req: TransportRequest) => {
    calls.push(req);
    const url = new URL(req.url, "http://shop.test");
    const path = url.pathname.replace(/^\/shop-api/, "").replace(/^\/marketplace-api/, "");
    if (scenario === "loading") return new Promise<never>(() => {});
    if (scenario === "error") return { status: 500, body: JSON.stringify({ error: "boom" }) };
    if (scenario === "outage") return { status: 503, body: OUTAGE_BODY };
    const answer = answers[path];
    if (answer === undefined) return { status: 404, body: JSON.stringify({ error: `no fixture for ${path}` }) };
    if (scenario === "empty") return { status: 200, body: JSON.stringify(path.endsWith("/suggested") ? { data: [], personalized: false } : { data: [], total: 0 }) };
    const body = await (typeof answer === "function" ? (answer as (u: URL) => unknown)(url) : answer);
    return { status: 200, body: JSON.stringify(body) };
  };
  return Object.assign(transport, { calls });
}

export function catalogClient(scenario: CatalogScenario = "ok", overrides: CatalogAnswers = {}): ShopClient & { calls: TransportRequest[] } {
  const transport = catalogTransport(scenario, overrides);
  return Object.assign(createShopClient({ base: "http://shop.test", mode: "canonical", transport, signer: null }), { calls: transport.calls });
}

export type SessionKind = "signedOut" | "web2" | "web3";

export function fixtureIdentity(signer: string = BOOK.buyer, ms = 3_600_000): AuthIdentity {
  return {
    signer,
    ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` },
    expiration: new Date(Date.now() + ms).toISOString(),
    authChain: [],
  };
}

export function fixtureHost(kind: SessionKind, account: EvmAddress = BOOK.buyer, actions: Partial<ShopWalletHost> = {}): ShopWalletHost {
  if (kind === "signedOut") return { identity: null, walletKind: null, ...actions };
  return { identity: fixtureIdentity(account), walletKind: kind === "web3" ? "web3" : "managed", ...actions };
}

export type HarnessProps = {
  children: ReactNode;
  path?: string;
  entry?: string | { pathname: string; search?: string; state?: unknown };
  session?: SessionKind;
  scenario?: CatalogScenario;
  overrides?: CatalogAnswers;
  client?: ShopClient;
  offers?: OfferSource;
  host?: ShopWalletHost;
  cart?: CartStore;
  remoteFlags?: Record<string, boolean> | null;
};

export function ShopHarness({ children, path = "*", entry = "/", session = "signedOut", scenario = "ok", overrides, client, offers = missingOfferRoute, host, cart, remoteFlags = {} }: HarnessProps) {
  const [installed] = useState(() => {
    resetShopQueries();
    primeRemoteFlags(remoteFlags);
    setShopClient(client ?? catalogClient(scenario, overrides));
    return true;
  });
  const [store] = useState(() => cart ?? shopCart);
  const [walletHost] = useState(() => host ?? fixtureHost(session));
  if (!installed) return null;
  const routes = createElement(Routes, null, createElement(Route, { path, element: children }));
  const withOffers = createElement(ShopServicesProvider, { value: { offerSource: offers }, children: routes });
  const withWallet = createElement(ShopWalletProvider, { host: walletHost, cart: store, children: withOffers });
  return createElement(MemoryRouter, { initialEntries: [entry] }, withWallet);
}
