// The problems a scenario stages: one answer of the site replaced in one window, before the page reads it. Nothing staged
// ever reaches the site.
import type { Page, Route } from "playwright-core";
import { encodeFunctionData, erc20Abi, toHex, type Hex } from "viem";
import { guarded } from "./browser.mts";
import { AMOY_MANA } from "./contracts.mts";
import { untraced } from "./evidence.mts";
import type { Person } from "./scenarios.mts";
import type { Item } from "./shop.mts";

type Json = Record<string, unknown>;
/** Where a page asks for the price and the stock of what it sells. */
export const OFFERS = /\/v1\/purchase-offers$/;

/**
 * Replaces the answers to the page's requests to `path` with what `change` makes of the real ones, until the function it
 * returns is called. `change` can also give a status, for a server that fails. Where the site itself fails, the page gets
 * that: what is made up is one thing about an answer, never the answer.
 */
export async function stage(page: Page, path: RegExp | ((url: URL) => boolean), change: ((real: Json) => Json) | { status: number }): Promise<() => Promise<void>> {
  const matches = (url: URL) => (typeof path === "function" ? path(url) : path.test(url.pathname));
  const handler = guarded(async (route: Route) => {
    if (typeof change !== "function") return route.fulfill({ status: change.status, json: { ok: false, message: "staged by the test" } });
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
  const is = (contract?: string, itemId?: string) => contract?.toLowerCase() === item.contract.toLowerCase() && itemId === item.itemId;
  const wei = (amount: string) => String((BigInt(amount) * BigInt(to === "gone" ? 10 : to.tenths)) / 10n);
  const credits = (n: number) => Math.ceil((n * (to === "gone" ? 10 : to.tenths)) / 10);
  await stage(page, OFFERS, (body) => ({
    ...body,
    offers: ((body.offers as OfferRow[]) ?? []).map((o, index) => {
      if (!is(o.asset?.contract, o.asset?.token?.itemId)) return o;
      if (to === "gone") return { index, error: "Bad Request", message: "This item is no longer available" };
      return { ...o, quotes: o.quotes?.map((q) => ({ ...q, ...(q.quoted === undefined ? {} : { quoted: credits(q.quoted) }), ...(q.amount === undefined ? {} : { amount: wei(q.amount) }) })) };
    }),
  }));
  await stage(page, /\/v3\/catalog\/unified$/, (body) => {
    const rows = ((body.data as StoreRow[]) ?? []).filter((r) => to !== "gone" || !is(r.contractAddress, r.itemId));
    return { ...body, data: rows.map((r) => (is(r.contractAddress, r.itemId) ? { ...r, ...(r.manaWei ? { manaWei: wei(r.manaWei) } : {}), ...(r.priceCredits ? { priceCredits: credits(r.priceCredits) } : {}) } : r)), total: rows.length };
  });
}

/** A request to a chain's RPC. */
type Call = { id?: unknown; method?: string; params?: [{ to?: string; data?: string }?] };
/** The answer to `call` when it asks for the MANA of `who`, as if that were `wei`, or null. */
export function manaAnswer(call: Call | null, who: Hex, wei: bigint): Json | null {
  const { to, data } = call?.params?.[0] ?? {};
  const asks = encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [who] });
  if (call?.method !== "eth_call" || to?.toLowerCase() !== AMOY_MANA || data?.toLowerCase() !== asks.toLowerCase()) return null;
  return { jsonrpc: "2.0", id: call.id, result: toHex(wei, { size: 32 }) };
}
/** The page sees `who` hold `wei` of MANA on Amoy, whatever it holds. */
export async function seesMana(page: Page, who: Hex, wei: bigint): Promise<void> {
  await page.route((url) => url.pathname.endsWith("/amoy"), guarded((route) => {
    const answer = route.request().method() === "POST" ? manaAnswer(route.request().postDataJSON() as Call | null, who, wei) : null;
    return answer ? route.fulfill({ json: answer }) : route.fallback();
  }));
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
  const standIn = (x.wallet.standIn = { signed: [], got: [] as string[] });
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
