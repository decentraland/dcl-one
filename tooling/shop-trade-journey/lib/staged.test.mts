import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyTypedData, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { polygonAmoy, sepolia } from "viem/chains";
import type { Context, Person } from "./scenarios.mts";
import { untraced } from "./evidence.mts";
import { fakeCredits, fakeRelay, realRelay, restage, seesCredits, seesOwner, stage } from "./stage.mts";
import { AMOY } from "./places.mts";
import { AMOY_CREDITS_MANAGER, AMOY_MANA, SEPOLIA_LAND, SEPOLIA_MANA, SEPOLIA_MARKETPLACES } from "./contracts.mts";
import { lastOf, showStaged, stagedTrade, TYPES } from "./staged.mts";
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
      const real = (at: string) => ({ ok: () => true, json: async () => structuredClone(site(new URL(at))) });
      await handler({
        request: () => ({ url: () => url.href, method: () => (body ? "POST" : "GET"), postDataJSON: () => body }),
        fetch: async (o?: { url: string }) => real(o?.url ?? url.href), fallback: async () => void (on = true), abort: async () => {}, fulfill: async (r: { json: unknown }) => void (said = r),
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
  it("shows on its token, in its owner's listings and by its id, and once it is taken away only by its id", async () => {
    const { page, ask } = fakePage(EMPTY);
    const s = await stagedTrade(c, "listing", x, token, "1");
    const off = await showStaged(page, s);
    const rows = (await ask("/shop-api/v1/nfts?first=50")).data;
    assert.equal(rows[0].order.tradeId, s.id);
    assert.equal(rows[0].order.issuedId, "12");
    assert.equal(rows[1].order, null, "another token isn't on sale");
    assert.deepEqual([(await ask(`/shop-api/v1/orders?owner=${s.by}`)).total, (await ask("/shop-api/v1/orders?owner=0x02")).total], ["1", "0"]);
    const byId = async () => (({ id, status }) => [id, status])((await ask(`/shop-api/v1/trades/${s.id}`)).data);
    assert.deepEqual(await byId(), [s.id, "open"]);
    assert.equal((await ask("/shop-api/v1/bids")).data.total, 0, "a listing is no offer");
    await off();
    assert.equal((await ask("/shop-api/v1/nfts?first=50")).data[0].order, null);
    assert.equal((await ask(`/shop-api/v1/orders?owner=${s.by}`)).total, "0");
    assert.deepEqual(await byId(), [s.id, "cancelled"], "the site still answers for it by its id");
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

describe("a token that the page sees someone else hold", () => {
  const [HOLDER, OWNER] = [`0x${"0b".repeat(20)}`, `0x${"0a".repeat(20)}`] as [Hex, Hex];
  const row = (tokenId: string, owner: string) => ({ nft: { contractAddress: token.contract.toLowerCase(), tokenId, owner }, order: null });
  /** The site's own rule: whose it is, and which one. */
  const site = (url: URL): unknown => {
    const of = (name: string, value: string) => !url.searchParams.has(name) || url.searchParams.get(name) === value;
    const data = [row(token.tokenId, OWNER), row("1", OWNER), row("2", HOLDER)].filter((r) => of("owner", r.nft.owner) && of("tokenId", r.nft.tokenId));
    return url.pathname.endsWith("/bids") ? { data: { results: [], total: 0 } } : { data, total: data.length };
  };
  const held = async (ask: (path: string) => Promise<any>, q: string) => {
    const { data, total } = await ask(`/shop-api/v1/nfts?${q}`);
    assert.equal(total, data.length);
    return data.map((r: ReturnType<typeof row>) => [r.nft.tokenId, r.nft.owner]);
  };
  const seen = async (ask: (path: string) => Promise<any>) => {
    assert.deepEqual(await held(ask, `tokenId=${token.tokenId}`), [[token.tokenId, HOLDER]], "on its own");
    assert.deepEqual(await held(ask, `owner=${HOLDER}`), [[token.tokenId, HOLDER], ["2", HOLDER]], "among what it has");
    assert.deepEqual(await held(ask, `owner=${HOLDER}&tokenId=${token.tokenId}`), [[token.tokenId, HOLDER]], "asked for as its own");
    assert.deepEqual(await held(ask, `owner=${HOLDER}&tokenId=2`), [["2", HOLDER]], "another of its own");
    assert.deepEqual(await held(ask, `owner=${OWNER}`), [["1", OWNER]], "and not among what its owner has");
  };
  it("is among what that one has, and not among what its owner has", async () => {
    const { page, ask } = fakePage(site);
    const reads: ((chainId: number, to: string, data: Hex) => Hex | null)[] = [];
    await seesOwner({ name: "A", page, wallet: { holds: true, reads } } as never, AMOY, token, HOLDER);
    await seen(ask);
    const ownerOf = (tokenId: string) => reads[0]!(polygonAmoy.id, token.contract.toLowerCase(), `0x6352211e${BigInt(tokenId).toString(16).padStart(64, "0")}`);
    assert.deepEqual([ownerOf(token.tokenId), ownerOf("1")], [`0x${HOLDER.slice(2).padStart(64, "0")}`, null]);
  });
  it("is that too once it is on sale", async () => {
    const { page, ask } = fakePage(site);
    await showStaged(page, { ...(await stagedTrade(c, "listing", x, token, "1")), owner: HOLDER });
    await seen(ask);
  });
});

describe("what is staged for an account that signs in by email", () => {
  const window = (signs: (data: object) => Promise<unknown>, signedIn = true) => {
    const asked: { url: string; body: any }[] = [];
    const request = { post: async (url: string, { data }: { data: { typedData: object } }) => { const signature = await signs(data.typedData); return (asked.push({ url, body: data }), { ok: () => true, status: () => 200, json: async () => ({ signature }) }); } };
    const page = { evaluate: async () => (signedIn ? "the session's token" : null), url: () => "https://shop.example/shop/x", context: () => ({ request }) };
    return { asked, a: { name: "A", mail: {}, address: x.address, page, get key(): Hex { throw new Error("its key isn't here"); } } as unknown as Person };
  };
  const by = (k: Hex) => (data: object) => privateKeyToAccount(k).signTypedData(data as never);
  it("is signed by the site, which has its key", async () => {
    const { asked, a } = window(by(key));
    const s = await stagedTrade(c, "offer", a, token, "1", { owner: "0x0a" });
    assert.match((s.trade as { signature: string }).signature, /^0x[0-9a-f]{130}$/);
    const [{ url, body }] = asked as [(typeof asked)[0]];
    assert.deepEqual([asked.length, url, body.kind, body.from, body.chainId], [1, "https://shop.example/internal/thirdweb-sign", "typedData", x.address.toLowerCase(), polygonAmoy.id]);
  });
  it("is refused when someone else signed it, or nobody is signed in", async () => {
    await assert.rejects(stagedTrade(c, "offer", window(by(generatePrivateKey())).a, token, "1"), /as another account/);
    await assert.rejects(stagedTrade(c, "offer", window(by(key), false).a, token, "1"), /isn't signed in by email/);
  });
  it("tells of a site that can't be reached, and not of what it was sent", async () => {
    const down = window(() => Promise.reject(new Error("connect ECONNREFUSED\n  - cookie: a session"))).a;
    await assert.rejects(stagedTrade(c, "offer", down, token, "1"), { message: "the site signed nothing: connect ECONNREFUSED" });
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

describe("Credits that only the run's window sees", () => {
  const PRICE = 10n ** 18n;
  let has = 0;
  const window = (holds = true) => {
    const { page, ask } = fakePage((url) => (url.pathname.endsWith("/credits") ? { usd: { balanceCents: has }, more: 1 } : "the site's own"));
    return { x: { name: "A", address: x.address, page, wallet: { holds, credits: [] } } as unknown as Person, ask };
  };
  it("are what that account has, and nobody else", async () => {
    const { x: a, ask } = window();
    await seesCredits(a, 3, true);
    const own = `/shop-api/v1/users/${x.address.toLowerCase()}/credits`;
    has = 700;
    assert.deepEqual(await ask(own), { usd: { balanceCents: 30 }, more: 1 });
    assert.deepEqual(await ask(`/shop-api/v1/users/0x0b/credits`), { usd: { balanceCents: 700 }, more: 1 });
    has = 1200;
    assert.deepEqual(await ask(own), { usd: { balanceCents: 530 }, more: 1 }, "and what it gets later");
  });
  it("stay the same whatever the account gets, unless they are to grow", async () => {
    const { x: a, ask } = window();
    await seesCredits(a, 1);
    for (has of [0, 700]) assert.deepEqual(await ask(`/shop-api/v1/users/${x.address.toLowerCase()}/credits`), { usd: { balanceCents: 10 }, more: 1 });
  });
  it("are given for the whole price of each item, or for the part that they pay", async () => {
    const { x: a, ask } = window();
    await fakeCredits(a, PRICE);
    const told = async () => (await Promise.all(a.wallet.credits)).map((g) => [g!.salt, g!.value, g!.most, g!.cents, g!.items]);
    const given = async (path: string, body: object) => {
      const { credit, maxCreditedValue, usdCents } = await ask(`/shop-api/v1/credit-authorizations${path}`, body);
      assert.deepEqual([credit.contract, credit.amount, credit.availableAmount], [AMOY_CREDITS_MANAGER, maxCreditedValue, maxCreditedValue]);
      assert.match(credit.id, /^0x[0-9a-f]{64}$/);
      // The wallet knows of each one, to tell it from any other.
      assert.deepEqual((await told()).at(-1)!.slice(0, 4), [credit.id, BigInt(credit.amount), BigInt(maxCreditedValue), usdCents]);
      return [maxCreditedValue, usdCents];
    };
    assert.deepEqual(await given("", { usdPriceCents: 30 }), [String(PRICE), 30]);
    assert.deepEqual(await given("", { usdPriceCents: 184, contractAddress: "0xAA", itemId: "1" }), [String(PRICE), 190]);
    assert.deepEqual((await told()).at(-1)!.at(-1), ["0xaa:1"]);
    assert.deepEqual(await given("/batch", { items: [{ usdPriceCents: 30 }, { usdPriceCents: 30 }] }), [String(2n * PRICE), 60]);
    assert.deepEqual(await given("/batch", { items: [{ usdPriceCents: 30, creditsCents: 10 }] }), [String(PRICE / 3n), 10]);
    assert.deepEqual(await ask("/shop-api/v1/credit-authorizations/cancel", { salts: ["0x01"] }), { released: 1, retired: 0, spendableAtSeconds: null });
    assert.equal(await ask("/shop-api/v1/purchase-offers", {}), "the site's own");
  });
  it("are never made up for a wallet that sends", () => assert.rejects(fakeCredits(window(false).x, PRICE), /nobody signed its Credits/));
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

it("the last trade about a token is the newest that its owner signed, or that was staged as its own", async () => {
  // One with no window: here its listing can only be staged.
  const seller = { ...x };
  assert.equal(lastOf(seller, token), undefined);
  assert.equal((await stagedTrade(c, "listing", seller, token, "1.5")).trade.signature, lastOf(seller, token)?.trade.signature);
  const signed: { signature: string; message: object }[] = [];
  const own = { ...x, wallet: { holds: true, signed } } as unknown as Person;
  assert.equal(lastOf(own, token), undefined);
  const s = await stagedTrade(c, "listing", own, token, "1.5");
  assert.deepEqual([lastOf(own, token)?.trade.signature, lastOf(own, { ...token, tokenId: "8" })], [s.trade.signature, undefined]);
  const about = (tokenId: string, signature: string) => signed.push({ signature, message: { sent: [{ assetType: "3", contractAddress: token.contract, value: tokenId }], received: [] } });
  about(token.tokenId, "0x01");
  about("8", "0x02");
  assert.equal(lastOf(own, token)?.trade.signature, "0x01");
  about(token.tokenId, "0x03");
  assert.equal(lastOf(own, token)?.trade.signature, "0x03");
});
