import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { createShopClient } from "@shop/api/shop";
import { fetchTransport } from "@web-core/auth/shopRequest";
import { REMOTE_FLAG, remoteFlagVariant } from "@dcl/one-ui/apps/shop/remote-flags";

import { resetDappsFlags } from "../feature-flags.server";
import { serverShopApiMode } from "./mode";
import { defaultShopSeo, type PrimedQuery } from "./pages";
import { loadShopPage, readBodyThenWait, serverShopClient, SHOP_SSR_READ_MS, SHOP_SSR_SHARE_MS, SHOP_SSR_STALE_MS } from "./pages.server";
import { LAND_NETWORKS } from "@shop/land/contracts";

const C = "0xabc0000000000000000000000000000000000001";

type Route = { path: string; status?: number; body: unknown };

/** A node that answers the given paths (query ignored) and records every URL asked for. */
function node(routes: Route[]) {
  const asked: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    asked.push(url.pathname + url.search);
    const hit = routes.find((r) => r.path === url.pathname);
    if (!hit) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    return new Response(JSON.stringify(hit.body), { status: hit.status ?? 200 });
  }) as typeof fetch;
  return { asked, fetchImpl, client: createShopClient({ base: "http://node.test", mode: "canonical", signer: null, transport: fetchTransport(fetchImpl) }) };
}

const request = (path: string) => new Request(`https://sites.test${path}`);
const now = () => 1_700_000_000_000;
/** The page's own primed reads, without the campaign's (a route these tests leave unanswered reads as a failure). */
const own = (queries: PrimedQuery[]) => queries.filter(([key]) => !String(key[0]).startsWith("shop-campaign"));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("when two Shop loaders overlap with different flag answers", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("should keep each listing and variant on the request that loaded it", async () => {
    const flag = `dapps-${REMOTE_FLAG.creatorSales}`;
    const variant = `dapps-${REMOTE_FLAG.myStore}`;
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const row = {
      listingType: "primary", source: "native", contractAddress: C, itemId: "1",
      name: "Discounted hat", priceCredits: 14, compareAtCredits: 20,
    };
    let listingReads = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.searchParams.get("sortBy") === "newest" && ++listingReads === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return Response.json({ data: [row], total: 1 });
    });
    const input = { request: request("/shop/overview"), params: {}, now, env: { CATALYST_URL: "https://flag-isolation.test" } };
    const first = loadShopPage("overview", { ...input, flags: { [flag]: true }, flagVariants: { [variant]: "first" } });
    await firstStarted.promise;
    const second = loadShopPage("overview", { ...input, flags: { [flag]: false }, flagVariants: { [variant]: "second" } });
    releaseFirst.resolve();
    const [on, off] = await Promise.all([first, second]);
    const listings = (page: typeof on) => page.data.queries.find(([key]) => key[0] === "overview-listings")?.[1];
    expect(listings(on)).toMatchObject({ items: [{ name: "Discounted hat", compareAtCredits: 20 }] });
    expect(listings(off)).toMatchObject({ items: [{ name: "Discounted hat", compareAtCredits: undefined }] });
    expect(listingReads).toBe(2);
    expect(on.data.featureFlagVariants).toEqual({ [variant]: "first" });
    expect(off.data.featureFlagVariants).toEqual({ [variant]: "second" });
    expect(remoteFlagVariant(REMOTE_FLAG.myStore)).toBeNull();
  });
});

const ITEM_ROUTES: Route[] = [
  { path: "/shop-api/v1/items", body: { data: [{ name: "Pirate Hat", thumbnail: "https://img.test/hat.png", creator: "0x1", rarity: "rare", category: "wearable", chainId: 137, network: "MATIC", available: 3, data: { wearable: { description: " A hat for pirates. " } } }], total: 1 } },
  { path: "/shop-api/v1/collections", body: { data: [{ contractAddress: C, name: "Sea Things", creator: "0x1" }], total: 1 } },
  { path: "/shop-api/v3/catalog/unified", body: { data: [], total: 0 } },
];

describe("the item page's SSR data", () => {
  it("reads the public item facts over the canonical /shop-api and primes them under the page's keys", async () => {
    const { asked, client } = node(ITEM_ROUTES);
    const { data, status } = await loadShopPage("itemDetail", { request: request(`/shop/item/${C.toUpperCase().replace("0X", "0x")}/7`), params: { contractAddress: C.toUpperCase().replace("0X", "0x"), itemId: "7" }, client, now, env: {} });
    expect(status).toBe(200);
    expect(asked.every((u) => u.startsWith("/shop-api/"))).toBe(true);
    expect(data.queries.map(([key]) => key)).toEqual([
      ["shop-item", C, "7", "primary"],
      ["item-meta", C, "7"],
      ["collection-meta", C],
    ]);
    expect(data.queries.find(([key]) => key[0] === "item-meta")?.[1]).toMatchObject({ description: "A hat for pirates." });
    // The description comes with the item's metadata: no catalogue read for it.
    expect(asked.some((u) => u.startsWith("/shop-api/v2/catalog"))).toBe(false);
    expect(data.queries.every(([, , at]) => at === now())).toBe(true);
    // The creator's sale only: a resale is the Marketplace's, decided on the client for a web3 session.
    const unified = asked.filter((u) => u.startsWith("/shop-api/v3/catalog/unified"));
    expect(unified.length).toBeGreaterThan(0);
    expect(unified.every((u) => new URLSearchParams(u.split("?")[1]).get("listingType") === "primary")).toBe(true);
    expect(data.seo).toMatchObject({
      title: "Pirate Hat",
      description: "A hat for pirates.",
      image: "https://img.test/hat.png",
      canonical: `https://sites.test/shop/item/${C}/7`,
      noindex: false,
    });
  });

  it("an item no read knows is a 404, but an index outage is not", async () => {
    const empty = node([
      { path: "/shop-api/v1/items", body: { data: [], total: 0 } },
      { path: "/shop-api/v3/catalog/unified", body: { data: [], total: 0 } },
      { path: "/shop-api/v1/collections", body: { data: [], total: 0 } },
    ]);
    const missing = await loadShopPage("itemDetail", { request: request(`/shop/item/${C}/9`), params: { contractAddress: C, itemId: "9" }, client: empty.client, now, env: {} });
    expect(missing.status).toBe(404);
    expect(missing.data.seo.noindex).toBe(true);

    const down = node([
      { path: "/shop-api/v1/items", status: 503, body: { error: "unavailable", source: "nft-indexer" } },
      { path: "/shop-api/v3/catalog/unified", status: 503, body: { error: "unavailable", source: "trades" } },
    ]);
    const outage = await loadShopPage("itemDetail", { request: request(`/shop/item/${C}/9`), params: { contractAddress: C, itemId: "9" }, client: down.client, now, env: {} });
    expect(outage.status).toBe(200);
    expect(outage.data.queries.map(([key]) => key[0])).not.toContain("item-meta");
  });

  it("a malformed address is a 404 without asking the node", async () => {
    const { asked, client } = node(ITEM_ROUTES);
    const res = await loadShopPage("itemDetail", { request: request("/shop/item/nope/1"), params: { contractAddress: "nope", itemId: "1" }, client, now, env: {} });
    expect(res.status).toBe(404);
    expect(asked).toEqual([]);
  });

  it("a token page reads the token and names it", async () => {
    const { client } = node([
      ...ITEM_ROUTES,
      { path: "/shop-api/v1/nfts", body: { data: [{ nft: { id: `${C}-5`, contractAddress: C, tokenId: "5", name: "Pirate Hat #5", image: "https://img.test/5.png", category: "wearable", network: "MATIC", chainId: 137, owner: "0x2", data: {} }, order: null }], total: 1 } },
    ]);
    const { data, status } = await loadShopPage("tokenDetail", { request: request(`/shop/token/${C}/5`), params: { contractAddress: C, tokenId: "5" }, client, now, env: {} });
    expect(status).toBe(200);
    expect(data.queries.map(([key]) => key[0])).toContain("token");
    expect(data.seo).toMatchObject({ title: "Pirate Hat #5", image: "https://img.test/5.png", canonical: `https://sites.test/shop/token/${C}/5` });
  });

  it("a token page on Ethereum describes the item its row names, never the one its ID would shift to", async () => {
    const ethereumToken = (itemId: string | null) => ({ path: "/shop-api/v1/nfts", body: { data: [{ nft: { id: `${C}-1712`, contractAddress: C, tokenId: "1712", itemId, name: "Green Cap", image: "", category: "wearable", network: "ETHEREUM", chainId: 1, owner: "0x2", data: {} }, order: null }], total: 1 } });
    const load = (itemId: string | null) => loadShopPage("tokenDetail", { request: request(`/shop/token/${C}/1712`), params: { contractAddress: C, tokenId: "1712" }, client: node([...ITEM_ROUTES, ethereumToken(itemId)]).client, now, env: {} });
    const metaKeys = (page: Awaited<ReturnType<typeof load>>) => page.data.queries.filter(([key]) => key[0] === "item-meta").map(([key]) => key);

    const named = await load("2");
    expect(metaKeys(named)).toEqual([["item-meta", C, "2"]]);
    expect(named.data.seo).toMatchObject({ title: "Green Cap", description: "A hat for pirates." });

    const unnamed = await load(null);
    expect(metaKeys(unnamed)).toEqual([]);
    expect(unnamed.data.seo).toMatchObject({ title: "Green Cap", description: "Green Cap from Sea Things in the Decentraland Shop." });
  });

  it("a token page on Ethereum keeps the token's read and its item's to one read's budget between them", async () => {
    const deadlines: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      deadlines.push(controller);
      return controller.signal;
    });
    onTestFinished(() => timeout.mockRestore());
    const itemAsked = deferred();
    const token = { nft: { id: `${C}-1712`, contractAddress: C, tokenId: "1712", itemId: "2", name: "Green Cap", image: "", category: "wearable", network: "ETHEREUM", chainId: 1, owner: "0x2", data: {} }, order: null };
    // Only the token's read answers: its item's starts without waiting for the collection's.
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/shop-api/v1/nfts") return Response.json({ data: [token], total: 1 });
      if (url.searchParams.get("itemId") === "2") itemAsked.resolve();
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error)));
    }) as typeof fetch;
    const client = createShopClient({ base: "http://node.test", mode: "canonical", signer: null, transport: fetchTransport(fetchImpl) });
    const load = loadShopPage("tokenDetail", { request: request(`/shop/token/${C}/1712`), params: { contractAddress: C, tokenId: "1712" }, client, now, env: {} });
    await itemAsked.promise;
    // The item's own deadline, the last one made, is still running.
    for (const deadline of deadlines.slice(0, -1)) deadline.abort(new DOMException("Request deadline exceeded", "TimeoutError"));
    const { data, status } = await load;
    expect(status).toBe(200);
    expect(data.queries.map(([key]) => key[0])).toEqual(["token"]);
    expect(data.seo).toMatchObject({ title: "Green Cap" });
  });
});

describe("the page's flags, read by the server", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetDappsFlags();
  });

  it("starts the item reads with the flags read, and maps an answer that arrives first with the page's flags", async () => {
    // Creator sales off from an earlier page: an answer mapped before this page's flags would lose its sale price.
    await loadShopPage("cart", { request: request("/shop/cart"), params: {}, client: node([]).client, now, env: {}, flags: {} });
    resetDappsFlags();
    const onSale = { listingType: "primary", contractAddress: C, itemId: "7", name: "Pirate Hat", priceCredits: 5, compareAtCredits: 7 };
    const routes = [...ITEM_ROUTES.filter((r) => r.path !== "/shop-api/v3/catalog/unified"), { path: "/shop-api/v3/catalog/unified", body: { data: [onSale], total: 1 } }];
    const asked: string[] = [];
    let answerFlags: (res: Response) => void = () => {};
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/dapps.json") return new Promise<Response>((resolve) => (answerFlags = resolve));
      asked.push(url.pathname);
      const hit = routes.find((r) => r.path === url.pathname);
      return new Response(JSON.stringify(hit?.body ?? {}), { status: hit ? 200 : 404 });
    });

    const load = loadShopPage("itemDetail", { request: request(`/shop/item/${C}/7`), params: { contractAddress: C, itemId: "7" }, now, env: { CATALYST_URL: "http://node.test" } });
    await vi.waitFor(() => expect(asked).toHaveLength(routes.length));
    answerFlags(new Response(JSON.stringify({ flags: { "dapps-shop-creator-sales": true } })));
    const { data } = await load;
    expect(data.featureFlags).toEqual({ "dapps-shop-creator-sales": true });
    expect(data.queries.find(([key]) => key[0] === "shop-item")?.[1]).toMatchObject({ priceCredits: 5, compareAtCredits: 7 });
  });

  it("hands on an answer with no body (204, 304) as it came, and any other with its body", async () => {
    for (const status of [204, 304]) {
      const answer = await readBodyThenWait(async () => new Response(null, { status }), Promise.resolve())("http://node.test/x");
      expect(answer.status).toBe(status);
      expect(await answer.text()).toBe("");
    }
    const ok = await readBodyThenWait(async () => new Response('{"a":1}', { status: 200, headers: { "content-type": "application/json" } }), Promise.resolve())("http://node.test/x");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/json");
    expect(await ok.json()).toEqual({ a: 1 });
  });

  it("reads each answer's body under its own deadline before it waits for the flags", async () => {
    // Every read's deadline, run out by the test while the flags are still unanswered.
    const deadlines: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      deadlines.push(controller);
      return controller.signal;
    });
    onTestFinished(() => timeout.mockRestore());
    const item = "0xabc0000000000000000000000000000000000006";
    const asked: string[] = [];
    let answerFlags: (res: Response) => void = () => {};
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/dapps.json") return new Promise<Response>((resolve) => (answerFlags = resolve));
      asked.push(url.pathname);
      const hit = ITEM_ROUTES.find((r) => r.path === url.pathname);
      const text = JSON.stringify(hit?.body ?? {});
      // As a real fetch's: a body not read yet fails once the request's signal aborts.
      let read = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => {
            if (!read) controller.error(init.signal!.reason);
          });
        },
        pull(controller) {
          read = true;
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      }, { highWaterMark: 0 });
      return new Response(body, { status: hit ? 200 : 404 });
    });

    const load = loadShopPage("itemDetail", { request: request(`/shop/item/${item}/7`), params: { contractAddress: item, itemId: "7" }, now, env: { CATALYST_URL: "http://node.test" } });
    await vi.waitFor(() => expect(asked).toHaveLength(3));
    await new Promise((settled) => setTimeout(settled, 10));
    for (const deadline of deadlines) deadline.abort(new DOMException("Request deadline exceeded", "TimeoutError"));
    answerFlags(new Response(JSON.stringify({ flags: {} })));
    const { data, status } = await load;
    expect(status).toBe(200);
    expect(data.queries.map(([key]) => key[0])).toEqual(["shop-item", "item-meta", "collection-meta"]);
    expect(data.seo.title).toBe("Pirate Hat");
  });
});

describe("the item and collection documents' shared reads", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** The server's own client (only it shares reads) against a node whose answers wait while `hold` is on. */
  function sharedNode(routes: Route[]) {
    const { asked, fetchImpl } = node(routes);
    let gate = Promise.resolve();
    let release = () => {};
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      await gate;
      return fetchImpl(input);
    });
    return {
      asked,
      hold: () => (gate = new Promise((done) => (release = done))),
      release: () => release(),
    };
  }
  const env = { CATALYST_URL: "http://node.test" };

  it("read each public fact of an item once, then serve the last answer at once while one reload runs", async () => {
    const item = "0xabc0000000000000000000000000000000000002";
    const remote = sharedNode(ITEM_ROUTES);
    const t0 = 1_700_000_000_000;
    let t = t0;
    const load = () => loadShopPage("itemDetail", { request: request(`/shop/item/${item}/7`), params: { contractAddress: item, itemId: "7" }, now: () => t, env, flags: {} });
    const readAt = (page: Awaited<ReturnType<typeof load>>) => [...new Set(page.data.queries.map(([, , at]) => at))];

    const first = await load();
    expect(first.data.queries.map(([key]) => key[0])).toEqual(["shop-item", "item-meta", "collection-meta"]);
    expect(remote.asked).toHaveLength(3);
    t = t0 + SHOP_SSR_SHARE_MS - 1;
    expect((await load()).data.queries).toEqual(first.data.queries);
    expect(remote.asked).toHaveLength(3);

    // Past the share: both documents answer before the node does, with the first read's time, so the page's own
    // staleness rule still refetches the listing on mount; one reload per fact runs behind them.
    t = t0 + SHOP_SSR_SHARE_MS;
    remote.hold();
    const stale = await Promise.all([load(), load()]);
    expect(stale.map(readAt)).toEqual([[t0], [t0]]);
    remote.release();
    await vi.waitFor(async () => expect(readAt(await load())).toEqual([t0 + SHOP_SSR_SHARE_MS]));
    expect(remote.asked).toHaveLength(6);

    // Past the stale window too: the document waits for a new read.
    t = t0 + 2 * SHOP_SSR_SHARE_MS + SHOP_SSR_STALE_MS;
    expect(readAt(await load())).toEqual([t]);
    expect(remote.asked).toHaveLength(9);
  });

  it("a token's owner is read for every document; a collection page shares its read", async () => {
    const item = "0xabc0000000000000000000000000000000000003";
    const remote = sharedNode([
      ...ITEM_ROUTES,
      { path: "/shop-api/v1/nfts", body: { data: [{ nft: { id: `${item}-5`, contractAddress: item, tokenId: "5", name: "Pirate Hat #5", image: "https://img.test/5.png", category: "wearable", network: "MATIC", chainId: 137, owner: "0x2", data: {} }, order: null }], total: 1 } },
    ]);
    const token = () => loadShopPage("tokenDetail", { request: request(`/shop/token/${item}/5`), params: { contractAddress: item, tokenId: "5" }, now, env, flags: {} });
    await token();
    await token();
    const paths = remote.asked.map((u) => u.split("?")[0]);
    expect(paths.filter((u) => u === "/shop-api/v1/nfts")).toHaveLength(2);
    expect(paths.filter((u) => u === "/shop-api/v1/collections")).toHaveLength(1);

    const other = "0xabc0000000000000000000000000000000000004";
    const collection = () => loadShopPage("collection", { request: request(`/shop/collection/${other}`), params: { contractAddress: other }, now, env, flags: {} });
    const before = remote.asked.length;
    expect((await collection()).data.seo.title).toBe("Sea Things");
    expect((await collection()).data.queries).toEqual([[["collection-meta", other], expect.anything(), now()]]);
    // The collection and its card's picture, each once for both documents.
    expect(remote.asked.slice(before).map((u) => u.split("?")[0]).sort()).toEqual(["/shop-api/v1/collections", "/shop-api/v1/items"]);
  });

  it("a miss is not served past its share, and a malformed item id is read for its document only", async () => {
    const item = "0xabc0000000000000000000000000000000000005";
    const routes: Route[] = [
      { path: "/shop-api/v1/items", body: { data: [], total: 0 } },
      { path: "/shop-api/v3/catalog/unified", body: { data: [], total: 0 } },
      { path: "/shop-api/v1/collections", body: { data: [], total: 0 } },
    ];
    const remote = sharedNode(routes);
    const t0 = 1_700_000_000_000;
    let t = t0;
    const load = (itemId = "7") => loadShopPage("itemDetail", { request: request(`/shop/item/${item}/${itemId}`), params: { contractAddress: item, itemId }, now: () => t, env, flags: {} });
    expect((await load()).status).toBe(404);

    // Indexed since: past the share, the next document reads again instead of serving the miss.
    routes[0]!.body = { data: [{ name: "Pirate Hat", thumbnail: "https://img.test/hat.png", category: "wearable", chainId: 137, network: "MATIC", data: {} }], total: 1 };
    t = t0 + SHOP_SSR_SHARE_MS;
    const found = await load();
    expect(found.status).toBe(200);
    expect(found.data.seo.title).toBe("Pirate Hat");

    const before = remote.asked.length;
    await load("not-an-id");
    await load("not-an-id");
    expect(remote.asked.length - before).toBe(6);
  });
});

describe("the other pages", () => {
  it("the overview primes its rails (no Deals rail while creator sales are off, upstream's default); a collection names itself", async () => {
    const { client } = node([
      { path: "/shop-api/v3/catalog/unified", body: { data: [], total: 0 } },
      { path: "/shop-api/v3/catalog/trending", body: { data: [] } },
      { path: "/shop-api/v1/collections", body: { data: [{ contractAddress: C, name: "dcl://halloween_2019", creator: "0x1" }] } },
    ]);
    const overview = await loadShopPage("overview", { request: request("/shop/overview"), params: {}, client, now, env: {} });
    expect(own(overview.data.queries).map(([key]) => key)).toEqual([["overview-listings"], ["overview-trending", "primary"]]);
    const collection = await loadShopPage("collection", { request: request(`/shop/collection/${C}`), params: { contractAddress: C }, client, now, env: {} });
    expect(collection.data.seo.title).toBe("Halloween 2019");
  });

  it("the overview primes the active campaign and its rail; the event page the campaign alone; an item page reads no campaign", async () => {
    const item = { ...{ contractAddress: C, itemId: "7", id: `${C}-7`, name: "Hat", category: "wearable", rarity: "epic", network: "MATIC", chainId: 137 } };
    const campaign = {
      id: "jollydays-2026", name: "JollyDays", label: { en: "JollyDays" }, tabName: "JollyDays", theme: null, mainTag: "jollydays", tags: [],
      startsAt: null, endsAt: null, enabled: true, active: true, banner: null, accent: null,
      collections: [{ tag: "jollydays", network: "matic", contractAddress: C }], items: [{ network: "matic", contractAddress: C, itemId: "7" }], updatedAt: 5,
    };
    const { asked, client } = node([
      { path: "/shop-api/v1/campaigns/active", body: { ok: true, data: campaign } },
      { path: "/shop-api/v3/catalog/unified", body: { data: [], total: 0 } },
      { path: "/shop-api/v3/catalog/trending", body: { data: [] } },
      { path: "/shop-api/v3/catalog/items", body: { data: [item], total: 1 } },
    ]);
    const overview = await loadShopPage("overview", { request: request("/shop/overview"), params: {}, client, now, env: {} });
    const keys = overview.data.queries.map(([key]) => key);
    expect(keys).toContainEqual(["shop-campaign"]);
    expect(keys).toContainEqual(["shop-campaign-rail", "jollydays-2026", 5]);
    const rail = overview.data.queries.find(([key]) => key[0] === "shop-campaign-rail")![1] as { id: string }[];
    expect(rail.map((i) => i.id)).toEqual([`${C}-7`]);
    const event = await loadShopPage("event", { request: request("/shop/event"), params: {}, client, now, env: {} });
    expect(event.data.queries.map(([key]) => key)).toEqual([["shop-campaign"]]);
    const before = asked.filter((u) => u.includes("/campaigns/active")).length;
    await loadShopPage("collection", { request: request(`/shop/collection/${C}`), params: { contractAddress: C }, client, now, env: {} });
    expect(asked.filter((u) => u.includes("/campaigns/active")).length).toBe(before);
  });

  it("the overview's campaign rail is read while the page's own reads are still out", async () => {
    const campaign = {
      id: "jollydays-2026", name: "JollyDays", label: { en: "JollyDays" }, tabName: "JollyDays", theme: null, mainTag: "jollydays", tags: [],
      startsAt: null, endsAt: null, enabled: true, active: true, banner: null, accent: null,
      collections: [], items: [{ network: "matic", contractAddress: C, itemId: "7" }], updatedAt: 6,
    };
    const held = deferred();
    const railAsked = deferred();
    const asked: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      asked.push(url.pathname);
      if (url.pathname === "/shop-api/v1/campaigns/active") return new Response(JSON.stringify({ ok: true, data: campaign }));
      if (url.pathname === "/shop-api/v3/catalog/items") {
        railAsked.resolve();
        return new Response(JSON.stringify({ data: [], total: 0 }));
      }
      // The overview's own rails: held until the campaign's rail has been asked for.
      await held.promise;
      return new Response(JSON.stringify(url.pathname.endsWith("trending") ? { data: [] } : { data: [], total: 0 }));
    }) as typeof fetch;
    const client = createShopClient({ base: "http://node.test", mode: "canonical", signer: null, transport: fetchTransport(fetchImpl) });
    const load = loadShopPage("overview", { request: request("/shop/overview"), params: {}, client, now, env: {} });
    await railAsked.promise;
    expect(asked).toContain("/shop-api/v3/catalog/items");
    held.resolve();
    const overview = await load;
    expect(overview.data.queries.map(([key]) => key)).toContainEqual(["shop-campaign-rail", "jollydays-2026", 6]);
  });

  it("without a campaign, the overview primes its absence, so the page draws the Shop's hero at once", async () => {
    const { client } = node([{ path: "/shop-api/v1/campaigns/active", body: { ok: true, data: null } }]);
    const overview = await loadShopPage("overview", { request: request("/shop/overview"), params: {}, client, now, env: {} });
    expect(overview.data.queries.find(([key]) => key[0] === "shop-campaign")).toEqual([["shop-campaign"], null, now()]);
    expect(overview.data.queries.some(([key]) => key[0] === "shop-campaign-rail")).toBe(false);
  });

  it("the campaign page without a campaign running sends the visitor to the collectibles from the server", async () => {
    const none = node([{ path: "/shop-api/v1/campaigns/active", body: { ok: true, data: null } }]);
    const event = await loadShopPage("event", { request: request("/shop/event"), params: {}, client: none.client, now, env: {} });
    expect(event.redirect).toBe("/shop/items");
    // The other pages draw the Shop without it.
    const overview = await loadShopPage("overview", { request: request("/shop/overview"), params: {}, client: none.client, now, env: {} });
    expect(overview.redirect).toBeUndefined();
    // A failed read is no answer: the browser reads it again.
    const down = node([{ path: "/shop-api/v1/campaigns/active", body: { error: "unavailable" }, status: 503 }]);
    expect((await loadShopPage("event", { request: request("/shop/event"), params: {}, client: down.client, now, env: {} })).redirect).toBeUndefined();
  });

  it("the campaign and its rail keep to one read's budget between them, and the document goes without a rail still out", async () => {
    const deadlines: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      deadlines.push(controller);
      return controller.signal;
    });
    onTestFinished(() => timeout.mockRestore());
    const campaign = {
      id: "jollydays-2026", name: "JollyDays", label: { en: "JollyDays" }, tabName: "JollyDays", theme: null, mainTag: "jollydays", tags: [],
      startsAt: null, endsAt: null, enabled: true, active: true, banner: null, accent: null,
      collections: [], items: [{ network: "matic", contractAddress: C, itemId: "7" }], updatedAt: 7,
    };
    const railAsked = deferred();
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/shop-api/v1/campaigns/active") return new Response(JSON.stringify({ ok: true, data: campaign }));
      // The rail's read never answers, its deadline or not: only the document's budget lets it go.
      if (url.pathname === "/shop-api/v3/catalog/items") {
        railAsked.resolve();
        return new Promise<Response>(() => {});
      }
      return new Response(JSON.stringify(url.pathname.endsWith("trending") ? { data: [] } : { data: [], total: 0 }));
    }) as typeof fetch;
    const client = createShopClient({ base: "http://node.test", mode: "canonical", signer: null, transport: fetchTransport(fetchImpl) });
    const load = loadShopPage("overview", { request: request("/shop/overview"), params: {}, client, now, env: {} });
    await railAsked.promise;
    for (const deadline of deadlines) deadline.abort(new DOMException("Request deadline exceeded", "TimeoutError"));
    const overview = await load;
    const keys = overview.data.queries.map(([key]) => key[0]);
    expect(keys).toContain("shop-campaign");
    expect(keys).not.toContain("shop-campaign-rail");
  });

  it("a failed campaign read primes an absence already stale on the overview and the grid, and nothing on the event page", async () => {
    const { client } = node([{ path: "/shop-api/v1/campaigns/active", body: { error: "unavailable" }, status: 503 }]);
    for (const page of ["overview", "items"] as const) {
      const load = await loadShopPage(page, { request: request(`/shop/${page}`), params: {}, client, now, env: {} });
      expect(load.status, page).toBe(200);
      expect(load.data.queries.filter(([key]) => String(key[0]).startsWith("shop-campaign")), page).toEqual([[["shop-campaign"], null, 0]]);
    }
    const event = await loadShopPage("event", { request: request("/shop/event"), params: {}, client, now, env: {} });
    expect(event.data.queries.some(([key]) => String(key[0]).startsWith("shop-campaign"))).toBe(false);
  });

  it("the overview reads its Best Deals rail once decentraland.org's creator-sales rollout is on, and sends the flags on", async () => {
    const { asked, client } = node([
      { path: "/shop-api/v3/catalog/unified", body: { data: [], total: 0 } },
      { path: "/shop-api/v3/catalog/trending", body: { data: [] } },
    ]);
    const flags = { "dapps-shop-creator-sales": true, "dapps-shop-suggested-for-you": false };
    const overview = await loadShopPage("overview", { request: request("/shop/overview"), params: {}, client, now, env: {}, flags });
    expect(own(overview.data.queries).map(([key]) => key)).toEqual([["overview-listings"], ["overview-trending", "primary"], ["overview-deals"]]);
    expect(asked.some((u) => u.includes("discounted=true"))).toBe(true);
    // The browser primes the same answer before it hydrates.
    expect(overview.data.featureFlags).toEqual(flags);

    const off = await loadShopPage("overview", { request: request("/shop/overview"), params: {}, client, now, env: {}, flags: {} });
    expect(own(off.data.queries).map(([key]) => key)).toEqual([["overview-listings"], ["overview-trending", "primary"]]);
    // No variants, no field: the page data stays as it was.
    expect("featureFlagVariants" in overview.data).toBe(false);
  });

  it("sends the flags and variants without modifying the browser store", async () => {
    const { client } = node([]);
    const list = "0x00000000000000000000000000000000000000aa";
    const flags = { "dapps-shop-my-store": true };
    const variants = { "dapps-shop-my-store": list };
    const page = await loadShopPage("myStore", { request: request("/shop/my-store"), params: {}, client, now, env: {}, flags, flagVariants: variants });
    expect(page.data.featureFlags).toEqual(flags);
    expect(page.data.featureFlagVariants).toEqual(variants);
    expect(remoteFlagVariant(REMOTE_FLAG.myStore)).toBeNull();
  });

  it("the collectibles grid primes its first page under the key the page asks for", async () => {
    const { asked, client } = node([
      { path: "/shop-api/v3/catalog/unified", body: { data: [], total: 0 } },
      { path: "/shop-api/v1/nfts", body: { data: [], total: 0 } },
    ]);
    const items = await loadShopPage("items", { request: request("/shop/items?category=wearable&sort=price-asc"), params: {}, client, now, env: {} });
    expect(own(items.data.queries)).toHaveLength(1);
    expect(own(items.data.queries)[0]![0]).toMatchObject(["shop-items", { category: "wearable", sortBy: "cheapest", onSale: true }]);
    expect(asked.at(-1)).toContain("first=48");
  });

  it("primes the network in the URL, and leaves Ethereum, whose sales show by the visitor's session, to the browser", async () => {
    const { asked, client } = node([{ path: "/shop-api/v3/catalog/unified", body: { data: [], total: 0 } }]);
    const polygon = await loadShopPage("items", { request: request("/shop/items?network=polygon"), params: {}, client, now, env: {} });
    expect(own(polygon.data.queries)[0]![0]).toMatchObject(["shop-items", { network: "MATIC" }]);
    expect(asked.at(-1)).toContain("network=MATIC");
    // A range in MANA is for Ethereum's resales: here it asks for nothing.
    const ranged = await loadShopPage("items", { request: request("/shop/items?network=polygon&manaMin=50&manaMax=80"), params: {}, client, now, env: {} });
    expect(own(ranged.data.queries)[0]![0]).toEqual(own(polygon.data.queries)[0]![0]);
    expect(asked.at(-1)).not.toContain("Price");
    for (const query of ["network=ethereum", "network=ethereum&status=on_sale", "network=ethereum&status=all", "status=not_for_sale"]) {
      const before = asked.length;
      const ethereum = await loadShopPage("items", { request: request(`/shop/items?${query}`), params: {}, client, now, env: {} });
      expect(own(ethereum.data.queries), query).toEqual([]);
      expect(asked.slice(before).filter((url) => url.includes("/catalog/")), query).toEqual([]);
    }
  });

  it("primes the emotes whatever their network or status: none is on Ethereum", async () => {
    const { client } = node([
      { path: "/shop-api/v3/catalog/unified", body: { data: [], total: 0 } },
      { path: "/shop-api/v3/catalog/items", body: { data: [], total: 0 } },
    ]);
    for (const [query, key] of [["network=ethereum", ["shop-items", { category: "emote" }]], ["status=not_for_sale", ["catalog-items", { category: "emote", isOnSale: false }]]] as const) {
      const emotes = await loadShopPage("items", { request: request(`/shop/items?category=emote&${query}`), params: {}, client, now, env: {} });
      expect(own(emotes.data.queries)[0]?.[0], query).toMatchObject(key);
    }
  });

  it("primes the direct Collectibles page under an offset-specific hydration key", async () => {
    const { asked, client } = node([{ path: "/shop-api/v3/catalog/items", body: { data: [], total: 120 } }]);
    const page = await loadShopPage("items", { request: request("/shop/items?q=hat&page=3"), params: {}, client, now, env: {} });
    expect(own(page.data.queries)).toHaveLength(1);
    expect(own(page.data.queries)[0]![0]).toMatchObject(["catalog-items", { search: "hat" }, 96]);
    expect(asked.at(-1)).toContain("skip=96");
  });

  it("the Marketplace's public pages (LAND, an account, the rankings) read nothing and are never indexed", async () => {
    // Drawn only for a web3 session with the rollout on (src/features/shop/market/access.tsx), which the server can't know.
    const { asked, client } = node([{ path: "/shop-api/v1/nfts", body: { data: [], total: 0 } }]);
    for (const [page, path] of [["lands", "/shop/lands"], ["account", "/shop/accounts/0x1"], ["rankings", "/shop/rankings"]] as const) {
      const res = await loadShopPage(page, { request: request(path), params: { address: "0x1" }, client, now, env: {} });
      expect(res.status).toBe(200);
      expect(res.data.queries).toEqual([]);
      expect(res.data.seo.noindex).toBe(true);
      expect(res.data.seo.canonical).toBeUndefined();
    }
    expect(asked).toEqual([]);
  });

  it("a LAND token's page is the Marketplace's: never indexed, with no canonical, its map a large card", async () => {
    const { client } = node([]);
    const land = Object.values(LAND_NETWORKS)[0]!.land.toLowerCase();
    const res = await loadShopPage("tokenDetail", { request: request(`/shop/token/${land}/1`), params: { contractAddress: land, tokenId: "1" }, client, now, env: {} });
    expect(res.data.seo.noindex).toBe(true);
    expect(res.data.seo.canonical).toBeUndefined();
    expect(res.data.seo.largeImage).toBe(true);
  });

  it("an account page is never indexed and asks the node for nothing", async () => {
    const { asked, client } = node([]);
    for (const page of ["myItems", "cart", "activity", "credits"] as const) {
      const res = await loadShopPage(page, { request: request("/shop/x"), params: {}, client, now, env: {} });
      expect(res.status).toBe(200);
      expect(res.data.queries).toEqual([]);
    }
    expect(asked).toEqual([]);
    expect(defaultShopSeo("cart")).toMatchObject({ noindex: true, canonical: undefined });
    expect(defaultShopSeo("items", "https://x.test/shop/items")).toMatchObject({ noindex: false, canonical: "https://x.test/shop/items" });
  });

  it("PUBLIC_CATALYST_URL names the canonical origin", async () => {
    const { client } = node([]);
    const res = await loadShopPage("names", { request: request("/shop/names?x=1"), params: {}, client, now, env: { PUBLIC_CATALYST_URL: "https://example.org/" } });
    expect(res.data.seo.canonical).toBe("https://example.org/shop/names");
  });
});

describe("the cards of the pages people share", () => {
  const OUTFIT = "abcdef01-2345-4678-9abc-def012345678";
  const LIST = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const HASH = "6".repeat(64);
  const CREATOR = "0xc0ffee00c0ffee00c0ffee00c0ffee00c0ffee00";
  const land = Object.values(LAND_NETWORKS)[0]!;
  const nft = (over: object) => ({ id: "x", contractAddress: C, tokenId: "1", name: "", image: "", category: "wearable", network: "ETHEREUM", chainId: 1, owner: "0x2", data: {}, ...over });
  const token = (contract: string, row: object) => {
    const { client } = node([{ path: "/shop-api/v1/nfts", body: { data: [{ nft: nft({ contractAddress: contract, ...row }), order: null }], total: 1 } }]);
    return loadShopPage("tokenDetail", { request: request(`/shop/token/${contract}/1`), params: { contractAddress: contract, tokenId: "1" }, client, now, env: {} });
  };

  it("an unnamed parcel's card names its coordinates, while the tab keeps the index's name", async () => {
    const res = await token(land.land.toLowerCase(), { name: "Parcel", category: "parcel", image: "https://img.test/map.png", data: { parcel: { x: "-12", y: "40", description: null, estate: null } } });
    expect(res.data.seo).toMatchObject({
      title: "Parcel",
      socialTitle: "Parcel -12,40",
      description: "LAND parcel -12,40 in Decentraland's Genesis City.",
      imageAlt: "Parcel -12,40",
      noindex: true,
    });
  });

  it("a named parcel keeps its name beside its coordinates", async () => {
    const res = await token(land.land.toLowerCase(), { name: "My Plaza", category: "parcel", data: { parcel: { x: "3", y: "4" } } });
    expect(res.data.seo.socialTitle).toBe("My Plaza (3,4)");
    // No picture, so nothing to describe.
    expect(res.data.seo.imageAlt).toBeUndefined();
  });

  it("a parcel whose row carries no usable coordinates keeps the card it had", async () => {
    for (const parcel of [{}, { x: "", y: "" }, { x: "3", y: "" }, { x: " ", y: "4" }, { x: "3.5", y: "4" }, { x: "<b>", y: "4" }, { x: "1e3", y: "4" }, { x: 3, y: 4 }]) {
      const res = await token(land.land.toLowerCase(), { name: "Parcel", category: "parcel", image: "https://img.test/map.png", data: { parcel } });
      expect(res.data.seo.socialTitle).toBeUndefined();
      expect(res.data.seo.description).toBe("Parcel in the Decentraland Shop.");
      expect(res.data.seo.imageAlt).toBe("Parcel");
    }
  });

  it("an Estate whose size is not a count of parcels keeps the card it had", async () => {
    for (const size of [0, -1, 2.5]) {
      const res = await token(land.estate.toLowerCase(), { name: "Odd", category: "estate", data: { estate: { size, parcels: [] } } });
      expect(res.data.seo.description).toBe("Odd in the Decentraland Shop.");
    }
  });

  it("an Estate says how many parcels it holds", async () => {
    const one = await token(land.estate.toLowerCase(), { name: "Solo", category: "estate", data: { estate: { size: 1, parcels: [] } } });
    expect(one.data.seo.description).toBe("Solo, an Estate of 1 parcel in Decentraland's Genesis City.");
    const five = await token(land.estate.toLowerCase(), { name: "Example Estate", category: "estate", data: { estate: { size: 5, parcels: [] } } });
    expect(five.data.seo.description).toBe("Example Estate, an Estate of 5 parcels in Decentraland's Genesis City.");
    // The index calls an unnamed Estate "Estate", which the sentence does not repeat.
    const unnamed = await token(land.estate.toLowerCase(), { name: "Estate", category: "estate", data: { estate: { size: 3, parcels: [] } } });
    expect(unnamed.data.seo.description).toBe("An Estate of 3 parcels in Decentraland's Genesis City.");
    expect(five.data.seo.socialTitle).toBeUndefined();
  });

  it("a NAME reads as its full name and shows the shared image, having none of its own", async () => {
    const res = await token(C, { name: "ExampleName", category: "ens", image: "", data: { ens: { subdomain: "ExampleName" } } });
    expect(res.data.seo).toMatchObject({ title: "ExampleName", description: "ExampleName.dcl.eth, a Decentraland NAME.", noindex: false });
    expect(res.data.seo.image).toBeUndefined();
    expect(res.data.seo.imageAlt).toBeUndefined();
  });

  it("an item without a description of its own says what it is; one with a description keeps it", async () => {
    const routes = (item: object): Route[] => [
      { path: "/shop-api/v1/items", body: { data: [{ name: "Pirate Hat", thumbnail: "https://img.test/hat.png", rarity: "epic", category: "wearable", ...item }], total: 1 } },
      { path: "/shop-api/v3/catalog/unified", body: { data: [], total: 0 } },
      { path: "/shop-api/v1/collections", body: { data: [{ contractAddress: C, name: "Sea Things", creator: "0x1" }], total: 1 } },
    ];
    const load = (item: object) => loadShopPage("itemDetail", { request: request(`/shop/item/${C}/7`), params: { contractAddress: C, itemId: "7" }, client: node(routes(item)).client, now, env: {} });
    expect((await load({})).data.seo).toMatchObject({ description: "Pirate Hat, an epic wearable from Sea Things in the Decentraland Shop.", imageAlt: "Pirate Hat" });
    expect((await load({ rarity: "rare", category: "emote" })).data.seo.description).toBe("Pirate Hat, a rare emote from Sea Things in the Decentraland Shop.");
    expect((await load({ rarity: "unique" })).data.seo.description).toBe("Pirate Hat, a unique wearable from Sea Things in the Decentraland Shop.");
    expect((await load({ rarity: "uncommon" })).data.seo.description).toBe("Pirate Hat, an uncommon wearable from Sea Things in the Decentraland Shop.");
    // A rarity or category the row does not carry is left out, never guessed.
    expect((await load({ rarity: "<b>", category: "wearable" })).data.seo.description).toBe("Pirate Hat, a wearable from Sea Things in the Decentraland Shop.");
    expect((await load({ rarity: "epic", category: undefined })).data.seo.description).toBe("Pirate Hat from Sea Things in the Decentraland Shop.");
    expect((await load({ data: { wearable: { description: "A hat for pirates." } } })).data.seo.description).toBe("A hat for pirates.");
  });

  it("a collection's card shows its first item, and goes without a picture when that read fails or is empty", async () => {
    const collections = { path: "/shop-api/v1/collections", body: { data: [{ contractAddress: C, name: "Sea Things", creator: "0x1" }], total: 1 } };
    const load = (routes: Route[]) => loadShopPage("collection", { request: request(`/shop/collection/${C}`), params: { contractAddress: C }, client: node(routes).client, now, env: {} });
    const withCover = await load([collections, { path: "/shop-api/v1/items", body: { data: [{ name: "Pirate Hat", thumbnail: "https://img.test/hat.png" }], total: 3 } }]);
    expect(withCover.data.seo).toMatchObject({ title: "Sea Things", image: "https://img.test/hat.png", imageAlt: "Pirate Hat, from Sea Things" });
    // The cover is the card's only: the page's own queries are what they were.
    expect(own(withCover.data.queries).map(([key]) => key)).toEqual([["collection-meta", C]]);
    for (const routes of [[collections], [collections, { path: "/shop-api/v1/items", body: { data: [], total: 0 } }], [collections, { path: "/shop-api/v1/items", status: 500, body: {} }], [collections, { path: "/shop-api/v1/items", body: { data: [{ name: "Pirate Hat", thumbnail: "javascript:alert(1)" }] } }]]) {
      const res = await load(routes);
      expect(res.status).toBe(200);
      expect(res.data.seo.title).toBe("Sea Things");
      expect(res.data.seo.image).toBeUndefined();
      expect(res.data.seo.imageAlt).toBeUndefined();
    }
  });

  /** `GET /v1/outfits/{id}` as the node answers a published outfit (shop/src/outfits/mod.rs `one`). */
  const outfitRow = (over: object = {}) => ({
    outfit: {
      authorAddress: CREATOR, bodyShape: "female", createdAt: 1795806953419, gradientFrom: "#050505", gradientTo: "#3d3d3d", id: OUTFIT,
      items: [{ contractAddress: C, itemId: "1" }, { contractAddress: C, itemId: "0" }, { contractAddress: C, itemId: "2" }],
      name: "Night Garden", published: true, thumbnailHash: HASH, updatedAt: 1795806953419, ...over,
    },
  });
  /** `GET /v1/lists/{id}` as the node serializes `ListOut` (services/catalyst/shop/src/market/lists.rs): no `isDefaultList`. */
  const listRow = (over: object = {}) => ({
    ok: true,
    data: {
      id: LIST, name: "Summer fits", description: "Light\n\nand bright.", userAddress: "0xfeedfacefeedfacefeedfacefeedfacefeedface",
      createdAt: 1782326697937, updatedAt: 1782326700000, isPrivate: false, previewOfItemIds: [`${C}-15`], itemsCount: 4, ...over,
    },
  });
  /** A node whose answers the test swaps between documents, behind the server's own shared client. */
  function liveNode(first: Route[]) {
    let routes = first;
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      asked.push(url.pathname);
      const hit = routes.find((r) => r.path === url.pathname);
      return hit ? new Response(JSON.stringify(hit.body), { status: hit.status ?? 200 }) : new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    return { asked, answer: (next: Route[]) => (routes = next) };
  }
  const shared = { CATALYST_URL: "http://node.test" };
  const outfitPath = `/shop-api/v1/outfits/${OUTFIT}`;
  const listPath = `/shop-api/v1/lists/${LIST}`;
  const loadOutfit = (id = OUTFIT, env: Record<string, string> = shared) => loadShopPage("outfitDetail", { request: request(`/shop/items/outfits/${id}`), params: { id }, now, env, flags: {} });
  const loadList = (id = LIST) => loadShopPage("favoriteList", { request: request(`/shop/my-favorites/${id}`), params: { listId: id }, now, env: shared, flags: {} });

  it("a published outfit is named, counted and pictured from this site's public address", async () => {
    const { asked } = liveNode([{ path: outfitPath, body: outfitRow({ name: "  Night\n Garden " }) }]);
    const res = await loadOutfit(OUTFIT, { ...shared, PUBLIC_CATALYST_URL: "https://example.org" });
    expect(asked).toEqual([outfitPath]);
    expect(res.status).toBe(200);
    expect(res.data.queries).toEqual([]);
    expect(res.data.seo).toMatchObject({
      title: "Night Garden",
      description: "Night Garden, an outfit of 3 items in the Decentraland Shop.",
      image: `https://example.org/shop-api/v1/outfits/thumbnails/${HASH}`,
      imageAlt: "Night Garden",
      canonical: `https://example.org/shop/items/outfits/${OUTFIT}`,
      noindex: false,
    });
    expect(res.data.seo.largeImage).toBeUndefined();
  });

  it("an outfit unpublished after a document showed it is gone from the very next document", async () => {
    const node = liveNode([{ path: outfitPath, body: outfitRow() }]);
    expect((await loadOutfit()).data.seo.title).toBe("Night Garden");
    // The node answers an unpublished outfit with the 404 of an unknown one.
    node.answer([]);
    const after = await loadOutfit();
    expect(after.data.seo).toEqual(defaultShopSeo("outfitDetail", `https://sites.test/shop/items/outfits/${OUTFIT}`));
    expect(JSON.stringify(after.data)).not.toContain("Night Garden");
    expect(JSON.stringify(after.data)).not.toContain(HASH);
    // Each document asked the node for itself.
    expect(node.asked).toEqual([outfitPath, outfitPath]);
    // And back: published again shows at once too.
    node.answer([{ path: outfitPath, body: outfitRow() }]);
    expect((await loadOutfit()).data.seo.title).toBe("Night Garden");
  });

  it("an outfit keeps the default card when the answer is a draft, does not say it is published, names another outfit, is unnamed or fails", async () => {
    const base = defaultShopSeo("outfitDetail", `https://sites.test/shop/items/outfits/${OUTFIT}`);
    const node = liveNode([]);
    for (const routes of [
      [{ path: outfitPath, body: outfitRow({ published: false }) }],
      [{ path: outfitPath, body: outfitRow({ published: undefined }) }],
      [{ path: outfitPath, body: outfitRow({ id: "fedcba98-7654-4321-8fed-cba987654321" }) }],
      // The node keys outfits by their id as text: the same letters in another case are another outfit.
      [{ path: outfitPath, body: outfitRow({ id: OUTFIT.toUpperCase() }) }],
      [{ path: outfitPath, body: outfitRow({ name: "   " }) }],
      [{ path: outfitPath, status: 404, body: { error: "not_found" } }],
      [{ path: outfitPath, status: 500, body: {} }],
      [{ path: outfitPath, body: {} }],
    ] as Route[][]) {
      node.answer(routes);
      const res = await loadOutfit();
      expect(res.status).toBe(200);
      expect(res.data.seo).toEqual(base);
    }
  });

  it("an outfit id in another case, or no id at all, is not asked for and never borrows the lowercase outfit's card", async () => {
    const node = liveNode([{ path: outfitPath, body: outfitRow() }]);
    expect((await loadOutfit()).data.seo.title).toBe("Night Garden");
    const before = node.asked.length;
    expect(OUTFIT.toUpperCase()).not.toBe(OUTFIT);
    for (const id of [OUTFIT.toUpperCase(), "../../v1/lists", ""]) {
      const res = await loadOutfit(id);
      expect(res.data.seo.title).toBe("Outfit");
      expect(res.data.seo.image).toBeUndefined();
    }
    expect(node.asked.length).toBe(before);
  });

  it("an outfit whose picture hash is not a hash is named without a picture", async () => {
    liveNode([{ path: outfitPath, body: outfitRow({ thumbnailHash: "../../secret", items: [] }) }]);
    const res = await loadOutfit();
    expect(res.data.seo).toMatchObject({ title: "Night Garden", description: "Night Garden, an outfit in the Decentraland Shop." });
    expect(res.data.seo.image).toBeUndefined();
  });

  it("an outfit read that does not answer in time leaves the default card and lets the document go", async () => {
    vi.stubGlobal("fetch", (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true })));
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const started = Date.now();
    const res = await loadOutfit();
    expect(Date.now() - started).toBeLessThan(SHOP_SSR_READ_MS + 1_000);
    expect(res.status).toBe(200);
    expect(res.data.seo.title).toBe("Outfit");
  });

  /** A node that never answers a request, and ends it when its signal does. */
  const silent = (_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));

  it("a list read that does not answer in time leaves the default card and lets the document go", async () => {
    vi.stubGlobal("fetch", silent);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const started = Date.now();
    const res = await loadList();
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(SHOP_SSR_READ_MS - 100);
    expect(took).toBeLessThan(SHOP_SSR_READ_MS + 1_000);
    expect(res.status).toBe(200);
    expect(res.data.seo).toEqual(defaultShopSeo("favoriteList"));
  });

  describe("with the flags read by the server too", () => {
    const flagless = (id: string, page: "outfitDetail" | "favoriteList") =>
      loadShopPage(page, { request: request("/shop/x"), params: { id, listId: id }, now, env: shared });
    const fresh = () => {
      resetDappsFlags();
      onTestFinished(() => {
        resetDappsFlags();
        vi.unstubAllGlobals();
      });
    };

    it("a card's read and the flags share one read's budget when neither answers, instead of waiting for one after the other", async () => {
      for (const [page, id] of [["outfitDetail", OUTFIT], ["favoriteList", LIST]] as const) {
        fresh();
        vi.stubGlobal("fetch", silent);
        const started = Date.now();
        const res = await flagless(id, page);
        const took = Date.now() - started;
        // One budget (1.5 s), not the flags' and then the card's (3 s).
        expect(took).toBeLessThan(SHOP_SSR_READ_MS + 1_000);
        expect(res.status).toBe(200);
        expect(res.data.seo.title).toBe(page === "outfitDetail" ? "Outfit" : "Favorites list");
      }
    });

    it("a creator's profile read and the flags share one read's budget when neither answers", async () => {
      fresh();
      vi.stubGlobal("fetch", silent);
      const address = "0xbadc0de0badc0de0badc0de0badc0de0badc0de0";
      const started = Date.now();
      const res = await loadShopPage("creator", { request: request(`/shop/items/creator/${address}`), params: { address }, now, env: shared });
      const took = Date.now() - started;
      // One budget (1.5 s), not the flags' and then the profile's (3 s).
      expect(took).toBeGreaterThanOrEqual(SHOP_SSR_READ_MS - 100);
      expect(took).toBeLessThan(SHOP_SSR_READ_MS + 1_000);
      expect(res.status).toBe(200);
      expect(res.data.seo).toMatchObject({ title: "Creator", canonical: `https://sites.test/shop/items/creator/${address}`, noindex: false });
    });

    it("a creator's name the node answers at once is not lost to flags that never answer, and is asked for before they settle", async () => {
      fresh();
      const address = "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
      let flagsSettled = false;
      let profileAskedBeforeFlagsSettled = false;
      vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(input instanceof Request ? input.url : String(input));
        if (pathname === `/lambdas/profile/${address}`) {
          profileAskedBeforeFlagsSettled = !flagsSettled;
          return Promise.resolve(Response.json({ avatars: [{ name: "Ada", hasClaimedName: true, description: "", ethAddress: address }] }));
        }
        return silent(input, init).finally(() => {
          if (pathname.endsWith("/dapps.json")) flagsSettled = true;
        });
      });
      const res = await loadShopPage("creator", { request: request(`/shop/items/creator/${address}`), params: { address }, now, env: shared });
      expect(res.data.seo.title).toBe("Ada");
      expect(profileAskedBeforeFlagsSettled).toBe(true);
    });

    it("a card the node answers at once is not lost to flags that never answer", async () => {
      fresh();
      vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(input instanceof Request ? input.url : String(input));
        if (pathname === outfitPath) return Promise.resolve(Response.json(outfitRow()));
        if (pathname === listPath) return Promise.resolve(Response.json(listRow()));
        return silent(input, init);
      });
      expect((await flagless(OUTFIT, "outfitDetail")).data.seo.title).toBe("Night Garden");
      resetDappsFlags();
      expect((await flagless(LIST, "favoriteList")).data.seo.title).toBe("Summer fits");
    });
  });

  it("a long name is cut by whole characters: no emoji, flag or accented letter is split", async () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
    const flag = "\u{1F1E6}\u{1F1F7}";
    const accented = "e\u0301";
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const node = liveNode([]);
    for (const glyph of ["\u{1F600}", family, flag, accented]) {
      // Whatever the offset, the cut lands inside a character for some of them.
      for (const lead of ["", "a", "ab", "abc"]) {
        node.answer([{ path: outfitPath, body: outfitRow({ name: lead + glyph.repeat(120) }) }]);
        const { title } = (await loadOutfit()).data.seo;
        expect(title.endsWith("…")).toBe(true);
        expect(lone.test(title)).toBe(false);
        const kept = title.slice(lead.length, -1);
        expect(kept.length % glyph.length).toBe(0);
        expect(kept).toBe(glyph.repeat(kept.length / glyph.length));
        expect(lead.length + kept.length / glyph.length).toBe(79);
      }
    }
    // Eighty characters that are more than eighty code units are not cut at all.
    node.answer([{ path: outfitPath, body: outfitRow({ name: "\u{1F600}".repeat(80) }) }]);
    expect((await loadOutfit()).data.seo.title).toBe("\u{1F600}".repeat(80));
    node.answer([{ path: outfitPath, body: outfitRow({ name: "x".repeat(81) }) }]);
    expect((await loadOutfit()).data.seo.title).toBe(`${"x".repeat(79)}…`);
  });

  it("a public favorites list, as the node answers it, is named and described and stays out of the index", async () => {
    const node = liveNode([{ path: listPath, body: listRow() }]);
    const res = await loadList();
    expect(node.asked).toEqual([listPath]);
    expect(res.data.seo).toMatchObject({ title: "Summer fits", description: "Light and bright.", noindex: true });
    expect(res.data.seo.canonical).toBeUndefined();
    expect(res.data.queries).toEqual([]);
    node.answer([{ path: listPath, body: listRow({ description: null, itemsCount: 1 }) }]);
    expect((await loadList()).data.seo.description).toBe("Summer fits, a list of 1 item in the Decentraland Shop.");
    // The same list under an uppercase id (a uuid, compared without case by the node) is read by its lowercase id.
    expect(LIST.toUpperCase()).not.toBe(LIST);
    expect((await loadList(LIST.toUpperCase())).data.seo.title).toBe("Summer fits");
    expect(node.asked.at(-1)).toBe(listPath);
    // And an answer that spells the same uuid in another case still names this list.
    node.answer([{ path: listPath, body: listRow({ id: LIST.toUpperCase() }) }]);
    expect((await loadList()).data.seo.title).toBe("Summer fits");
  });

  it("a list made private after a document showed it is gone from the very next document", async () => {
    const node = liveNode([{ path: listPath, body: listRow() }]);
    expect((await loadList()).data.seo.title).toBe("Summer fits");
    // The node answers anyone but the owner or a grantee with the 404 of an unknown list.
    node.answer([{ path: listPath, status: 404, body: { ok: false, message: "The list was not found." } }]);
    const hidden = await loadList();
    expect(hidden.data.seo).toEqual(defaultShopSeo("favoriteList"));
    expect(JSON.stringify(hidden.data)).not.toContain("Summer fits");
    expect(JSON.stringify(hidden.data)).not.toContain("Light");
    expect(node.asked).toEqual([listPath, listPath]);
    // An answer that still carries the list but says it is private names nothing either.
    node.answer([{ path: listPath, body: listRow({ isPrivate: true }) }]);
    expect((await loadList()).data.seo).toEqual(defaultShopSeo("favoriteList"));
    node.answer([{ path: listPath, body: listRow() }]);
    expect((await loadList()).data.seo.title).toBe("Summer fits");
  });

  it("a list keeps the default card unless the answer is an ok envelope that says it is public and names this list", async () => {
    const base = defaultShopSeo("favoriteList");
    const node = liveNode([]);
    for (const routes of [
      [{ path: listPath, body: listRow({ isPrivate: undefined }) }],
      [{ path: listPath, body: listRow({ isPrivate: "false" }) }],
      [{ path: listPath, body: listRow({ id: "6a0e4b1e-0f6e-4c7a-9d2b-2f1c9a1a0001" }) }],
      [{ path: listPath, body: listRow({ name: "" }) }],
      // The list without its envelope is not the route's answer.
      [{ path: listPath, body: listRow().data }],
      [{ path: listPath, body: { ...listRow(), ok: false } }],
      [{ path: listPath, status: 401, body: { ok: false, message: "Invalid Auth Chain" } }],
      [{ path: listPath, status: 500, body: {} }],
    ] as Route[][]) {
      node.answer(routes);
      const res = await loadList();
      expect(res.status).toBe(200);
      expect(res.data.seo).toEqual(base);
    }
  });

  it("the default list, which the node answers to anyone, and a malformed id are never read", async () => {
    const DEFAULT = "70ab6873-4a03-4eb2-b331-4b8be0e0b8af";
    const node = liveNode([{ path: `/shop-api/v1/lists/${DEFAULT}`, body: listRow({ id: DEFAULT, name: "Favorites" }) }]);
    for (const id of [DEFAULT, DEFAULT.toUpperCase(), "nope", ""]) expect((await loadList(id)).data.seo).toEqual(defaultShopSeo("favoriteList"));
    expect(node.asked).toEqual([]);
  });

  it("a creator's page carries their profile name, and the default card without one", async () => {
    const { asked, client } = node([]);
    const load = (readProfileName: (address: string, signal: AbortSignal) => Promise<string | null>, address = CREATOR.toUpperCase().replace("0X", "0x")) =>
      loadShopPage("creator", { request: request(`/shop/items/creator/${address}`), params: { address }, client, now, env: {}, readProfileName });
    const read = vi.fn(async () => "  Aurora  ");
    expect(CREATOR.toUpperCase()).not.toBe(CREATOR);
    const named = await load(read);
    expect(read).toHaveBeenCalledWith(CREATOR, expect.any(AbortSignal));
    expect(named.data.seo).toMatchObject({
      title: "Aurora",
      description: "Wearables and emotes by Aurora in the Decentraland Shop.",
      canonical: `https://sites.test/shop/items/creator/${CREATOR}`,
      noindex: false,
    });
    for (const failing of [async () => null, async () => "", async () => Promise.reject(new Error("down"))]) {
      const res = await load(failing);
      expect(res.status).toBe(200);
      expect(res.data.seo).toMatchObject({ title: "Creator", description: "The Decentraland Shop: wearables, emotes, NAMEs and LAND." });
    }
    const never = vi.fn(async () => "x");
    await load(never, "not-an-address");
    expect(never).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
  });

  it("without a reader of its own, a creator's name comes from the node's profile, and a profile named after its address has none", async () => {
    const env = { CATALYST_URL: "http://node.test" };
    const avatar = (address: string, name: string) => ({ avatars: [{ name, hasClaimedName: true, description: "", ethAddress: address }] });
    const other = "0xdecaf000decaf000decaf000decaf000decaf000";
    const third = "0xfeedface00feedface00feedface00feedface00";
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      asked.push(url.origin + url.pathname);
      if (url.pathname === `/lambdas/profile/${CREATOR}`) return Response.json(avatar(CREATOR, "Ada"));
      if (url.pathname === `/lambdas/profile/${other}`) return Response.json(avatar(other, other.toUpperCase().replace("0X", "0x")));
      // Named after another wallet's address, as the page's own title would refuse it.
      if (url.pathname === `/lambdas/profile/${third}`) return Response.json(avatar(third, CREATOR));
      return new Response("{}", { status: 404 });
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const load = (address: string) => loadShopPage("creator", { request: request(`/shop/items/creator/${address}`), params: { address }, now, env, flags: {} });
    // An address typed in capitals is the same creator: read, and named in the canonical, by its lowercase form.
    const typed = CREATOR.toUpperCase().replace("0X", "0x");
    expect(typed).not.toBe(CREATOR);
    const named = await load(typed);
    expect(named.data.seo).toMatchObject({ title: "Ada", canonical: `https://sites.test/shop/items/creator/${CREATOR}` });
    expect(asked).toEqual([`http://node.test/lambdas/profile/${CREATOR}`]);
    // The profile of a wallet with no name carries its address, in whatever case, which names nothing.
    expect(other.toUpperCase()).not.toBe(other);
    expect((await load(other)).data.seo.title).toBe("Creator");
    expect((await load(third)).data.seo.title).toBe("Creator");
    // Each document asks the node again: a creator's name is not kept between documents.
    asked.length = 0;
    await load(CREATOR);
    await load(CREATOR);
    expect(asked).toEqual([`http://node.test/lambdas/profile/${CREATOR}`, `http://node.test/lambdas/profile/${CREATOR}`]);
  });

  it("the NAMEs page's card is titled for NAMEs while its tab keeps the page's own title", async () => {
    const { client } = node([]);
    const res = await loadShopPage("names", { request: request("/shop/names"), params: {}, client, now, env: {} });
    expect(res.data.seo).toMatchObject({ title: "Browse Collectibles", socialTitle: "Decentraland NAMEs", noindex: false });
  });
});

describe("the server's Shop client", () => {
  it("canonical /shop-api unless SHOP_API_MODE=legacy, against CATALYST_URL", () => {
    expect(serverShopApiMode({})).toBe("canonical");
    expect(serverShopApiMode({ SHOP_API_MODE: "legacy" })).toBe("legacy");
    expect(serverShopApiMode({ VITE_SHOP_API_MODE: "legacy" })).toBe("legacy");
    const legacy = serverShopClient({ CATALYST_URL: "http://node.test:5210", SHOP_API_MODE: "legacy" });
    expect([legacy.api.mode, legacy.api.base]).toEqual(["legacy", "http://node.test:5210"]);
    const canonical = serverShopClient({ CATALYST_URL: "http://node.test:5210" });
    expect(canonical.api.mode).toBe("canonical");
  });
});
