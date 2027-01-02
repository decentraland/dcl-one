// The problems a scenario stages: one answer of the site replaced in one window, before the page reads it. None of
// it reaches the site, but for what an account by email signs, which the site signs for it, and the one request of `holdsOnce`.
import type { Page, Route } from "playwright-core";
import { concatHex, encodeFunctionData, erc20Abi, erc721Abi, keccak256, pad, parseAbi, toHex, type Hex } from "viem";
import { armSimulation } from "./relay-access.mts";
import { guarded } from "./browser.mts";
import { callIn } from "./asked.mts";
import { AMOY_CREDITS_MANAGER, SEPOLIA_RENTALS } from "./contracts.mts";
import { CREDIT, issued } from "./credits.mts";
import type { ChainClient } from "./funding.mts";
import { AMOY, type Place } from "./places.mts";
import { untraced } from "./evidence.mts";
import type { Context, Person } from "./scenarios.mts";
import type { Item, Token } from "./shop.mts";

type Json = Record<string, unknown>;
/** Where a page asks for the price and the stock of what it sells. */
export const OFFERS = /\/v1\/purchase-offers$/;

/** The token that a page was last told somebody holds: see `seesOwner`. */
const HELD = new WeakMap<Page, { token: Token; owner: string }>();

/**
 * Replaces the answers to the page's requests to `path` with what `change` makes of the real ones, until the function it
 * returns is called. `change` can also give a status, for a server that fails. Where the site itself fails, the page gets
 * that: what is made up is one thing about an answer, never the answer.
 */
export async function stage(page: Page, path: RegExp | ((url: URL) => boolean), change: ((real: Json) => Json) | { status: number }): Promise<() => Promise<void>> {
  const matches = (url: URL) => (typeof path === "function" ? path(url) : path.test(url.pathname));
  const handler = guarded(async (route: Route) => {
    if (typeof change !== "function") return route.fulfill({ status: change.status, json: { ok: false, message: "staged by the test" } });
    // A page that was told who holds a token is still told so here: this answers instead of what told it.
    const held = HELD.get(page);
    if (held && /\/v1\/nfts$/.test(new URL(route.request().url()).pathname)) {
      const body = await nftsAsHeld(route, held.token, held.owner);
      return body ? route.fulfill({ status: 200, json: change(body) }) : route.abort();
    }
    const real = await route.fetch();
    const body = (await real.json().catch(() => null)) as Json | null;
    return real.ok() && body ? route.fulfill({ status: 200, json: change(body) }) : route.fulfill({ response: real });
  });
  await page.route(matches, handler);
  return () => page.unroute(matches, handler);
}

type OfferRow = { asset?: { contract?: string; token?: { itemId?: string } }; quotes?: { quoted?: number; amount?: string }[] };
type StoreRow = { contractAddress?: string; itemId?: string; manaWei?: string; priceCredits?: number };
/**
 * The site's answers with an item off sale, or at `times` its price, in tenths: where the page reads its price, and where it
 * looks again right before it pays.
 */
export async function restage(page: Page, item: Item, to: "gone" | { tenths: number }): Promise<void> {
  await stagePrice(page, item, to);
}
export async function stagePrice(page: Page, item: Item, to: "gone" | { tenths: number }): Promise<() => Promise<void>> {
  const is = (contract?: string, itemId?: string) => contract?.toLowerCase() === item.contract.toLowerCase() && itemId === item.itemId;
  const wei = (amount: string) => String((BigInt(amount) * BigInt(to === "gone" ? 10 : to.tenths)) / 10n);
  const credits = (n: number) => Math.ceil((n * (to === "gone" ? 10 : to.tenths)) / 10);
  const offers = await stage(page, OFFERS, (body) => ({
    ...body,
    offers: ((body.offers as OfferRow[]) ?? []).map((o, index) => {
      if (!is(o.asset?.contract, o.asset?.token?.itemId)) return o;
      if (to === "gone") return { index, error: "Bad Request", message: "This item is no longer available" };
      return { ...o, quotes: o.quotes?.map((q) => ({ ...q, ...(q.quoted === undefined ? {} : { quoted: credits(q.quoted) }), ...(q.amount === undefined ? {} : { amount: wei(q.amount) }) })) };
    }),
  }));
  const catalog = await stage(page, /\/v3\/catalog\/unified$/, (body) => {
    const rows = ((body.data as StoreRow[]) ?? []).filter((r) => to !== "gone" || !is(r.contractAddress, r.itemId));
    return { ...body, data: rows.map((r) => (is(r.contractAddress, r.itemId) ? { ...r, ...(r.manaWei ? { manaWei: wei(r.manaWei) } : {}), ...(r.priceCredits ? { priceCredits: credits(r.priceCredits) } : {}) } : r)), total: rows.length };
  });
  return async () => { await offers(); await catalog(); };
}

/** A request to a chain's RPC. */
type Call = { id?: unknown; method?: string; params?: [{ to?: string; data?: string }?] };
/** The answer to `call` when it asks for the MANA of `who`, as if that were `wei`, or null. */
export function manaAnswer(call: Call | null, who: Hex, wei: bigint, { mana }: Pick<Place, "mana"> = AMOY): Json | null {
  const { to, data } = call?.params?.[0] ?? {};
  const asks = encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [who] });
  if (call?.method !== "eth_call" || to?.toLowerCase() !== mana || data?.toLowerCase() !== asks.toLowerCase()) return null;
  return { jsonrpc: "2.0", id: call.id, result: toHex(wei, { size: 32 }) };
}
/** The page of `x` reads what `says` answers a call to `to` with `data` there, where it answers, whatever the chain holds:
 * from the chain's RPC, and through `x`'s wallet. */
export async function seesOnChain(x: Person, at: Place, says: (to: string, data: Hex) => Hex | null): Promise<void> {
  if (!x.wallet.holds) throw new Error("what a chain holds is only staged in a run that sends nothing");
  x.wallet.reads.push((chainId, to, data) => (chainId === at.chain.id ? says(to, data) : null));
  await x.page.route((url) => at.rpc.test(url.origin + url.pathname), guarded((route) => {
    const call = route.request().method() === "POST" ? (route.request().postDataJSON() as Call | null) : null;
    const [asked] = call?.params ?? [];
    const result = call?.method === "eth_call" && asked?.to && asked.data ? says(asked.to.toLowerCase(), asked.data as Hex) : null;
    return result ? route.fulfill({ json: { jsonrpc: "2.0", id: call!.id, result } }) : route.fallback();
  }));
}
/** The page of `x` sees that it lets `spender` spend `wei` of its MANA. */
export const seesAllowance = (x: Person, spender: string, wei: bigint, at: Place, of: Person = x): Promise<void> => {
  const asked = encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [of.address, spender as Hex] }).toLowerCase();
  return seesOnChain(x, at, (to, data) => (to === at.mana && data.toLowerCase() === asked ? toHex(wei, { size: 32 }) : null));
};
/** The page of `x` gets the gas that `takes` says where it asks what a call of its own to `contract` would take. */
async function seesGas(x: Person, at: Place, contract: string, takes: (data: string) => bigint | undefined): Promise<void> {
  if (!x.wallet.holds) throw new Error("what a call takes is only staged in a run that sends nothing");
  await x.page.route((url) => at.rpc.test(url.origin + url.pathname), guarded((route) => {
    const call = route.request().method() === "POST" ? route.request().postDataJSON() as { id?: unknown; method?: string; params?: { from?: string; to?: string; data?: string }[] } | null : null;
    const tx = call?.method === "eth_estimateGas" ? call.params?.[0] : undefined;
    const gas = tx?.from?.toLowerCase() === x.address.toLowerCase() && tx.to?.toLowerCase() === contract.toLowerCase() ? takes(tx.data?.toLowerCase() ?? "") : undefined;
    return gas ? route.fulfill({ json: { jsonrpc: "2.0", id: call!.id, result: toHex(gas) } }) : route.fallback();
  }));
}
/** What a first permission to spend Ethereum's MANA takes on Sepolia, near enough for a review that nobody pays. */
const PERMISSION_GAS = 130_000n;
/** After `seesAllowance` at zero: the page of `x` gets an answer where it asks what allowing `wei` would take. The node
 * refuses it while the chain still has another permission there, which MANA on Ethereum doesn't change in one go. */
export const seesPermissionGas = (x: Person, spender: string, wei: bigint, at: Place): Promise<void> => {
  const asked = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender as Hex, wei] }).toLowerCase();
  return seesGas(x, at, at.mana, (data) => (data === asked ? PERMISSION_GAS : undefined));
};
/** What renting a LAND for a day takes on Sepolia, near enough for a review that nobody pays. */
const RENT_GAS = 1_100_000n;
/** After a staged rental listing of `token`: the page of `x` gets an answer where it asks what renting it for a day would take.
 * The node refuses it, since the owner never let the Rentals contract take the token on chain. */
export const seesRentGas = (x: Person, at: Place, token: Token): Promise<void> =>
  seesGas(x, at, SEPOLIA_RENTALS, (data) => {
    const call = callIn(data);
    if (call?.name !== "acceptListing") return undefined;
    const [listing, , , days] = call.args as [{ contractAddress: string; tokenId: bigint }, string, bigint, bigint];
    return isToken({ nft: { contractAddress: listing.contractAddress, tokenId: String(listing.tokenId), owner: "" } }, token) && days === 1n ? RENT_GAS : undefined;
  });
/** The page of `x` sees that `owner` lets `operator` move its tokens of `contract`. */
export const seesApproval = (x: Person, at: Place, { contract, owner, operator }: { contract: string; owner: Hex; operator: string }): Promise<void> => {
  const asked = encodeFunctionData({ abi: erc721Abi, functionName: "isApprovedForAll", args: [owner, operator as Hex] }).toLowerCase();
  return seesOnChain(x, at, (to, data) => (to === contract.toLowerCase() && data.toLowerCase() === asked ? toHex(1, { size: 32 }) : null));
};
export type NftRow = { nft: { contractAddress: string; tokenId: string; owner: string; activeOrderId?: string }; order?: unknown };
export type Nfts = { data: NftRow[]; total?: number };
export const isToken = ({ nft }: NftRow, { contract, tokenId }: Token) => nft.contractAddress.toLowerCase() === contract.toLowerCase() && nft.tokenId === tokenId;
/** The site's answer to a page that asks for tokens, as if `owner` held `token`, whoever does: on its own, among what `owner`
 * has, and not among what others have. Null when the site itself fails. */
export async function nftsAsHeld(route: Route, token: Token, owner: string): Promise<Nfts | null> {
  const read = async (options?: { url: string }) => {
    const real = await route.fetch(options);
    const body = (await real.json().catch(() => null)) as Nfts | null;
    return real.ok() && body?.data ? body : null;
  };
  const url = new URL(route.request().url());
  const q = url.searchParams;
  const asks = (name: string, value: string) => !q.has(name) || q.get(name)!.toLowerCase() === value.toLowerCase();
  const body = await read();
  if (!body) return null;
  const held = (r: NftRow) => ({ ...r, nft: { ...r.nft, owner: owner.toLowerCase() } });
  let data = body.data.map((r) => (isToken(r, token) ? held(r) : r));
  if (q.has("owner") && !asks("owner", owner)) data = data.filter((r) => !isToken(r, token));
  // The site leaves it out of what `owner` has, so its own record of it is asked for.
  else if (q.has("owner") && asks("contractAddress", token.contract) && asks("tokenId", token.tokenId) && !data.some((r) => isToken(r, token))) {
    const row = (await read({ url: `${url.origin}${url.pathname}?${new URLSearchParams({ contractAddress: token.contract, tokenId: token.tokenId })}` }))?.data.find((r) => isToken(r, token));
    if (row) data = [held(row), ...data];
  }
  return { ...body, data, ...(typeof body.total === "number" ? { total: body.total + data.length - body.data.length } : {}) };
}
/** The page of `x` sees that `owner` holds `token`, whoever does. */
export async function seesOwner(x: Person, at: Place, token: Token, owner: Hex): Promise<void> {
  HELD.set(x.page, { token, owner });
  await x.page.route((url) => /\/v1\/nfts$/.test(url.pathname), guarded(async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const body = await nftsAsHeld(route, token, owner);
    return body ? route.fulfill({ json: body }) : route.abort();
  }));
  const asked = encodeFunctionData({ abi: erc721Abi, functionName: "ownerOf", args: [BigInt(token.tokenId)] }).toLowerCase();
  await seesOnChain(x, at, (to, data) => (to === token.contract.toLowerCase() && data.toLowerCase() === asked ? pad(owner, { size: 32 }) : null));
}
const RECORDS = parseAbi(["function registry() view returns (address)", "function domainNameHash() view returns (bytes32)", "function owner(bytes32 node) view returns (address)", "function reclaim(uint256 tokenId, address owner)"]);
/** What handing over a NAME's record and the NAME take, near enough for a review that nobody pays. */
const NAME_GAS = { record: 60_000n, transfer: 120_000n };
/** After `seesOwner`: the page of `x` also sees that it controls the NAME's ENS record, and gets an answer where it asks what
 * the two calls that give the NAME to `to` would take. The node refuses both for an account that doesn't hold it. */
export async function seesNameRecord(x: Person, at: Place, name: Token, to: Hex, chain: ChainClient): Promise<void> {
  const contract = name.contract.toLowerCase() as Hex;
  const id = BigInt(name.tokenId);
  const [registry, domain] = await Promise.all([
    chain.readContract({ address: contract, abi: RECORDS, functionName: "registry" }),
    chain.readContract({ address: contract, abi: RECORDS, functionName: "domainNameHash" }),
  ]);
  const node = keccak256(concatHex([domain, toHex(id, { size: 32 })]));
  const asked = encodeFunctionData({ abi: RECORDS, functionName: "owner", args: [node] }).toLowerCase();
  await seesOnChain(x, at, (where, data) => (where === registry.toLowerCase() && data.toLowerCase() === asked ? pad(x.address, { size: 32 }) : null));
  const gas = new Map([
    [encodeFunctionData({ abi: RECORDS, functionName: "reclaim", args: [id, to] }).toLowerCase(), NAME_GAS.record],
    [encodeFunctionData({ abi: erc721Abi, functionName: "safeTransferFrom", args: [x.address, to, id] }).toLowerCase(), NAME_GAS.transfer],
  ]);
  await seesGas(x, at, contract, (data) => gas.get(data));
}
/** What My store reads of a creator, and the parameter that names it. */
const BY_CREATOR: Record<string, string> = { "/shop-api/v1/collections": "creator", "/shop-api/v3/catalog/items": "creator", "/shop-api/v1/coupons": "signer" };
/** The page of `x` sees what `creator` made as its own: its collections, their items and its discounts. `reads`: what the
 * Builder tells that creator alone, which My store's buttons come from. `origin`: the site's, the only one answered for. */
export async function seesAsCreator(x: Person, creator: Hex, reads: NonNullable<Context["creatorReads"]>, origin: string): Promise<void> {
  if (!x.wallet.holds) throw new Error("who made a collection is only staged in a run that sends nothing");
  const [own, real] = [x.address.toLowerCase(), creator.toLowerCase()];
  const asOwn = (body: string) => body.replace(new RegExp(real, "gi"), own);
  const builder = (url: URL) => /^\/builder-api\/v1\/(0x[\da-f]{40})\/(items|collections)$/i.exec(url.pathname);
  await x.page.route((url) => url.origin === origin && builder(url)?.[1]!.toLowerCase() === own, guarded(async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const url = new URL(route.request().url());
    return route.fulfill({ status: 200, contentType: "application/json", body: asOwn(JSON.stringify(await reads(builder(url)![2] as "items" | "collections", url.search))) });
  }));
  const asks = (url: URL) => url.origin === origin && Object.hasOwn(BY_CREATOR, url.pathname) && url.searchParams.get(BY_CREATOR[url.pathname]!)?.toLowerCase() === own;
  await x.page.route(asks, guarded(async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const url = new URL(route.request().url());
    url.searchParams.set(BY_CREATOR[url.pathname]!, real);
    const answer = await route.fetch({ url: url.href });
    if (!answer.ok()) return route.fulfill({ response: answer });
    return route.fulfill({ status: 200, contentType: "application/json", body: asOwn(await answer.text()) });
  }));
}
/** Only this account's fee balance, in a window that cannot send. */
export async function seesGasBalance(x: Person, at: Place, wei: bigint) {
  if (!x.wallet.holds) throw new Error("A fee balance can only be staged in a run that sends nothing");
  await x.page.route((url) => at.rpc.test(url.origin + url.pathname), guarded((route) => {
    const call = route.request().method() === "POST" ? route.request().postDataJSON() as { method?: string; params?: string[]; id?: unknown } | null : null;
    return call?.method === "eth_getBalance" && call.params?.[0]?.toLowerCase() === x.address.toLowerCase()
      ? route.fulfill({ json: { jsonrpc: "2.0", id: call.id, result: toHex(wei) } }) : route.fallback();
  }));
}

/** The page sees none of the testnet's coins in any wallet. */
export const seesNoCoins = (page: Page, at: Place): Promise<void> =>
  page.route((url) => at.rpc.test(url.origin + url.pathname), guarded((route) => {
    const call = route.request().method() === "POST" ? (route.request().postDataJSON() as (Call & { id: unknown }) | null) : null;
    return call?.method === "eth_getBalance" ? route.fulfill({ json: { jsonrpc: "2.0", id: call.id, result: "0x0" } }) : route.fallback();
  })).then(() => {});
/** The page sees `who` hold `wei` of MANA there, whatever it holds. */
export async function seesMana(page: Page, who: Hex, wei: bigint, at: Place = AMOY): Promise<void> {
  await page.route((url) => at.rpc.test(url.origin + url.pathname), guarded((route) => {
    const answer = route.request().method() === "POST" ? manaAnswer(route.request().postDataJSON() as Call | null, who, wei, at) : null;
    return answer ? route.fulfill({ json: answer }) : route.fallback();
  }));
}

/** Intercept just this account's balanceOf, leaving other reads on the same node alone. */
export async function watchMana(x: Person, wei: bigint, read: () => Promise<"balance" | "error">) {
  const matches = (url: URL) => AMOY.rpc.test(url.origin + url.pathname);
  const handler = guarded(async (route) => {
    const call = route.request().method() === "POST" ? route.request().postDataJSON() as Call : null;
    const answer = manaAnswer(call, x.address, wei);
    if (!answer) return route.fallback();
    return route.fulfill({ json: await read() === "balance" ? answer :
      { jsonrpc: "2.0", id: answer.id, error: { code: -32000, message: "Balance unavailable" } } });
  });
  await x.page.route(matches, handler);
  return () => x.page.unroute(matches, handler);
}

/** The page of `x` sees that it has no Credits, in place of the balance that the site gave it earlier. It is told at once, so
 * nothing that it does by itself comes before its balance. */
export const seesNoCredits = (x: Person, real: object): Promise<void> =>
  x.page.route((url) => url.pathname.toLowerCase().endsWith(`/users/${x.address.toLowerCase()}/credits`), guarded((route) =>
    (route.request().method() === "GET" ? route.fulfill({ json: { ...real, usd: { balanceCents: 0 } } }) : route.fallback()))).then(() => {});
/** The page of `x` sees that it has this many Credits, whatever it has. `grows`: and what it gets from then on. */
export async function seesCredits(x: Person, credits: number, grows = false): Promise<void> {
  let hidden: number | undefined;
  await stage(x.page, (url) => url.pathname.toLowerCase().endsWith(`/users/${x.address.toLowerCase()}/credits`), (body) => {
    const has = Number((body.usd as { balanceCents?: number | string } | undefined)?.balanceCents ?? 0);
    hidden ??= has - credits * CREDIT;
    return { ...body, usd: { balanceCents: grows ? has - hidden : credits * CREDIT } };
  });
}

/** `usdPriceCents`: the price. `creditsCents`: the part of it that Credits pay, when MANA pays the rest. */
type Line = { usdPriceCents: number; creditsCents?: number };
/**
 * Stands in for the site where the page of `x` asks it for the Credits of a purchase, of items at `price` each. So the site
 * holds none of them, and nothing takes the credit that the page gets: nobody signed it.
 */
export async function fakeCredits(x: Person, price: bigint): Promise<void> {
  if (!x.wallet.holds) throw new Error("a wallet that sends would pay for a purchase that fails: nobody signed its Credits");
  await x.page.route((url) => /\/credit-authorizations(\/(batch|cancel))?$/.test(url.pathname), guarded((route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as { items: Line[] } | { salts: string[] } | Line;
    if ("salts" in body) return route.fulfill({ json: { released: body.salts.length, retired: 0, spendableAtSeconds: null } });
    const lines = "items" in body ? body.items : [body];
    const paid = lines.map((l) => ({ all: l.usdPriceCents, credits: l.creditsCents ?? l.usdPriceCents }));
    const wei = String(paid.reduce((sum, { all, credits }) => sum + (price * BigInt(credits)) / BigInt(all), 0n));
    const credit = { id: toHex(crypto.getRandomValues(new Uint8Array(32))), amount: wei, availableAmount: wei, expiresAt: Math.floor(Date.now() / 1000) + 300, signature: toHex(0, { size: 65 }), contract: AMOY_CREDITS_MANAGER };
    // As the site charges for each: whole Credits, rounded up.
    const json = { credit, maxCreditedValue: wei, usdCents: paid.reduce((sum, { credits }) => sum + Math.ceil(credits / CREDIT) * CREDIT, 0), oracleRate: "0", lines };
    x.wallet.credits.push(Promise.resolve(issued(body, json)));
    return route.fulfill({ json });
  }));
}

/**
 * Lets the page of `x` really ask the site for the Credits of one purchase, once: of `item` alone, for `credits`. The site puts
 * them on hold for some minutes and gives them back. The wallet of such a run signs nothing, so nothing can spend them.
 * Everything else that the page would send stays cut. Gives how many such requests reached the site.
 */
export async function holdsOnce(x: Person, sites: string, item: { contract: string; itemId: string }, credits: () => number): Promise<() => number> {
  if (!x.wallet.holds || x.mail || x.wallet.standIn) throw new Error("Credits are only put on hold for a browser wallet that signs nothing");
  let asked = 0;
  await x.page.route((url) => url.origin === new URL(sites).origin && url.pathname === "/shop-api/v1/credit-authorizations/batch", guarded(async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    const body = request.postDataJSON() as { items?: (Line & { contractAddress?: string; itemId?: string; tradeId?: string; name?: string })[] };
    const [line, ...more] = body.items ?? [];
    if (asked || more.length || !line || line.tradeId || line.name || line.contractAddress?.toLowerCase() !== item.contract.toLowerCase() || line.itemId !== item.itemId ||
        !(line.usdPriceCents > 0) || Math.ceil((line.creditsCents ?? line.usdPriceCents) / CREDIT) !== credits()) return route.fallback();
    asked++;
    const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
    if (response.ok()) x.wallet.credits.push(Promise.resolve(issued(body, await response.json())));
    return route.fulfill({ response });
  }));
  return () => asked;
}

/** What the page sent the stand-in for the relay. */
export type Relayed = { from: string; to: string; data: string };
/** `refuses`: it says that it sent nothing, and the page may go on some other way. `silent`: no answer comes back, so the page
 * can't tell whether it was sent. */
export type RelayAnswers = "refuses" | "silent";

const TO_RELAY = (url: URL) => url.pathname.endsWith("/transactions");
/** The site's own relay answers again. */
export async function realRelay(x: Person): Promise<void> {
  if (x.wallet.holds) throw new Error(`${x.name}'s wallet signed calls for a stand-in, which the site's relay would send`);
  await x.page.unroute(TO_RELAY);
  delete x.wallet.standIn;
}

/**
 * Stands in for the relay in `x`'s window: what the page sends it goes nowhere. So `x`'s wallet signs calls for it, for real,
 * since the Shop checks who signed. Such a signature has no end date, so no trace is kept of the window.
 */
export async function fakeRelay(x: Person, answers: RelayAnswers): Promise<Relayed[]> {
  const got: Relayed[] = [];
  const standIn = await armSimulation(x);
  untraced.add(x.page);
  await x.page.route(TO_RELAY, guarded((route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const { from, params } = (route.request().postDataJSON() as { transactionData: { from: string; params: [string, string] } }).transactionData;
    got.push({ from, to: params[0], data: params[1] });
    standIn.got.push(params[1]);
    if (answers === "silent") return route.abort("connectionreset");
    return route.fulfill({ status: 503, json: { ok: false, error: "staged_refusal", message: "The relay can't send this now", code: "expectation_failed", not_sent: true } });
  }));
  return got;
}
