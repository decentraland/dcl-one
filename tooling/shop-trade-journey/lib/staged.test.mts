import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyTypedData, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { polygonAmoy, sepolia } from "viem/chains";
import type { Context, Person } from "./scenarios.mts";
import { untraced } from "./evidence.mts";
import { fakeRelay, realRelay, restage, stage } from "./stage.mts";
import { AMOY_MANA, SEPOLIA_LAND, SEPOLIA_MANA, SEPOLIA_MARKETPLACES } from "./contracts.mts";
import { showStaged, stagedTrade, TYPES } from "./staged.mts";
import { MARKETPLACE } from "./stops.mts";

const key = generatePrivateKey();
const x = { name: "B", key, address: privateKeyToAccount(key).address } as Person;
const c = { chain: { chain: polygonAmoy, readContract: async ({ functionName }: { functionName: string }) => (functionName === "contractSignatureIndex" ? 3n : 5n) } } as unknown as Context;
const token = { contract: `0x${"Ab".repeat(20)}`, tokenId: String((7n << 216n) + 12n) };

type Handler = (route: unknown) => Promise<unknown>;
/** A page that answers what `site` says, through whatever was put in front of it: the last one first, as in the browser. */
function fakePage(site: (url: URL) => unknown) {
  const routes: [(url: URL) => boolean, Handler][] = [];
  const page = {
    async route(m: (url: URL) => boolean, h: Handler) { routes.unshift([m, h]); },
    async unroute(m: (url: URL) => boolean, h: Handler) { routes.splice(routes.findIndex(([a, b]) => a === m && b === h), 1); },
  };
  const ask = async (path: string, body?: unknown): Promise<any> => {
    const url = new URL(path, "https://shop.example");
    for (const [matches, handler] of routes) {
      if (!matches(url)) continue;
      let said: { json: unknown } | undefined;
      let on = false;
      const real = { ok: () => true, json: async () => structuredClone(site(url)) };
      await handler({
        request: () => ({ url: () => url.href, method: () => (body ? "POST" : "GET"), postDataJSON: () => body }),
        fetch: async () => real, fallback: async () => void (on = true), abort: async () => {}, fulfill: async (r: { json: unknown }) => void (said = r),
      });
      if (!on) return said?.json;
    }
    return site(url);
  };
  return { page: page as never, ask };
}
const EMPTY = (url: URL): unknown =>
  url.pathname.endsWith("/nfts") ? { data: [{ nft: { contractAddress: token.contract.toLowerCase(), tokenId: token.tokenId }, order: null }, { nft: { contractAddress: token.contract.toLowerCase(), tokenId: "1" }, order: null }] }
  : url.pathname.endsWith("/orders") ? { data: [], total: "0" }
  : url.pathname.endsWith("/purchase-offers") ? { offers: [{ index: 0, error: "Bad Request" }, { index: 1, mine: false }] }
  : { data: { results: [], total: 0 } };

describe("a listing that only the run's windows see", () => {
  it("carries its owner's real signature, for an hour", async () => {
    const s = await stagedTrade(c, "listing", x, token, "1.5");
    const { checks, signature } = s.trade as { signature: Hex; checks: { salt: Hex; expiration: number; effective: number } };
    const zeros = `0x${"00".repeat(32)}` as Hex;
    const at = (contractAddress: string) => ({ contractAddress: contractAddress.toLowerCase() as Hex, extra: "0x" as Hex });
    const signed = (value: bigint) => verifyTypedData({
      address: x.address, signature, types: TYPES, primaryType: "Trade",
      domain: { name: "DecentralandMarketplacePolygon", version: "1.0.0", verifyingContract: MARKETPLACE as Hex, salt: `0x${(80002).toString(16).padStart(64, "0")}` },
      message: {
        checks: { uses: 1n, expiration: BigInt(checks.expiration / 1000), effective: BigInt(checks.effective / 1000), salt: checks.salt, contractSignatureIndex: 3n, signerSignatureIndex: 5n, allowedRoot: zeros, externalChecks: [] },
        sent: [{ ...at(token.contract), assetType: 3n, value: BigInt(token.tokenId) }],
        received: [{ ...at(AMOY_MANA), assetType: 1n, value, beneficiary: x.address.toLowerCase() as Hex }],
      },
    });
    assert.deepEqual([await signed(1500000000000000000n), await signed(1n)], [true, false]);
    assert.ok(checks.expiration > Date.now() && checks.expiration - Date.now() <= 3_600_000);
    assert.equal(s.price, "1500000000000000000");
    assert.equal(s.by, x.address.toLowerCase());
  });
  it("is Sepolia's own there, and names a LAND as the site does", async () => {
    const land = { contract: SEPOLIA_LAND, tokenId: String((2n ** 128n - 5n << 128n) | 12n) };
    const s = await stagedTrade({ chain: { ...c.chain, chain: sepolia } } as unknown as Context, "listing", x, land, "1.5");
    const { checks, signature } = s.trade as { signature: Hex; checks: { salt: Hex; expiration: number; effective: number } };
    const signed = (name: string) => verifyTypedData({
      address: x.address, signature, types: TYPES, primaryType: "Trade",
      domain: { name, version: "1.0.0", verifyingContract: SEPOLIA_MARKETPLACES[0], salt: `0x${sepolia.id.toString(16).padStart(64, "0")}` },
      message: {
        checks: { uses: 1n, expiration: BigInt(checks.expiration / 1000), effective: BigInt(checks.effective / 1000), salt: checks.salt, contractSignatureIndex: 3n, signerSignatureIndex: 5n, allowedRoot: `0x${"00".repeat(32)}`, externalChecks: [] },
        sent: [{ assetType: 3n, contractAddress: SEPOLIA_LAND, value: BigInt(land.tokenId), extra: "0x" }],
        received: [{ assetType: 1n, contractAddress: SEPOLIA_MANA, value: 1500000000000000000n, extra: "0x", beneficiary: x.address.toLowerCase() as Hex }],
      },
    });
    assert.deepEqual([await signed("DecentralandMarketplaceEthereum"), await signed("DecentralandMarketplacePolygon")], [true, false]);
    const { page, ask } = fakePage(() => ({ data: [], total: "0" }));
    await showStaged(page, s);
    const [order] = (await ask(`/shop-api/v1/orders?contractAddress=${land.contract}&tokenId=${land.tokenId}&status=open`)).data;
    assert.deepEqual([order.network, order.chainId, order.marketplaceAddress, order.issuedId], ["ETHEREUM", sepolia.id, SEPOLIA_MARKETPLACES[0], land.tokenId]);
  });
  it("is refused where the wallets send for real", async () => {
    await assert.rejects(stagedTrade({ ...c, a: { ...x, wallet: { holds: false } } as never }, "listing", x, token, "1"), /sends nothing/);
  });
  it("is over when it is asked to be", async () => {
    const s = await stagedTrade(c, "offer", x, token, "1", { owner: "0x01", ended: true });
    assert.ok(s.expiresAt < Date.now());
    assert.equal(s.owner, "0x01");
  });
  it("shows on its token, in its owner's listings and by its id, until it is taken away", async () => {
    const { page, ask } = fakePage(EMPTY);
    const s = await stagedTrade(c, "listing", x, token, "1");
    const off = await showStaged(page, s);
    const rows = (await ask("/shop-api/v1/nfts?first=50")).data;
    assert.equal(rows[0].order.tradeId, s.id);
    assert.equal(rows[0].order.issuedId, "12");
    assert.equal(rows[1].order, null, "another token isn't on sale");
    assert.deepEqual([(await ask(`/shop-api/v1/orders?owner=${s.by}`)).total, (await ask("/shop-api/v1/orders?owner=0x02")).total], ["1", "0"]);
    assert.equal((await ask(`/shop-api/v1/trades/${s.id}`)).data.id, s.id);
    assert.equal((await ask("/shop-api/v1/bids")).data.total, 0, "a listing is no offer");
    await off();
    assert.equal((await ask("/shop-api/v1/nfts?first=50")).data[0].order, null);
  });
  it("can be bought at its price, and changes nothing about the rest of the cart", async () => {
    const { page, ask } = fakePage(EMPTY);
    const s = await stagedTrade(c, "listing", x, token, "2");
    await showStaged(page, s);
    const { offers } = await ask("/shop-api/v1/purchase-offers", { lines: [{ listing: { tradeId: s.id } }, { listing: { tradeId: "another" } }] });
    assert.deepEqual(offers[0].quotes, [{ method: "mana", amount: s.price }]);
    assert.equal(offers[0].settlement[0].key.contract, MARKETPLACE);
    assert.deepEqual(offers[1], { index: 1, mine: false });
    assert.equal((await ask("/shop-api/v1/purchase-offers", { lines: [{ listing: { tradeId: "another" } }] })).offers[0].error, "Bad Request");
  });
});

describe("an offer that only the run's windows see", () => {
  it("shows to the token's owner and to who made it, and to nobody else", async () => {
    const { page, ask } = fakePage(EMPTY);
    const s = await stagedTrade(c, "offer", x, token, "1", { owner: "0x0a" });
    await showStaged(page, s);
    assert.equal(untraced.has(page), true, "its signature is real, so no trace is kept");
    const total = async (q: string) => (await ask(`/shop-api/v1/bids?${q}`)).data.total;
    assert.deepEqual([await total("seller=0x0A"), await total(`bidder=${x.address}`), await total("seller=0x0b"), await total("status=sold")], [1, 1, 0, 0]);
    assert.equal((await ask("/shop-api/v1/bids?seller=0x0a")).data.results[0].itemId, "7");
    assert.equal((await ask("/shop-api/v1/nfts")).data[0].order, null, "an offer is no listing");
  });
});

describe("an answer that is changed on its way to the page", () => {
  /** What the page gets from a site that answers `status` and `body`, or that can't be reached. */
  const through = async (site: { status: number; body?: unknown } | null, change: Parameters<typeof stage>[2]) => {
    let handler!: Handler;
    await stage({ route: async (_m: unknown, h: Handler) => void (handler = h) } as never, /\/any$/, change);
    const got: unknown[] = [];
    const real = site && { ok: () => site.status < 400, status: () => site.status, json: async () => (site.body === undefined ? Promise.reject(new Error("not JSON")) : site.body) };
    await handler({
      fetch: async () => real ?? Promise.reject(new Error("no connection")),
      abort: async () => void got.push("aborted"),
      fulfill: async (r: { response?: typeof real; status?: number; json?: unknown }) => void got.push(r.response ? `its own ${r.response!.status()}` : [r.status, r.json]),
    });
    return got;
  };
  const change = (real: Record<string, unknown>) => ({ ...real, changed: true });
  it("is the site's own with the change in it", async () => {
    assert.deepEqual(await through({ status: 200, body: { n: 1 } }, change), [[200, { n: 1, changed: true }]]);
  });
  it("is never made up where the site fails", async () => {
    assert.deepEqual(await through({ status: 500, body: { n: 1 } }, change), ["its own 500"]);
    assert.deepEqual(await through({ status: 200 }, change), ["its own 200"]);
    assert.deepEqual(await through(null, change), ["aborted"]);
  });
  it("can be a failure, whatever the site says", async () => {
    assert.deepEqual(await through(null, { status: 503 }), [[503, { ok: false, message: "staged by the test" }]]);
  });
});

describe("a stand-in for the relay", () => {
  const CALL = { transactionData: { from: "0x0a", params: ["0x0b", "0x1234"] } };
  const window = (holds: boolean) => {
    const { page, ask } = fakePage(() => "the site's own relay");
    return { x: { name: "A", page, wallet: { holds } } as unknown as Person, ask };
  };
  it("gets what the page sends in the relay's place, counts it, and leaves no trace of the window", async () => {
    const { x, ask } = window(true);
    const got = await fakeRelay(x, "refuses");
    assert.equal((await ask("/transactions", CALL)).not_sent, true);
    assert.deepEqual([got, x.wallet.standIn, untraced.has(x.page)], [[{ from: "0x0a", to: "0x0b", data: "0x1234" }], { signed: [], got: ["0x1234"] }, true]);
  });
  it("gives its place back only when the wallet is one that sends", async () => {
    const [holds, sends] = [window(true), window(false)];
    await Promise.all([fakeRelay(holds.x, "silent"), fakeRelay(sends.x, "silent")]);
    await assert.rejects(realRelay(holds.x), /signed calls for a stand-in/);
    await realRelay(sends.x);
    assert.deepEqual([await sends.ask("/transactions", CALL), sends.x.wallet.standIn, holds.x.wallet.standIn?.got], ["the site's own relay", undefined, []]);
  });
});

describe("an item that changes while someone is buying it", () => {
  const item = { contract: "0xAA", itemId: "1" };
  const site = (url: URL): unknown => url.pathname.endsWith("/unified")
    ? { data: [{ contractAddress: "0xaa", itemId: "1", manaWei: "1000", priceCredits: 3 }, { contractAddress: "0xaa", itemId: "2", manaWei: "1000", priceCredits: 3 }], total: 2 }
    : { offers: [{ asset: { contract: "0xaa", token: { itemId: "1" } }, quotes: [{ method: "credits", quoted: 3 }, { method: "mana", amount: "1000" }] }, { asset: { contract: "0xaa", token: { itemId: "2" } }, quotes: [{ amount: "1000" }] }] };
  it("costs more in both of the places where the page reads its price, and the others cost the same", async () => {
    const { page, ask } = fakePage(site);
    await restage(page, item, { tenths: 12 });
    const { offers } = await ask("/shop-api/v1/purchase-offers", {});
    assert.deepEqual(offers[0].quotes, [{ method: "credits", quoted: 4 }, { method: "mana", amount: "1200" }]);
    assert.deepEqual(offers[1].quotes, [{ amount: "1000" }]);
    assert.deepEqual((await ask("/shop-api/v3/catalog/unified")).data.map((r: { manaWei: string; priceCredits: number }) => [r.manaWei, r.priceCredits]), [["1200", 4], ["1000", 3]]);
  });
  it("is gone from both of them", async () => {
    const { page, ask } = fakePage(site);
    await restage(page, item, "gone");
    assert.match((await ask("/shop-api/v1/purchase-offers", {})).offers[0].message, /no longer available/);
    assert.deepEqual((await ask("/shop-api/v3/catalog/unified")).data.map((r: { itemId: string }) => r.itemId), ["2"]);
  });
});
