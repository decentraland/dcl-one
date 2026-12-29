// A listing or an offer that only the run's own windows see. An earlier step would have left it on the site, and taking it
// down there costs gas. Its owner's key signs it, for an hour, and it is only ever put in the site's answers to one page.
import type { Page } from "playwright-core";
import { parseAbi, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { guarded } from "./browser.mts";
import { signedBySite } from "./email.mts";
import { untraced, type Stops } from "./evidence.mts";
import { SEPOLIA_RENTALS } from "./contracts.mts";
import { placeOf, SEPOLIA, type Place } from "./places.mts";
import { lower, type Context, type Person } from "./scenarios.mts";
import type { Token } from "./shop.mts";
import { isToken, nftsAsHeld, stage } from "./stage.mts";
import { onlyThe } from "./stops.mts";
import type { SignedTrade } from "./wallet.mts";

const HOUR = 3_600_000;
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
/** `at`: the testnet it is on. `shown`: how many of the site's answers have named it. */
export type Staged = { at: Place; shown: number; kind: "listing" | "offer"; id: string; token: Token; by: string; owner: string; price: string; expiresAt: number; trade: Json };

/** The trades that were staged as signed by each person of a run, who may have no window, and so no wallet. */
const staged = new WeakMap<Person, SignedTrade[]>();
/** The last listing or offer about `token` that `x` signed in this run, or that was staged as its own. */
export const lastOf = (x: Person, token: Token): { signer: Hex; trade: SignedTrade } | undefined => {
  const about = ({ message }: SignedTrade) => [message.sent, message.received].flat().some((a) => {
    const { assetType, contractAddress, value } = a as { assetType: unknown; contractAddress: string; value: unknown };
    return Number(assetType) === 3 && lower(contractAddress) === lower(token.contract) && String(value) === token.tokenId;
  });
  const trade = [...(staged.get(x) ?? []), ...(x.wallet?.signed ?? [])].findLast(about);
  return trade && { signer: x.address as Hex, trade };
};
/** What `stops` takes, and only about the last trade of `token` that is `x`'s own. */
export const onlyOf = (x: Person, token: Token, stops: Stops): Stops => onlyThe(() => lastOf(x, token), stops);
/** `x`'s listing of `token` for `price` MANA, or its offer for it. `owner`: whose token it is. `ended`: its hour is over. */
export async function stagedTrade(c: Context, kind: Staged["kind"], x: Person, token: Token, price: string, { owner = x.address, ended = false }: { owner?: string; ended?: boolean } = {}): Promise<Staged> {
  // Its signature is real, so a wallet that sends could settle it.
  if ([c.a, c.b].some((p) => p?.wallet && !p.wallet.holds)) throw new Error(`a staged ${kind} is only for a run that sends nothing: here ${x.name} has to make a real one`);
  const at = placeOf(c.chain.chain.id);
  const { chain: { id: chainId }, marketplace, network } = at;
  const read = { address: marketplace, abi: INDEXES } as const;
  const [contractIndex, signerIndex] = await Promise.all([
    c.chain.readContract({ ...read, functionName: "contractSignatureIndex" }),
    c.chain.readContract({ ...read, functionName: "signerSignatureIndex", args: [x.address] }),
  ]);
  const seconds = Math.floor(Date.now() / 1000);
  const [effective, expiration] = ended ? [seconds - 7200, seconds - 3600] : [seconds - 60, seconds + HOUR / 1000];
  const salt = `0x${crypto.getRandomValues(new Uint8Array(32)).reduce((s, b) => s + b.toString(16).padStart(2, "0"), "")}` as Hex;
  const wei = parseEther(price);
  const nft = { assetType: 3, contractAddress: lower(token.contract) as Hex };
  const mana = { assetType: 1, contractAddress: at.mana };
  const mine = lower(x.address) as Hex;
  const [gives, gets] = kind === "listing" ? [{ ...nft, value: BigInt(token.tokenId) }, { ...mana, value: wei }] : [{ ...mana, value: wei }, { ...nft, value: BigInt(token.tokenId) }];
  const data = {
    domain: { name: at.signsAs, version: "1.0.0", verifyingContract: marketplace, salt: `0x${chainId.toString(16).padStart(64, "0")}` },
    types: TYPES,
    primaryType: "Trade",
    message: {
      checks: { uses: 1n, expiration: BigInt(expiration), effective: BigInt(effective), salt, contractSignatureIndex: contractIndex, signerSignatureIndex: signerIndex, allowedRoot: zeros, externalChecks: [] },
      sent: [{ ...gives, assetType: BigInt(gives.assetType), extra: "0x" }],
      received: [{ ...gets, assetType: BigInt(gets.assetType), extra: "0x", beneficiary: mine }],
    },
  } as const;
  const signature = x.mail ? await signedBySite(x.page, x.address, data, chainId) : await privateKeyToAccount(x.key).signTypedData(data);
  staged.set(x, [...(staged.get(x) ?? []), { what: `to sign a staged ${kind}`, contract: marketplace, signature, message: data.message }]);
  const asset = (a: typeof gives) => ({ assetType: a.assetType, contractAddress: a.contractAddress, extra: "", ...(a.assetType === 1 ? { amount: String(a.value) } : { tokenId: String(a.value) }) });
  const id = crypto.randomUUID();
  return {
    at, shown: 0, kind, id, token, by: mine, owner: lower(owner), price: String(wei), expiresAt: expiration * 1000,
    trade: {
      id, signature, signer: mine, contract: marketplace, chainId, network, createdAt: effective * 1000,
      type: kind === "listing" ? "public_nft_order" : "bid",
      checks: { uses: 1, expiration: expiration * 1000, effective: effective * 1000, salt, contractSignatureIndex: Number(contractIndex), signerSignatureIndex: Number(signerIndex), allowedRoot: "0x", externalChecks: [] },
      sent: [asset(gives)],
      received: [{ ...asset(gets), beneficiary: mine }],
    },
  };
}

/** The item that a token is a copy of, and its number. A LAND, an Estate or a NAME is of none, and the site numbers it by its id. */
const copyOf = ({ at, token }: Staged) =>
  at.collections.some((c) => c === lower(token.contract)) ? { itemId: null, issuedId: token.tokenId } : { itemId: String(BigInt(token.tokenId) >> 216n), issuedId: String(BigInt(token.tokenId) & ((1n << 216n) - 1n)) };
const common = (s: Staged) => ({ id: s.id, tradeId: s.id, contractAddress: s.token.contract, tokenId: s.token.tokenId, price: s.price, status: "open", network: s.at.network, chainId: s.at.chain.id, expiresAt: s.expiresAt, createdAt: s.trade.createdAt, updatedAt: s.trade.createdAt });
const orderOf = (s: Staged) => ({ ...common(s), marketplaceAddress: s.at.marketplace, owner: s.by, buyer: "", issuedId: copyOf(s).issuedId });
const bidOf = (s: Staged) => ({ ...common(s), bidder: s.by, seller: s.owner, fingerprint: "", itemId: copyOf(s).itemId, tradeContractAddress: s.at.marketplace });

/** How the site offers it to a buyer, in MANA alone. */
const saleOf = (s: Staged) => ({
  asset: { chainId: s.at.chain.id, contract: s.token.contract, token: { kind: "token", tokenId: s.token.tokenId } },
  kind: "other", sale: "secondary", bundle: false, available: null, unavailable: [], quotedAt: Date.now(),
  eligibility: { allowed: ["mana"], default: "mana", guidance: null, reasons: ["secondarySale", "notDecentralandItem"] },
  quotes: [{ method: "mana", amount: s.price }],
  settlement: [{ method: "mana", key: { method: "mana", chainId: s.at.chain.id, contract: s.at.marketplace, call: { kind: "accept" } } }],
});

/**
 * Adds `s` to what the site answers this page, wherever the site itself would name it. The function it returns takes it
 * away again, as if it had been taken down: the site then lists it nowhere, and still answers for it by its id, as one that
 * was cancelled. A page can have several.
 */
export async function showStaged(page: Page, s: Staged): Promise<() => Promise<void>> {
  untraced.add(page);
  const wants = (q: URLSearchParams, name: string, value: string) => !q.has(name) || lower(q.get(name)!) === value;
  const about = (q: URLSearchParams) => wants(q, "contractAddress", lower(s.token.contract)) && wants(q, "tokenId", s.token.tokenId);
  const matches = (url: URL) => /\/v1\/(nfts|orders|bids|purchase-offers)$/.test(url.pathname) || url.pathname.endsWith(`/v1/trades/${s.id}`);
  let up = true;
  const handler = guarded(async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === "GET" && url.pathname.endsWith(`/v1/trades/${s.id}`)) return route.fulfill({ json: { ok: true, data: { ...s.trade, status: up ? "open" : "cancelled" } } });
    if (!up) return route.fallback();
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
    const q = url.searchParams;
    const path = url.pathname.split("/").at(-1)!;
    const here = path === "bids" ? s.kind === "offer" && about(q) && wants(q, "bidder", s.by) && wants(q, "seller", s.owner) && wants(q, "status", "open")
      : path === "orders" ? s.kind === "listing" && about(q) && wants(q, "owner", s.by) && wants(q, "status", "open") : s.kind === "listing";
    if (!here) return route.fallback();
    if (path === "nfts") {
      const seen = await nftsAsHeld(route, s.token, s.owner).catch(() => null);
      if (!seen) return route.abort().catch(() => {});
      for (const row of seen.data.filter((r) => isToken(r, s.token))) {
        [row.order, row.nft.activeOrderId] = [orderOf(s), s.id];
        s.shown++;
      }
      return route.fulfill({ status: 200, json: seen }).catch(() => {});
    }
    const real = await route.fetch().catch(() => null);
    const body = (await real?.json().catch(() => null)) as { data: unknown; total?: unknown } | null;
    if (!real?.ok() || !body) return route.abort().catch(() => {});
    if (path === "orders") {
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
  return async () => void (up = false);
}

/** A rental listing as the site keeps it. */
export type StagedRental = Json & { id: string; tokenId: string; contractAddress: string; lessor: string; nonces: string[] };
const RENTAL_INDEXES = parseAbi(["function getContractIndex() view returns (uint256)", "function getSignerIndex(address _signer) view returns (uint256)", "function getAssetIndex(address _contractAddress, uint256 _tokenId, address _signer) view returns (uint256)"]);
/** Nobody can use it: the run ends before the listing gets to the Rentals contract, which is the first to look at who signed it. */
const NO_SIGNATURE = `0x${"00".repeat(64)}1b`;
/** `x`'s rental listing of a LAND at `periods`. `rented`: one that `by` took, `ago` ms ago. `after`:
 * how many times it took its listings of it down before. */
export async function stagedRental(c: Context, x: Person, land: Token, periods: { days: number; perDay: string }[], { rented, after = 0 }: { rented?: { by: Person; ago: number }; after?: number } = {}): Promise<StagedRental> {
  if ([c.a, c.b].some((p) => p?.wallet && !p.wallet.holds)) throw new Error(`a staged rental is only for a run that sends nothing: here ${x.name} has to make a real one`);
  const read = { address: SEPOLIA_RENTALS, abi: RENTAL_INDEXES } as const;
  const nonces = await Promise.all([
    c.chain.readContract({ ...read, functionName: "getContractIndex" }),
    c.chain.readContract({ ...read, functionName: "getSignerIndex", args: [x.address] }),
    c.chain.readContract({ ...read, functionName: "getAssetIndex", args: [land.contract as Hex, BigInt(land.tokenId), x.address] }),
  ]);
  const now = Date.now();
  return {
    id: crypto.randomUUID(), nftId: `parcel-${land.contract}-${land.tokenId}`, category: "parcel", searchText: "", network: "ETHEREUM", chainId: SEPOLIA.chain.id,
    expiration: now + 24 * HOUR, signature: NO_SIGNATURE, nonces: nonces.map((n, i) => String(i === 2 ? n + BigInt(after) : n)), tokenId: land.tokenId, contractAddress: land.contract, rentalContractAddress: SEPOLIA_RENTALS,
    lessor: lower(x.address), tenant: rented ? lower(rented.by.address) : null, status: rented ? "executed" : "open", target: `0x${"00".repeat(20)}`,
    createdAt: now - 48 * HOUR, updatedAt: now, startedAt: rented ? now - rented.ago : null, rentedDays: rented ? periods[0]!.days : null,
    periods: periods.map((p) => ({ minDays: p.days, maxDays: p.days, pricePerDay: String(parseEther(p.perDay)) })),
  };
}
/** Adds it to the LAND in what the site answers this page, which the Rentals contract holds once it is rented. The function it
 * returns takes it away again. */
export const showRental = (page: Page, r: StagedRental): Promise<() => Promise<void>> =>
  stage(page, (url) => url.pathname.endsWith("/v1/nfts"), (body) => {
    for (const row of (body.data as { nft: Json & { contractAddress: string; tokenId: string }; rental: unknown }[]) ?? []) {
      if (lower(row.nft.contractAddress) !== lower(r.contractAddress) || row.nft.tokenId !== r.tokenId) continue;
      row.rental = r;
      if (r.status === "open") row.nft.openRentalId = r.id;
      else row.nft.owner = SEPOLIA_RENTALS;
    }
    return body;
  });
