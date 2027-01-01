import { randomBytes } from "node:crypto";
import { keccak256, parseEther, verifyTypedData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { draft, one, same, type Fields } from "./amoy-intent.mts";
import { limits, requireAmoy as need } from "./amoy-limits.mts";
import type { Pins } from "./amoy-chain.mts";
import { AMOY } from "./places.mts";
import { signedHeaders } from "./signed.mts";
import { keyFrom } from "./wallet.mts";
import { readCreditsProblem } from "./credits.mts";

export function tradeId(id: unknown): string {
  need(typeof id === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id));
  return id;
}

async function read<T>(t: Pins, path: string): Promise<T> {
  const response = await fetch(t.origin + "/shop-api/v1/" + path, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("email-market-unavailable");
  }
  return response.json();
}

export async function inspectBook(t: Pins, track: (id: string) => void) {
  const { id, collection, token } = t;
  if (limits[id].credits) {
    need(!await readCreditsProblem(t.origin));
    if (id === "UC-04e" || id === "UC-07k") {
      const { packs } = await read<{ packs: Fields[] }>(t, "packs");
      const pack = packs.find(p => p.id === "credits_usd_5");
      need(pack?.credits === 50 && pack.usd === 5 && packs.every(p => Number(p.usd) >= 5));
    }
  }
  if (["buy", "credits"].includes(limits[id].actions.at(-1)!)) {
    const { data } = await read<{ data: Fields[] }>(t, "items?contractAddress=" + collection + "&isOnSale=true&first=100");
    for (const item of t.items) need(data.some(r => String(r.contractAddress).toLowerCase() === collection.toLowerCase() &&
      r.itemId === item && r.price === String(one) && !r.tradeId && Number(r.available) > 0 && r.priceCurrency === "MANA"), "item price or stock");
    return;
  }
  if (id === "UC-21f") return;
  const query = "contractAddress=" + collection + "&tokenId=" + token;
  const { data } = await read<{ data: { nft: Fields; order?: Fields }[] }>(t, "nfts?" + query);
  const { nft, order } = data[0];
  need(data.length === 1 && nft.tokenId === token);
  same(nft.contractAddress, collection);
  need(String(nft.owner).toLowerCase() === (["UC-11g", "UC-16h", "UC-17c"].includes(id) ? t.other : t.account).toLowerCase(), "token owner");
  if (order) track(tradeId(order.tradeId));
  if (id === "UC-14c" || id === "UC-15c") {
    need(order?.status === "open" && order.chainId === 80002 && order.price === String(id === "UC-14c" ? one : parseEther("1.5")), "listing price or status");
    same(order.marketplaceAddress, AMOY.marketplace);
    const { data: trade } = await read<{ data: Fields }>(t, "trades/" + tradeId(order.tradeId));
    same(trade.signer, t.account);
    need(trade.status === "open" && keccak256(trade.signature as Hex) === t.orderHash, "listing signature");
  } else need(!order, "open listing");
  const offers = await read<{ data: { results: Fields[] } }>(t, "bids?" + query + "&status=open&limit=100");
  need(offers.data.results.length === 0, "open offer");
}

export function counterparty(t: Pins, env: NodeJS.ProcessEnv) {
  const role = ["UC-11g", "UC-16h", "UC-17c"].includes(t.id) ? "E2E_SELLER_KEY" :
    ["UC-18c", "UC-20e"].includes(t.id) ? "E2E_BUYER_KEY" : undefined;
  if (role) same(privateKeyToAccount(keyFrom(env, role)).address, t.other);
}

// A or B authenticates exactly one creation. There is no approval, funding or retry path for that wallet.
export function setupTrade(t: Pins, env: NodeJS.ProcessEnv, check: () => Promise<void>, track: (id: string) => void) {
  let used = false;
  return async () => {
    const listing = t.id === "UC-11g";
    need(!used && (listing || t.id === "UC-18c"));
    used = true;
    const key = keyFrom(env, listing ? "E2E_SELLER_KEY" : "E2E_BUYER_KEY");
    const wallet = privateKeyToAccount(key);
    same(wallet.address, t.other);
    const now = Math.floor(Date.now() / 1000);
    const { typed, post, times } = draft({ ...t, account: t.other, signerIndex: t.otherIndex },
      listing ? "list" : "offer", String(now), "0x" + randomBytes(32).toString("hex"));
    await check();
    const signature = await wallet.signTypedData(typed as never);
    need(await verifyTypedData({ ...typed, signature, address: t.other } as never));
    const body = post(signature, times);
    const path = "/v1/trades";
    const method = "POST";
    await check();
    const headers = await signedHeaders(key, method, path, Date.now(), { signer: "dcl:marketplace", intent: "dcl:create-trade" });
    const res = await fetch(t.origin + "/shop-api" + path, {
      method, redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const result = await res.json() as { ok: boolean; data: Fields };
    need(res.status === 201 && result.ok === true);
    const id = tradeId(result.data.id);
    track(id);
    t.orderHash = keccak256(signature);
    await shownByShop(t, listing, id);
  };
}

/** A page that opens before the Shop answers with a new trade doesn't read it again. So it is waited for first, until three
 * reads in a row have it: one server can have it before another. */
export async function shownByShop(t: Pins, listing: boolean, id: string, time = { now: Date.now, pause: (ms: number) => new Promise<void>(done => setTimeout(done, ms)) }) {
  const query = "contractAddress=" + t.collection + "&tokenId=" + t.token, until = time.now() + 60_000;
  const has = async () => listing
    ? (await read<{ data: { order?: Fields }[] }>(t, "nfts?" + query)).data[0]?.order?.tradeId === id
    : (await read<{ data: { results: Fields[] } }>(t, "bids?" + query + "&status=open&limit=100")).data.results.some(offer => offer.tradeId === id);
  for (let seen = 0; seen < 3;) {
    need(time.now() < until, "new trade not shown by the Shop");
    seen = await has().catch(() => false) ? seen + 1 : 0;
    await time.pause(500);
  }
}
