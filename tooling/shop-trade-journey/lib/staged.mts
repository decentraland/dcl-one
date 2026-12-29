// A listing or an offer that only the run's own windows see. An earlier step would have left it on the site, and taking it
// down there costs gas. Its owner's key signs it here, for an hour, and it is only ever put in the site's answers to one page.
import type { Page } from "playwright-core";
import { parseAbi, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygonAmoy } from "viem/chains";
import { AMOY_MANA } from "./contracts.mts";
import { guarded } from "./browser.mts";
import { untraced } from "./evidence.mts";
import { lower, type Context, type Person } from "./scenarios.mts";
import type { Token } from "./shop.mts";
import { MARKETPLACE } from "./stops.mts";

const HOUR = 3_600_000;
const AMOY_CHAIN_ID = polygonAmoy.id;
const INDEXES = parseAbi(["function contractSignatureIndex() view returns (uint256)", "function signerSignatureIndex(address) view returns (uint256)"]);
const ASSET = [{ name: "assetType", type: "uint256" }, { name: "contractAddress", type: "address" }, { name: "value", type: "uint256" }, { name: "extra", type: "bytes" }] as const;
export const TYPES = {
  Trade: [{ name: "checks", type: "Checks" }, { name: "sent", type: "AssetWithoutBeneficiary[]" }, { name: "received", type: "Asset[]" }],
  Asset: [...ASSET, { name: "beneficiary", type: "address" }],
  AssetWithoutBeneficiary: ASSET,
  Checks: [
    { name: "uses", type: "uint256" }, { name: "expiration", type: "uint256" }, { name: "effective", type: "uint256" }, { name: "salt", type: "bytes32" },
    { name: "contractSignatureIndex", type: "uint256" }, { name: "signerSignatureIndex", type: "uint256" }, { name: "allowedRoot", type: "bytes32" }, { name: "externalChecks", type: "ExternalCheck[]" },
  ],
  ExternalCheck: [{ name: "contractAddress", type: "address" }, { name: "selector", type: "bytes4" }, { name: "value", type: "bytes" }, { name: "required", type: "bool" }],
} as const;
const zeros = `0x${"00".repeat(32)}` as Hex;

type Json = Record<string, unknown>;
/** `shown`: how many of the site's answers have named it. */
export type Staged = { shown: number; kind: "listing" | "offer"; id: string; token: Token; by: string; owner: string; price: string; expiresAt: number; trade: Json };

/** `x`'s listing of `token` for `price` MANA, or its offer for it. `owner`: whose token it is. `ended`: its hour is over. */
export async function stagedTrade(c: Context, kind: Staged["kind"], x: Person, token: Token, price: string, { owner = x.address, ended = false }: { owner?: string; ended?: boolean } = {}): Promise<Staged> {
  // Its signature is real, so a wallet that sends could settle it.
  if ([c.a, c.b].some((p) => p?.wallet && !p.wallet.holds)) throw new Error(`a staged ${kind} is only for a run that sends nothing: here ${x.name} has to make a real one`);
  const read = { address: MARKETPLACE as Hex, abi: INDEXES } as const;
  const [contractIndex, signerIndex] = await Promise.all([
    c.amoy.readContract({ ...read, functionName: "contractSignatureIndex" }),
    c.amoy.readContract({ ...read, functionName: "signerSignatureIndex", args: [x.address] }),
  ]);
  const seconds = Math.floor(Date.now() / 1000);
  const [effective, expiration] = ended ? [seconds - 7200, seconds - 3600] : [seconds - 60, seconds + HOUR / 1000];
  const salt = `0x${crypto.getRandomValues(new Uint8Array(32)).reduce((s, b) => s + b.toString(16).padStart(2, "0"), "")}` as Hex;
  const wei = parseEther(price);
  const nft = { assetType: 3, contractAddress: lower(token.contract) as Hex };
  const mana = { assetType: 1, contractAddress: AMOY_MANA as Hex };
  const mine = lower(x.address) as Hex;
  const [gives, gets] = kind === "listing" ? [{ ...nft, value: BigInt(token.tokenId) }, { ...mana, value: wei }] : [{ ...mana, value: wei }, { ...nft, value: BigInt(token.tokenId) }];
  const signature = await privateKeyToAccount(x.key).signTypedData({
    domain: { name: "DecentralandMarketplacePolygon", version: "1.0.0", verifyingContract: MARKETPLACE, salt: `0x${AMOY_CHAIN_ID.toString(16).padStart(64, "0")}` },
    types: TYPES,
    primaryType: "Trade",
    message: {
      checks: { uses: 1n, expiration: BigInt(expiration), effective: BigInt(effective), salt, contractSignatureIndex: contractIndex, signerSignatureIndex: signerIndex, allowedRoot: zeros, externalChecks: [] },
      sent: [{ ...gives, assetType: BigInt(gives.assetType), extra: "0x" }],
      received: [{ ...gets, assetType: BigInt(gets.assetType), extra: "0x", beneficiary: mine }],
    },
  });
  const asset = (a: typeof gives) => ({ assetType: a.assetType, contractAddress: a.contractAddress, extra: "", ...(a.assetType === 1 ? { amount: String(a.value) } : { tokenId: String(a.value) }) });
  const id = crypto.randomUUID();
  return {
    shown: 0, kind, id, token, by: mine, owner: lower(owner), price: String(wei), expiresAt: expiration * 1000,
    trade: {
      id, signature, signer: mine, contract: MARKETPLACE, chainId: AMOY_CHAIN_ID, network: "MATIC", createdAt: effective * 1000,
      type: kind === "listing" ? "public_nft_order" : "bid",
      checks: { uses: 1, expiration: expiration * 1000, effective: effective * 1000, salt, contractSignatureIndex: Number(contractIndex), signerSignatureIndex: Number(signerIndex), allowedRoot: "0x", externalChecks: [] },
      sent: [asset(gives)],
      received: [{ ...asset(gets), beneficiary: mine }],
    },
  };
}

const itemOf = (t: Token) => String(BigInt(t.tokenId) >> 216n);
const common = (s: Staged) => ({ id: s.id, tradeId: s.id, contractAddress: s.token.contract, tokenId: s.token.tokenId, price: s.price, status: "open", network: "MATIC", chainId: AMOY_CHAIN_ID, expiresAt: s.expiresAt, createdAt: s.trade.createdAt, updatedAt: s.trade.createdAt });
const orderOf = (s: Staged) => ({ ...common(s), marketplaceAddress: MARKETPLACE, owner: s.by, buyer: "", issuedId: String(BigInt(s.token.tokenId) & ((1n << 216n) - 1n)) });
const bidOf = (s: Staged) => ({ ...common(s), bidder: s.by, seller: s.owner, fingerprint: "", itemId: itemOf(s.token), tradeContractAddress: MARKETPLACE });

/** How the site offers it to a buyer, in MANA alone. */
const saleOf = (s: Staged) => ({
  asset: { chainId: AMOY_CHAIN_ID, contract: s.token.contract, token: { kind: "token", tokenId: s.token.tokenId } },
  kind: "other", sale: "secondary", bundle: false, available: null, unavailable: [], quotedAt: Date.now(),
  eligibility: { allowed: ["mana"], default: "mana", guidance: null, reasons: ["secondarySale", "notDecentralandItem"] },
  quotes: [{ method: "mana", amount: s.price }],
  settlement: [{ method: "mana", key: { method: "mana", chainId: AMOY_CHAIN_ID, contract: MARKETPLACE, call: { kind: "accept" } } }],
});

/**
 * Adds `s` to what the site answers this page, wherever the site itself would name it. The function it returns takes it
 * away again, as if it had been taken down. A page can have several.
 */
export async function showStaged(page: Page, s: Staged): Promise<() => Promise<void>> {
  untraced.add(page);
  const wants = (q: URLSearchParams, name: string, value: string) => !q.has(name) || lower(q.get(name)!) === value;
  const about = (q: URLSearchParams) => wants(q, "contractAddress", lower(s.token.contract)) && wants(q, "tokenId", s.token.tokenId);
  const matches = (url: URL) => /\/v1\/(nfts|orders|bids|purchase-offers)$/.test(url.pathname) || url.pathname.endsWith(`/v1/trades/${s.id}`);
  type Rows = { nft: { contractAddress: string; tokenId: string; activeOrderId?: string }; order: unknown }[];
  const handler = guarded(async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === "POST" && url.pathname.endsWith("/purchase-offers")) {
      const lines = (route.request().postDataJSON() as { lines: { listing?: { tradeId?: string } }[] }).lines;
      const at = lines.findIndex((l) => l.listing?.tradeId === s.id);
      if (at < 0) return route.fallback();
      const real = (await (await route.fetch().catch(() => null))?.json().catch(() => null)) as { offers: unknown[] } | null;
      if (!real) return route.abort().catch(() => {});
      real.offers[at] = saleOf(s);
      s.shown++;
      return route.fulfill({ status: 200, json: real }).catch(() => {});
    }
    if (route.request().method() !== "GET") return route.fallback();
    if (url.pathname.endsWith(`/v1/trades/${s.id}`)) return route.fulfill({ json: { ok: true, data: s.trade } });
    const q = url.searchParams;
    const path = url.pathname.split("/").at(-1)!;
    const here = path === "bids" ? s.kind === "offer" && about(q) && wants(q, "bidder", s.by) && wants(q, "seller", s.owner) && wants(q, "status", "open")
      : path === "orders" ? s.kind === "listing" && about(q) && wants(q, "owner", s.by) && wants(q, "status", "open") : s.kind === "listing";
    if (!here) return route.fallback();
    const real = await route.fetch().catch(() => null);
    const body = (await real?.json().catch(() => null)) as { data: unknown; total?: unknown } | null;
    if (!real?.ok() || !body) return route.abort().catch(() => {});
    if (path === "nfts") {
      for (const row of (body.data as Rows) ?? []) {
        if (lower(row.nft.contractAddress) === lower(s.token.contract) && row.nft.tokenId === s.token.tokenId) {
          [row.order, row.nft.activeOrderId] = [orderOf(s), s.id];
          s.shown++;
        }
      }
    } else if (path === "orders") {
      const rows = body.data as unknown[];
      rows.unshift(orderOf(s));
      s.shown++;
      body.total = String(rows.length);
    } else {
      const found = body.data as { results: unknown[]; total: number };
      found.results.unshift(bidOf(s));
      s.shown++;
      found.total += 1;
    }
    await route.fulfill({ status: 200, json: body }).catch(() => {});
  });
  await page.route(matches, handler);
  return () => page.unroute(matches, handler);
}
