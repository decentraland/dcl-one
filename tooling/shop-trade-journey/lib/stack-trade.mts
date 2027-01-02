import { createPublicClient, http } from "viem";
import type { Wanted } from "./wallet.mts";
import type { ChainClient } from "./funding.mts";
import type { Notice } from "./notifications.mts";
import { AMOY } from "./places.mts";
import { readOnly } from "./stack-forks.mts";
import { requireTrade as check, tradePath } from "./stack-intent.mts";
import { planFor } from "./stack-plan.mts";
import { relayOrigin, relayPath } from "./stack-send.mts";

export type TradeId = "UC-11b" | "UC-18a";
type Stop = () => never;

// Sites normally primes the flag file on its server, which is offline in this lane.
export function declareMarketplace(sites: string) {
  if (window === window.top && location.origin === sites)
    Object.assign(window, { __SHOP_FLAGS__: { marketplaceFeatures: true } });
}

export function tradeSource(id: TradeId, sites: string, collection: string, who: "a" | "b",
    url: string, main: boolean, enabled: boolean, step: number) {
  const part = planFor(id)[step];
  check(enabled && main && part?.actor === who);
  const suffix = part.action === "listing" ? "/sell" : part.action === "accept" ? "/bids" : "";
  check(url === sites + "/shop/token/" + collection.toLowerCase() + "/1" + suffix);
  return step === 0 ? tradePath : relayPath;
}

const reads = new Set(["/rpc/amoy", "/rpc/sepolia", "/shop-api/v1/purchase-offers",
  "/shop-api/v1/profiles/faces", "/content/entities/active"]);

export function tradeRead(sites: string, method: string, url: URL) {
  return method === "GET" || method === "HEAD" ||
    (method === "POST" && url.origin === sites && reads.has(url.pathname) && url.href === sites + url.pathname);
}

export function tradeRequest(sites: string, path: string, method: string, url: string,
    entries: { name: string; value: string }[], data: Buffer | null) {
  check((path === tradePath || path === relayPath) && method === "POST" && url === sites + path &&
    data && data.length <= 8192);
  const headers: Record<string, string> = {};
  const all = new Map<string, string>();
  for (const { name, value } of entries) {
    const key = name.toLowerCase();
    check(!all.has(key) && !key.startsWith("x-local-") && !["transfer-encoding","content-encoding"].includes(key));
    all.set(key, value);
    if (key.startsWith("x-identity-")) {
      check(path === tradePath && /^x-identity-(timestamp|metadata|auth-chain-[0-2])$/.test(key));
      headers[key] = value;
    }
  }
  check(all.get("origin") === sites && all.get("content-type") === "application/json" &&
    (!all.has("content-length") || all.get("content-length") === String(data.length)));
  const body = JSON.parse(data.toString());
  check(data.equals(Buffer.from(JSON.stringify(body))));
  return { headers, body };
}

export function tradeNotices(id: TradeId, state: "open" | "sold", sites: string, collection: string, a: Notice[], b: Notice[]) {
  const offer = id === "UC-18a", sold = state === "sold";
  const token = sites + "/shop/contracts/" + collection.toLowerCase() + "/tokens/1";
  function matches(list: Notice[], type: string, title: string, url = token) {
    const found = list.filter(n => n.type === type);
    check(found.length === 1 && found[0].id && found[0].metadata.title === title && found[0].metadata.link === url);
    return found[0];
  }
  const both = [...a, ...b];
  check(new Set(both.map(n => n.id)).size === both.length);
  check(a.length === Number(offer) + Number(sold) && b.length === Number(offer && sold));
  if (offer) check(matches(a, "bid_received", "Bid Received", sites + "/shop/account?section=bids").metadata.price === String(10n ** 18n));
  if (sold) matches(a, "item_sold", "Item Sold");
  if (offer && sold) matches(b, "bid_accepted", "Bid Accepted");
}

export function tradeWallet(wallet: { signsIn?: boolean }, stop: Stop) {
  return Object.assign(wallet, { wanted: [] as Wanted[], sent: [], submissions: 0, sendOwn: stop, request: stop });
}

// Only the private transport below can call the fork. Helpers that pick a default client fail here.
export function guardedReads(sites: string, port: number, stop: Stop): typeof fetch {
  relayOrigin(sites, port);
  const send = globalThis.fetch;
  return async (input, init) => {
    if (typeof input !== "string" || (init?.method ?? "GET") !== "GET" || init?.body) return stop();
    const url = new URL(input);
    if (url.origin !== sites || url.username || url.password || url.hash ||
        !(url.pathname.startsWith("/shop-api/") || input === sites + "/notifications/notifications?limit=50")) return stop();
    return send(url.href, { ...init, redirect: "error" });
  };
}

export function tradeChain(sites: string, port: number, stop: Stop): ChainClient {
  const url = relayOrigin(sites, port) + "/rpc/amoy";
  const send = globalThis.fetch;
  const verify = () => {
    if (client.chain.id !== 80002 || client.transport.url !== url || client.transport.type !== "http") stop();
  };
  const client = createPublicClient({ chain: { ...AMOY.chain }, transport: http(url, {
    retryCount: 0, fetchFn: async (target, options) => {
      verify();
      if (target !== url || options?.method !== "POST" || typeof options.body !== "string") return stop();
      try {
        const { method, params } = JSON.parse(options.body);
        await readOnly(async () => null)(method, params);
      } catch { return stop(); }
      return send(url, { ...options, redirect: "error" });
    },
  }) });
  verify();
  Object.freeze(client.chain);
  Object.freeze(client.transport);
  // topUp starts with getChainId. The fork identity is verified separately through the gateway.
  return Object.freeze({ ...client, getChainId: stop });
}
