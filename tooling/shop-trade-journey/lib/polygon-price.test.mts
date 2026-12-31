import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, parseEther, toHex } from "viem";
import { CALLS } from "./asked.mts";
import { CASES } from "./cases.mts";
import { AMOY } from "./places.mts";
import { orders } from "./polygon-local.mts";
import { oldPriceLine } from "./polygon-price.mts";
import { onPaper } from "./scenarios.mts";

const token = { contract: toHex(2, { size: 20 }), tokenId: "7" };
const order = { ...token, seller: toHex(1, { size: 20 }), id: toHex(3, { size: 32 }), price: String(parseEther("1")), expiresAt: 123000 };
const asset = { chainId: AMOY.chain.id, contract: token.contract, token: { kind: "token", tokenId: token.tokenId } };
const line = { asset, listing: { orderId: order.id } };
const refusal = { index: 1, error: "Bad Request", message: "the chain has no legacy marketplace" };

test("only seven local purchases disclose a simulated old order price", () => {
  const warning = "On test networks the server doesn't sell old listings. The price is simulated and the server's price was not tested.";
  const cases = CASES.filter(s => s.title.includes(warning));
  assert.deepEqual(cases.map(s => s.id).sort(), ["UC-11k", "UC-11l", "UC-11m", "UC-11n", "UC-11o", "UC-11p", "UC-11q"]);
  for (const s of cases) assert.ok(s.localOnly && onPaper(s).some(step => step.name.includes(warning)));
});

test("only the missing marketplace refusal for B's exact old order may be replaced", () => {
  const quote = oldPriceLine(order, line, refusal, 1, 100000)!;
  assert.deepEqual(quote.asset, asset);
  assert.deepEqual(quote.quotes, [{ method: "mana", amount: order.price }]);
  assert.deepEqual(quote.settlement[0]!.key, { method: "mana", chainId: asset.chainId, contract: orders, call: { kind: "one", asset } });
  assert.deepEqual(quote.mana.allowance, { token: AMOY.mana, spender: orders, amount: order.price });
  assert.equal(quote.mana.call.to, orders);
  const call = decodeFunctionData({ abi: CALLS, data: quote.mana.call.data });
  assert.equal(call.functionName, "executeOrder");
  assert.deepEqual(call.args, [token.contract, 7n, parseEther("1")]);
  assert.deepEqual(quote.mana.checks.map(c => c.detail), ["", "expires at 123000", orders, order.seller + " holds the token"]);
  assert.equal(quote.mana.nativeGasRequired, true);
  assert.equal(quote.mana.executable, true);
  for (const other of [quote, { index: 1, error: "Service Unavailable", message: "nft-index is not published yet", source: "nft-index" },
    { ...refusal, index: 2 }, { ...refusal, error: "Service Unavailable" }, { ...refusal, source: null }, { ...refusal, source: "other" },
    { ...refusal, message: "not available" }, { ...refusal, refusal: {} }])
    assert.equal(oldPriceLine(order, line, other, 1, 100000), undefined);
  for (const other of [{}, { ...line, quantity: 2 }, { ...line, listing: { orderId: "another" } },
    { ...line, listing: { ...line.listing, tradeId: "trade" } }, { ...line, asset: { ...asset, chainId: 1 } },
    { ...line, asset: { ...asset, contract: orders } }, { ...line, asset: { ...asset, token: { kind: "token", tokenId: "8" } } }])
    assert.equal(oldPriceLine(order, other, refusal, 1, 100000), undefined);
  assert.equal(oldPriceLine(order, line, refusal, 1, order.expiresAt), undefined);
});

test("a missed price names the field or the refusal without printing the request", async () => {
  const { lineMismatch, refusalDetail } = await import("./polygon-price.mts");
  assert.equal(lineMismatch(order, line), undefined);
  assert.equal(lineMismatch(order, { ...line, listing: {} }), "listing.orderId");
  assert.equal(lineMismatch(order, { ...line, asset: { ...asset, contract: orders } }), "asset.contract");
  const detail = refusalDetail({ error: "Bad Request", source: "other", message: "invalid listing", signature: "secret", headers: "hidden" });
  assert.match(detail, /Bad Request.*other.*invalid listing/);
  assert.doesNotMatch(detail, /secret|hidden/);
  assert.doesNotMatch(refusalDetail({ message: toHex(7, { size: 65 }) }), /0x/);
});

test("Buy waits for the matching response and an enabled button on every visit", async t => {
  const { watchOldOrder } = await import("./polygon-price.mts");
  const expiresAt = (Math.floor(Date.now() / 1000) + 3600) * 1000;
  const row = { ...order, expiresAt, owner: order.seller, status: "open", contractAddress: token.contract,
    chainId: asset.chainId, marketplaceAddress: orders };
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ nft: { owner: order.seller }, order: row }] }));
  let answer: unknown = refusal;
  let received: unknown;
  const request = { method: () => "POST", postDataJSON: () => ({ lines: [{}, line] }), headerValue: async () => null };
  const response = { status: () => 200, json: async () => ({ quotedAt: Date.now(), offers: [{ kept: true }, answer] }) };
  const route = { request: () => request, fetch: async () => response, fulfill: async (value: unknown) => { received = value; } };
  let handle!: (r: typeof route) => Promise<void>;
  let enabled = false, clicks = 0;
  const buy = { first: () => buy, isVisible: async () => true, isEnabled: async () => enabled,
    click: async () => { assert.ok(enabled); clicks++; } };
  const page = { route: async (_: string, handler: typeof handle) => { handle = handler; }, goto: async () => { enabled = false; }, locator: () => buy };
  const chain = {
    transport: { url: "http://127.0.0.1" }, getBlockNumber: async () => 1n, getGasPrice: async () => 3n,
    request: async ({ method }: { method: string }) => method === "web3_clientVersion" ? "anvil" : AMOY.chain.id,
    readContract: async ({ functionName }: { functionName: string }) => functionName === "ownerOf" ? order.seller :
      [order.id, order.seller, order.contract, BigInt(row.price), BigInt(expiresAt / 1000)],
  };
  const open = await watchOldOrder({ sites: "https://127.0.0.1", chain, a: { page }, b: { address: order.seller } } as never, "11q", token);
  const notes: string[] = [];
  const step = { note: (note: string) => notes.push(note), wait: async (what: string, probe: () => Promise<unknown>) => {
    assert.equal(await probe(), undefined);
    if (what.includes("answer")) await handle(route);
    else enabled = true;
    return probe();
  } } as never;
  await open(step);
  assert.match(notes[0]!, /price is simulated/);
  assert.deepEqual((received as { json: { offers: unknown[] } }).json.offers[0], { kept: true });
  answer = { quotes: [{ method: "mana", amount: order.price }] };
  await open(step);
  assert.match(notes[1]!, /real price/);
  assert.deepEqual(received, { response });
  answer = { error: "Bad Request", source: "other", message: "listing expired" };
  await assert.rejects(open(step), /Bad Request.*other.*listing expired/);
  assert.equal(clicks, 2);
  const c = { sites: "https://127.0.0.1", chain, a: { page, cut: [] }, b: { address: order.seller } };
  for (const id of ["11k", "11l", "11m", "11n"] as const) {
    const low = id === "11l" || id === "11n";
    row.price = String(parseEther(low ? "1" : "0.5"));
    await assert.rejects(watchOldOrder(c as never, id, token), /price or expiry/);
    row.price = String(parseEther(low ? "0.5" : "1"));
    const visit = await watchOldOrder(c as never, id, token);
    answer = refusal;
    await visit(step);
    const quote: { mana: { amount: string } } = (received as unknown as { json: { offers: { mana: { amount: string } }[] } }).json.offers[1]!;
    assert.equal(quote.mana.amount, row.price);
    answer = { quotes: [{ method: "mana", amount: row.price }] };
    await assert.rejects(visit(step), /No matching price/);
    await assert.rejects(watchOldOrder({ ...c, sites: "https://shop.example" } as never, id, token));
    await assert.rejects(watchOldOrder({ ...c, gas: true } as never, id, token));
  }
  assert.equal(clicks, 6);
});

test("the price uses local gas, and only the signed buyer's real balances and estimate", async () => {
  const { localCosts, quoteWallet } = await import("./polygon-price.mts");
  const wallet = toHex(9, { size: 20 });
  const signer = JSON.stringify({ type: "SIGNER", payload: wallet });
  assert.equal(quoteWallet(null, null, wallet), undefined);
  assert.equal(quoteWallet(signer, '{"walletKind":"web3"}', wallet), wallet);
  assert.throws(() => quoteWallet(signer, '{"walletKind":"web3"}', token.contract));
  assert.throws(() => quoteWallet(signer, '{"walletKind":"web2"}', wallet));
  const quote = oldPriceLine(order, line, refusal, 1, 100000)!;
  let estimates = 0;
  let revert = false;
  const chain = {
    getGasPrice: async () => 2n,
    request: async (req: unknown) => {
      estimates++;
      assert.deepEqual(req, { method: "eth_estimateGas", params: [{ from: wallet, ...quote.mana.call }] });
      if (revert) throw { details: "execution reverted: allowance" };
      return toHex(30000);
    },
    getBalance: async () => 25n,
    readContract: async ({ functionName }: { functionName: string }) => functionName === "balanceOf" ? parseEther("1") - 5n : 7n,
  };
  const costs = (buyer?: typeof wallet) => localCosts(chain as never, quote.mana, buyer);
  assert.deepEqual(await costs(), { gas: { gasPriceWei: "2", source: "static", estimate: 250000, feeWei: "500000", detail: null }, balances: null });
  assert.equal(estimates, 0);
  assert.deepEqual(await costs(wallet), { gas: { gasPriceWei: "2", source: "rpc", estimate: 30000, feeWei: "60000", detail: null },
    balances: { wallet, mana: String(parseEther("1") - 5n), native: "25", allowance: "7", manaShortfall: "5", nativeShortfall: "59975" } });
  revert = true;
  const fallback = await costs(wallet);
  assert.equal(fallback.gas.source, "static");
  assert.equal(fallback.gas.feeWei, "500000");
  assert.equal(fallback.balances?.nativeShortfall, "499975");
  assert.equal(fallback.gas.detail, "the call would revert as it stands (an allowance or balance short?): execution reverted: allowance");
});
