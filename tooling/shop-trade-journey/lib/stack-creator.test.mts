import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { encodeAbiParameters, encodeFunctionData, pad, parseAbiParameters, toEventSelector, toFunctionSelector, toHex, verifyTypedData, zeroHash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { relayData } from "./amoy-intent.mts";
import { CALLS } from "./asked.mts";
import { AMOY } from "./places.mts";
import { creatorState, opened, openedSales, opening, saleSeconds, sellDraft } from "./stack-creator.mts";
import { gateway, type Store } from "./stack-gateway.mts";
import { Lifetime } from "./stack-life.mts";
import { sellsItem, tradeCases } from "./stack-plan.mts";
import { inspectRelay, terms } from "./stack-send.mts";
import { item, store } from "./stack-store.mts";

const fresh = () => privateKeyToAccount(generatePrivateKey());
const word = (n: bigint) => toHex(n, { size: 32 });
const now = new Date(2027, 0, 3, 10).getTime(), second = now / 1000;
const { mana, marketplace: market } = AMOY;
const a = fresh(), b = fresh();
const order = { ...terms(a.address, item(a.address, 1, true).collection), id: "UC-22a", other: b.address, token: "1", marketIndex: 3 };
const times = (from: number, until: number) => ({ effective: String(from), expiration: String(until), salt: word(7n) });
const usual = times(second, second + saleSeconds);

test("only UC-22a sells a new item", () => {
  assert.deepEqual(Object.keys(tradeCases).filter(sellsItem), ["UC-22a"]);
  for (const id of ["UC-22b", "UC-01a", "constructor", ""]) assert.ok(!sellsItem(id));
});

test("the sale is every copy of item 0 at 0.2 USD each, and nothing else", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const draft = sellDraft(order, usual, now), typed = draft.typed as never as { domain: object; message: Record<string, unknown> };
  // Written by hand, from what the page signs.
  assert.deepEqual(typed.message, {
    checks: { uses: "100000", expiration: usual.expiration, effective: usual.effective, salt: word(7n), contractSignatureIndex: "3", signerSignatureIndex: "0", allowedRoot: zeroHash, externalChecks: [] },
    sent: [{ assetType: "4", contractAddress: order.collection, value: "0", extra: "0x" }],
    received: [{ assetType: "2", contractAddress: mana, value: "200000000000000000", extra: "0x", beneficiary: a.address }],
  });
  assert.deepEqual(typed.domain, { name: "DecentralandMarketplacePolygon", version: "1.0.0", verifyingContract: market, salt: word(80002n) });
  const signature = await a.signTypedData(draft.typed as never), post = draft.post(signature);
  assert.ok(await verifyTypedData({ ...draft.typed, address: a.address, signature } as never));
  assert.deepEqual(post, { signer: a.address, signature, chainId: 80002, network: "MATIC", type: "public_item_order",
    checks: { uses: 100_000, expiration: (second + saleSeconds) * 1000, effective: now, salt: word(7n), contractSignatureIndex: 3, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
    sent: [{ assetType: 4, contractAddress: order.collection, itemId: "0", extra: "" }],
    received: [{ assetType: 2, contractAddress: mana, amount: "200000000000000000", extra: "", beneficiary: a.address }] });
  draft.check(draft.typed);
  draft.checkPost(signature, post);
  const change = (edit: (x: any) => void) => { const copy = structuredClone(post); edit(copy); return copy; };
  // The page's own milliseconds can differ, and the seconds that it signed can't.
  draft.checkPost(signature, change(x => { x.checks.effective += 999; x.checks.expiration += 1; }));
  const wrong: ((x: any) => void)[] = [x => { x.checks.effective += 1000; }, x => { x.checks.effective -= 1; }, x => { x.checks.expiration += 1000; },
    x => { x.checks.expiration += 0.5; }, x => { x.checks.uses = 99_999; }, x => { x.checks.contractSignatureIndex = 4; }, x => { x.checks.signerSignatureIndex = 1; },
    x => { x.checks.externalChecks.push({}); }, x => { x.received[0].amount = "300000000000000000"; }, x => { x.received[0].assetType = 1; },
    x => { x.received[0].beneficiary = b.address; }, x => { x.sent[0].itemId = "1"; }, x => { x.sent[0].contractAddress = b.address; }, x => { x.sent.push(x.sent[0]); },
    x => { x.type = "public_nft_order"; }, x => { x.network = "ETHEREUM"; }, x => { x.signer = b.address; }, x => { x.signature = zeroHash; }, x => { x.extra = 1; }];
  for (const edit of wrong) assert.throws(() => draft.checkPost(signature, change(edit)));
  const other = structuredClone(draft.typed) as any;
  other.message.checks.uses = "1";
  assert.throws(() => draft.check(other));
});

test("the sale's times follow A's press by at most 90 seconds, on both sides", t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const make = (from: number, until: number, pressed: number | undefined = now) => () => sellDraft(order, times(from, until), pressed);
  const end = second + saleSeconds;
  make(second, end)();
  make(second - 90, end - 90)();
  make(second, end + 90)();
  make(second, end, now - 90_000)();
  for (const bad of [make(second - 91, end), make(second, end + 91), make(second, end - 91), make(second + 1, end), make(second, end, now - 91_000),
    make(second, end, now + 1), make(second, end, NaN), () => sellDraft(order, usual, undefined)]) assert.throws(bad);
  for (const change of [{ salt: zeroHash }, { salt: "0x07" as Hex }, { salt: undefined as never }, { effective: second as never }, { effective: "0" + second },
    { effective: second + ".5" }, { effective: toHex(second) as string }, { expiration: "" }, { expiration: undefined as never }])
    assert.throws(() => sellDraft(order, { ...usual, ...change }, now));
  for (const change of [{ id: "UC-13a" }, { id: "UC-11b" }, { signerIndex: 1 }]) assert.throws(() => sellDraft({ ...order, ...change }, usual, now));
});

test("the relay can only let the marketplace sell A's collection", async () => {
  const call = opening(order), relay = fresh();
  assert.deepEqual([call.target, call.account, call.packed], [order.collection, a.address, false]);
  const set = (who: Hex[], on: boolean[]) => encodeFunctionData({ abi: CALLS, functionName: "setMinters", args: [who, on] });
  assert.equal(call.data, set([market], [true]));
  await call.check(call.data);
  const wrong = [set([market], [false]), set([store], [true]), set([market, store], [true, true]), set([], [])];
  for (const data of wrong) await assert.rejects(call.check(data));
  const sig = await a.signTypedData(call.typed as never);
  const make = (change: object = {}, data = call.data, packed = false) => relay.signTransaction({ type: "eip1559", chainId: 80002, nonce: 0, gas: call.cap,
    maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, to: call.target, data: relayData(a.address, data, sig, packed), ...change });
  assert.ok((await inspectRelay(await make(), relay.address, 0, sig, call)).hash);
  for (const raw of [await make({ gas: call.cap + 1n }), await make({ to: market }), await make({ nonce: 1 }), await make({ value: 1n }), await make({}, wrong[0]), await make({}, call.data, true)])
    await assert.rejects(inspectRelay(raw, relay.address, 0, sig, call));
  for (const id of ["UC-13a", "UC-21a"]) assert.throws(() => opening({ ...order, id }));

  const event = { address: order.collection, topics: [openedSales, pad(market)], data: word(1n) };
  const verify = (logs: unknown[]) => opened(logs as never, order, call);
  verify([event]);
  const moved = { address: order.collection, topics: [toEventSelector("Transfer(address,address,uint256)"), pad(a.address), pad(b.address), word(1n)], data: "0x" };
  for (const bad of [[], [event, event], [event, moved], [{ ...event, address: market }], [{ ...event, data: word(0n) }], [{ ...event, topics: [openedSales, pad(store)] }], [event, { ...moved, address: mana }]])
    assert.throws(() => verify(bad));
});

test("the state around the sale is exact, before the permission, after it and with the sale open", async () => {
  const relay = fresh().address, bound = { key: word(21n), tradeId: word(22n) }, open = [{ bound, status: "open" as const }];
  const key = (to: Hex, declaration: string, ...args: Hex[]) => (to + toFunctionSelector(declaration).slice(2) + args.map(x => pad(x).slice(2)).join("")).toLowerCase();
  const stock = (sold: bigint, max = 100_000n) => encodeAbiParameters(parseAbiParameters("string,uint256,uint256,uint256,address,string,string"), ["common", max, sold, 10n ** 18n, a.address, "", ""]);
  const chain = (sent: number, change: Record<string, bigint | Hex> = {}) => {
    const known: Record<string, bigint | Hex> = {
      [key(order.collection, "globalMinters(address)", market)]: BigInt(sent), [key(order.collection, "globalMinters(address)", store)]: 0n,
      [key(order.collection, "getNonce(address)", a.address)]: BigInt(sent), [key(market, "contractSignatureIndex()")]: 3n,
      [key(order.collection, "items(uint256)", "0x00")]: stock(0n),
      [key(market, "cancelledSignatures(bytes32)", bound.key)]: 0n, [key(market, "signatureUses(bytes32)", bound.key)]: 0n, [key(market, "usedTradeIds(bytes32)", bound.tradeId)]: 0n,
      ...Object.fromEntries([a.address, b.address].flatMap(who => [key(market, "signerSignatureIndex(address)", who), key(market, "getNonce(address)", who),
        key(mana, "balanceOf(address)", who), key(order.collection, "balanceOf(address)", who)].map(k => [k, 0n]))),
      latest: BigInt(sent), pending: BigInt(sent), ...change,
    };
    let heights = 0;
    return async (method: string, args: unknown[]) => {
      if (method === "eth_blockNumber") return toHex("moved" in change && heights++ ? 11 : 10);
      if (method === "eth_getBalance") return toHex(5n);
      if (method === "eth_getTransactionCount") return toHex(known[args[1] as string] as bigint);
      const { to, data } = args[0] as { to: Hex; data: Hex }, value = known[(to + data.slice(2)).toLowerCase()];
      assert.notEqual(value, undefined, "an unexpected read");
      return typeof value === "bigint" ? word(value) : value;
    };
  };
  const state = (sent: number, kept: typeof open | [] = [], change = {}) => creatorState(chain(sent, change), order, relay, a.address, sent, kept);
  for (const found of [await state(0), await state(1), await state(1, open)]) assert.deepEqual([found.marketIndex, found.height, found.balance], [3, 10n, 5n]);
  const faults: [string, bigint | Hex][] = [
    [key(order.collection, "globalMinters(address)", market), 0n], [key(order.collection, "globalMinters(address)", store), 1n], [key(order.collection, "getNonce(address)", a.address), 2n],
    [key(order.collection, "items(uint256)", "0x00"), stock(1n)], [key(order.collection, "items(uint256)", "0x00"), stock(0n, 5_000n)],
    [key(market, "cancelledSignatures(bytes32)", bound.key), 1n], [key(market, "signatureUses(bytes32)", bound.key), 1n], [key(market, "usedTradeIds(bytes32)", bound.tradeId), 1n],
    ...[a.address, b.address].flatMap((who): [string, bigint][] => [[key(market, "signerSignatureIndex(address)", who), 1n], [key(market, "getNonce(address)", who), 1n],
      [key(mana, "balanceOf(address)", who), 1n], [key(order.collection, "balanceOf(address)", who), 1n]]),
    ["latest", 2n], ["pending", 2n], ["moved", 1n]];
  for (const [what, value] of faults) await assert.rejects(state(1, open, { [what]: value }), what);
  await assert.rejects(state(0, open));
  await assert.rejects(state(2));
  await assert.rejects(creatorState(chain(1), order, relay, a.address, 1, [{ bound, status: "cancelled" }]));
  // Only A can be the creator.
  await assert.rejects(creatorState(chain(1), order, relay, b.address, 1));
});

test("the page reaches only its creator's own two lists of the Builder", async t => {
  const root = mkdtempSync(join(tmpdir(), "builder-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const own = "/builder-api/v1/" + a.address.toLowerCase(), lists = [own + "/collections?is_published=true", own + "/items"];
  const signed = { "x-identity-auth-chain-0": "{}", "x-identity-timestamp": "1" };
  const life = new Lifetime();
  await life.run(async () => {
    const reached: [string, string][] = [], seen: unknown[] = [];
    const listen = async (name: string) => {
      const server = createServer((req, res) => { reached.push([name, req.url!]); seen.push(req.headers["x-identity-auth-chain-0"]); res.end("{}"); }).listen(0, "127.0.0.1");
      await once(server, "listening");
      life.own(() => { server.close(); server.closeAllConnections(); });
      return (server.address() as { port: number }).port;
    };
    const [api, site] = [await listen("Shop"), await listen("Sites")];
    const open = async (creator?: Hex) => {
      const gate = { creator, browserTrade: true, refuse() { assert.fail("refused"); } } as unknown as Store["gate"];
      const folder = mkdtempSync(join(root, "gate-"));
      const port = await gateway(life, folder, 0, api, site, "test", gate);
      return (path: string, method = "GET", headers: Record<string, string> = signed) => new Promise<number>((resolve, reject) => {
        request({ host: "127.0.0.1", port, path, method, agent: false, ca: readFileSync(join(folder, "cert")), headers }, res => { res.resume(); res.on("end", () => resolve(res.statusCode!)); })
          .on("error", reject).end();
      });
    };
    const ask = await open(a.address);
    for (const path of lists) assert.equal(await ask(path), 200);
    assert.deepEqual(reached.splice(0), lists.map(path => ["Shop", path]));
    assert.deepEqual(seen, ["{}", "{}"]);
    const others = "/builder-api/v1/" + b.address.toLowerCase();
    for (const path of [own + "/collections", own + "/collections?is_published=false", lists[0] + "&page=1", own + "/items?page=1", own + "/items/", own, others + "/items",
      others + "/collections?is_published=true", "/builder-api", "/builder-api/ping", "/builder-api/v1/curations", "/builder-api/v1/collections/curation", "/builder-api/v1/storage/contents/one"])
      assert.equal(await ask(path), 403, path);
    for (const path of lists) {
      for (const method of ["HEAD", "POST", "PUT", "DELETE", "OPTIONS"]) assert.equal(await ask(path, method), 403, method);
      assert.equal(await ask(path, "GET", {}), 403, "without a signature");
      assert.equal(await ask(path, "GET", { ...signed, origin: "https://127.0.0.1:1" }), 403, "from another page");
    }
    assert.equal(reached.length, 0);
    // In every other case the local Shop has no Builder to reach.
    await (await open())(lists[1]);
    assert.ok(reached.every(([name]) => name === "Sites"));
  });
});
