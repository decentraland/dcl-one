import { once } from "node:events";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, getAddress, hashTypedData, keccak256, maxUint256, pad, parseAbi, parseAbiParameters, parseTransaction, toEventSelector, toFunctionSelector, toHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { envelope, exactCall, one, relayData } from "./amoy-intent.mts";
import { CALLS } from "./asked.mts";
import { AMOY } from "./places.mts";
import { signedHeaders } from "./signed.mts";
import { acceptance, bought, cancellation, direct, effect, handed, permission, revocation, traded } from "./stack-accept.mts";
import { gateway } from "./stack-gateway.mts";
import { walletDeadline, walletDraft, type TradePost } from "./stack-intent.mts";
import { failedAt, Lifetime } from "./stack-life.mts";
import { isOffer, planFor, signsTrade, tradeCases, type TradeId } from "./stack-plan.mts";
import { inspectRelay, terms, writeGate } from "./stack-send.mts";
import { opening, openedSales, saleCopies, saleSeconds, sellDraft } from "./stack-creator.mts";
import { creditHash, creditTopup, oneCredit } from "./stack-credits.mts";
import { issued } from "./credits.mts";
import { item, royalties, store, tradeSlots } from "./stack-store.mts";

const fresh = () => privateKeyToAccount(generatePrivateKey());
const now = new Date(2027, 0, 3, 10).getTime();
const word = (n: bigint) => toHex(n, { size: 32 });
const { mana, marketplace: market } = AMOY;
const fee = 1_000_000_000n;
const relayed = parseAbi(["function executeMetaTransaction(address,bytes,bytes32,bytes32,uint8)", "function executeMetaTransaction(address,bytes,bytes)"]);
const events = {
  items: toEventSelector("ApprovalForAll(address,address,bool)"), mana: toEventSelector("Approval(address,address,uint256)"),
  cancelled: toEventSelector("SignatureCancelled(address,bytes32)"), transfer: toEventSelector("Transfer(address,address,uint256)"),
};
const ids = ["UC-13a", "UC-14a", "UC-15a", "UC-16a", "UC-17a", "UC-20a", "UC-07b", "UC-21a", "UC-22a", "UC-02a", "UC-07e"] as const;

for (const id of ["UC-13a", "UC-16a"] as const) test(id + " relays only its one exact permission", async () => {
  const signer = fresh(), other = fresh(), relay = fresh(), collection = fresh().address;
  const order = { ...terms(signer.address, collection), other: other.address, token: "1", id };
  const call = permission(order), items = id === "UC-13a", cap = items ? 110_000n : 120_000n;
  assert.deepEqual([call.target, call.cap, call.packed], [items ? collection : mana, cap, false]);
  assert.equal(call.data, items ? encodeFunctionData({ abi: CALLS, functionName: "setApprovalForAll", args: [market, true] })
    : encodeFunctionData({ abi: CALLS, functionName: "approve", args: [market, one] }));
  const wrong = items ? [
    encodeFunctionData({ abi: CALLS, functionName: "setApprovalForAll", args: [market, false] }),
    encodeFunctionData({ abi: CALLS, functionName: "setApprovalForAll", args: [other.address, true] }),
  ] : [one + 1n, one - 1n, maxUint256].map(amount => encodeFunctionData({ abi: CALLS, functionName: "approve", args: [market, amount] }));
  for (const data of wrong) await assert.rejects(call.check(data));
  const sig = await signer.signTypedData(call.typed as never);
  const make = (data: Hex, limit = cap, packed = false, to = call.target) => relay.signTransaction({ type: "eip1559", chainId: 80002, nonce: 0,
    gas: limit, maxFeePerGas: fee, maxPriorityFeePerGas: fee, to, data: relayData(signer.address, data, sig, packed) });
  assert.ok((await inspectRelay(await make(call.data), relay.address, 0, sig, call)).hash);
  for (const raw of [await make(call.data, cap + 1n), await make(call.data, cap, true), await make(call.data, cap, false, market), await make(wrong[0])])
    await assert.rejects(inspectRelay(raw, relay.address, 0, sig, call));
  const log = (to: Hex, topic: Hex, operator: Hex, data: Hex) => ({ address: to, topics: [topic, pad(signer.address), pad(operator)], data });
  const good = log(call.target, items ? events.items : events.mana, market, word(items ? 1n : one));
  const verify = (logs: unknown[]) => effect(logs as never, order, planFor(id)[0].action, call);
  verify([good]);
  const moved = log(call.target, events.transfer, market, word(one));
  for (const bad of [[], [good, good], [good, moved], [{ ...good, address: market }], [{ ...good, data: word(0n) }],
    [log(call.target, good.topics[0], other.address, good.data)]]) assert.throws(() => verify(bad));
});

test("the cancellation event of a real contract call names the digest of the signed trade", async t => {
  // Copied from a UC-15a run on the local fork, whose seller listed token 1 for 1 MANA and took it down.
  // The seller here is made up, so its two topics were worked out again. The real event passed the same check.
  const event = { address: "0x36fd1434a6c4b8ade80c9847c1d15033ce34488c", data: "0x", topics: [
    "0x8c4e82d0c2e3a462d0450cd1797aef55b85987a833dd3d93b61d96824a01410e",
    "0x0000000000000000000000001111111111111111111111111111111111111111",
    "0x0d931b7705efa3cc7d31cb9568b42bdb81b1e8b5cb1b33e553605682aaee126d"] };
  const seller = "0x1111111111111111111111111111111111111111", collection = "0x077b8d2304f93d8983e0a90979f1fc8da9ad153f";
  const effective = 1798896502;
  // In some time zones this moment falls in the minutes that a deadline refuses.
  const prior = process.env.TZ;
  t.after(() => {
    if (prior === undefined) delete process.env.TZ;
    else process.env.TZ = prior;
  });
  process.env.TZ = "UTC";
  t.mock.timers.enable({ apis: ["Date"], now: effective * 1000 });
  const order = { ...terms(seller, collection), other: fresh().address, token: "1", id: "UC-15a" };
  const draft = walletDraft(order, "list", String(effective), "0x3a9999f7da1993f2e834cd48ce72ac553eb7bd440a69c8fde95bfee15720fa3a", walletDeadline());
  // The day's end depends on the computer's time zone, so this is the one that was signed.
  draft.typed.message.checks.expiration = "1801522799";
  const digest = hashTypedData(draft.typed as never);
  assert.equal(digest, event.topics[2]);
  const verify = (own: Hex) => effect([event] as never, order, "remove", { target: market, digest: own } as never);
  verify(digest);
  assert.throws(() => verify(keccak256(digest)));
});

for (const id of ["UC-14a", "UC-15a", "UC-17a"] as const) test(id + " relays only the cancellation of its own signed trade", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const signer = fresh(), other = fresh(), relay = fresh(), collection = fresh().address;
  const order = { ...terms(signer.address, collection), other: other.address, token: "1", id };
  const make = async (salt: bigint) => {
    const draft = walletDraft(order, isOffer(id) ? "offer" : "list", String(now / 1000), word(salt), walletDeadline());
    const post = draft.post(await signer.signTypedData(draft.typed as never));
    return { post, draft, call: await cancellation(order, draft, post) };
  };
  const { call, post, draft } = await make(1n), another = await make(2n);
  const decoded = decodeFunctionData({ abi: CALLS, data: call.data });
  assert.ok(decoded.functionName === "cancelSignature" && decoded.args[0].length === 1);
  assert.deepEqual([call.target, call.cap, call.packed, call.account], [market, 120_000n, true, signer.address]);
  const [trade] = decoded.args[0];
  for (const bad of [another.call.data, encodeFunctionData({ abi: CALLS, functionName: "cancelSignature", args: [[trade, trade] as never] }),
    encodeFunctionData({ abi: CALLS, functionName: "accept", args: [[trade] as never] })]) await assert.rejects(call.check(bad));
  await assert.rejects(cancellation(order, draft, another.post));
  const sig = await signer.signTypedData(call.typed as never);
  const raw = (limit: bigint) => relay.signTransaction({ type: "eip1559", chainId: 80002, nonce: 0, gas: limit, maxFeePerGas: fee,
    maxPriorityFeePerGas: fee, to: market, data: relayData(signer.address, call.data, sig, true) });
  assert.ok(await inspectRelay(await raw(120_000n), relay.address, 0, sig, call));
  await assert.rejects(inspectRelay(await raw(120_001n), relay.address, 0, sig, call));
  const log = { address: market, topics: [events.cancelled, pad(signer.address), hashTypedData(draft.typed as never)], data: "0x" };
  const verify = (logs: unknown[]) => effect(logs as never, order, planFor(id)[1].action, call);
  verify([log]);
  for (const bad of [[], [log, log], [{ ...log, address: mana }], [{ ...log, topics: [events.cancelled, pad(other.address), log.topics[2]] }],
    [{ ...log, topics: [events.cancelled, log.topics[1], hashTypedData(another.draft.typed as never)] }],
    [{ ...log, topics: [events.cancelled, log.topics[1], keccak256(post.signature)] }]]) assert.throws(() => verify(bad));
});

// Written out by hand: the contracts write these for one transferred copy, and for one of each item at a fee of 2.5%.
const zero = "0x0000000000000000000000000000000000000000";
const second = ("0x" + "0".repeat(9) + "1" + "0".repeat(53) + "1") as Hex;
const moves = {
  given: (collection: Hex, from: Hex, to: Hex) => [{ address: collection, topics: [events.transfer, pad(from), pad(to), word(1n)], data: "0x" as Hex }],
  bought(collection: Hex, buyer: Hex, payee: Hex, collector: Hex, from = buyer, items = 2) {
    const paid = (to: Hex, amount: bigint) => ({ address: mana as Hex, topics: [events.transfer, pad(from), pad(to)], data: word(amount) });
    const copy = (token: Hex) => ({ address: collection, topics: [events.transfer, pad(zero), pad(buyer), token], data: "0x" as Hex });
    if (items === 1) return [paid(payee, 975_000_000_000_000_000n), copy(word(1n)), paid(collector, 25_000_000_000_000_000n)];
    return [paid(payee, 975_000_000_000_000_000n), copy(word(1n)), paid(payee, 975_000_000_000_000_000n), copy(second), paid(collector, 50_000_000_000_000_000n)];
  },
};

test("UC-20a relays only the transfer of token 1 from A to B, which moves nothing else", async () => {
  const a = fresh(), b = fresh(), collection = fresh().address;
  const order = { ...terms(a.address, collection), other: b.address, token: "1", id: "UC-20a" };
  const call = await direct(order);
  const safe = parseAbi(["function safeTransferFrom(address,address,uint256)", "function transferFrom(address,address,uint256)", "function safeTransferFrom(address,address,uint256,bytes)"]);
  const encode = (from: Hex, to: Hex, token: bigint) => encodeFunctionData({ abi: safe, functionName: "safeTransferFrom", args: [from, to, token] });
  assert.equal(call.data, encode(a.address, b.address, 1n));
  assert.deepEqual([call.account, call.target, call.packed], [a.address, collection, false]);
  assert.deepEqual([call.typed.domain.name, call.typed.domain.version, call.typed.domain.verifyingContract, call.typed.message.nonce],
    ["Decentraland Collection", "2", collection, "0"]);
  for (const bad of [encode(a.address, collection, 1n), encode(b.address, a.address, 1n), encode(a.address, b.address, 2n),
    encodeFunctionData({ abi: safe, functionName: "transferFrom", args: [a.address, b.address, 1n] }),
    encodeFunctionData({ abi: safe, functionName: "safeTransferFrom", args: [a.address, b.address, 1n, "0x"] })]) await assert.rejects(call.check(bad));
  const good = moves.given(collection, a.address, b.address), [log] = good;
  handed(good as never, order);
  const paid = { address: mana, topics: [events.transfer, pad(a.address), pad(b.address)], data: word(one) };
  for (const bad of [[], [log, log], [log, paid], [{ ...log, address: mana }], [{ ...log, topics: [log.topics[0], log.topics[2], log.topics[1], word(1n)] }],
    [{ ...log, topics: [...log.topics.slice(0, 3), word(2n)] }]]) assert.throws(() => handed(bad as never, order));
});

test("UC-07b relays only its one purchase of both items, and every MANA is accounted for", async () => {
  const a = fresh(), collection = fresh().address, creator = fresh().address, collector = fresh().address;
  const order = { ...terms(a.address, collection), other: fresh().address, token: "1", id: "UC-07b", items: ["0", "1"] };
  const call = await direct(order);
  const entry = (id: bigint, price = 1_000_000_000_000_000_000n, who = a.address) => ({ collection, ids: [id], prices: [price], beneficiaries: [who] });
  const encode = (...entries: ReturnType<typeof entry>[]) => encodeFunctionData({ abi: CALLS, functionName: "buy", args: [entries] });
  assert.equal(call.data, encode(entry(0n), entry(1n)));
  assert.deepEqual([call.account, call.target, call.packed, call.typed.domain.name, call.typed.message.nonce],
    [a.address, store, false, "Decentraland Collection Store", "0"]);
  for (const bad of [encode(entry(1n), entry(0n)), encode(entry(0n)), encode(entry(0n), entry(0n)), encode(entry(0n), entry(1n), entry(1n)),
    encode(entry(0n), entry(1n, 2n * one)), encode(entry(0n), entry(1n, one, collector))]) await assert.rejects(call.check(bad));
  const rates = { collector, fee: 25_000n, royalty: 0n, payee: creator, share: 0n };
  const good = moves.bought(collection, a.address, creator, collector), verify = (logs: unknown[]) => bought(logs as never, order, rates);
  verify(good);
  for (let i = 0; i < good.length; i++) {
    assert.throws(() => verify(good.toSpliced(i, 1)));
    assert.throws(() => verify(good.toSpliced(i, 0, good[i])));
  }
  for (const [i, change] of [[0, { data: word(one) }], [4, { data: word(1n) }], [4, { topics: good[0].topics }], [1, { topics: good[3].topics }], [1, { address: mana }],
    [0, { address: collection }]] as [number, object][]) assert.throws(() => verify(good.with(i, { ...good[i], ...change })));
});

// Written out from the purchase that UC-01a had before the cart. Never derive these.
test("UC-01a still buys one copy of item 0 for 1 MANA, after its one full permission", async () => {
  const buyer = fresh().address, collection = fresh().address;
  const t = terms(buyer, collection);
  assert.deepEqual([t.id, t.account, t.collection, t.items, t.nonces], ["UC-01a", buyer, collection, ["0"], { mana: 0, store: 0, market: 0, collection: 0, credits: 0 }]);
  const bare = (x: string) => x.slice(2).toLowerCase(), n = (x: number | bigint) => x.toString(16).padStart(64, "0");
  assert.equal(await exactCall(t, "store", "0x"), "0x095ea7b3" + n(BigInt(store)) + "f".repeat(64));
  // buy((address,uint256[],uint256[],address[])[]) with one entry: the collection, [0], [1 MANA] and [the buyer].
  const entry = [n(BigInt(collection)), n(0x80), n(0xc0), n(0x100), n(1), n(0), n(1), n(0xde0b6b3a7640000n), n(1), bare(buyer).padStart(64, "0")];
  assert.equal(await exactCall(t, "buy", "0x"), toFunctionSelector("buy((address,uint256[],uint256[],address[])[])") + [n(0x20), n(1), n(0x20), ...entry].join(""));
  for (const id of ["UC-01a", "UC-01i", "--prove-relay"])
    assert.deepEqual(planFor(id).map(s => [s.actor, s.action, s.cap, s.packed]), [["b", "store", 130_000n, false], ["b", "buy", 460_000n, false]]);
});

test("UC-21a relays only its three turn-offs, in the page's order, and each one only once", async t => {
  const { trace, asked, actors } = await lane(t, "UC-21a", "none");
  assert.deepEqual(trace, ["a signs MetaTransaction", "relay sends nonce 0 value 0", "a signs MetaTransaction", "relay sends nonce 1 value 0",
    "a signs MetaTransaction", "relay sends nonce 2 value 0", "publish"]);
  const bare = (x: string) => x.slice(2).toLowerCase(), zero32 = "0".repeat(64);
  const data = ["0x095ea7b3" + bare(pad(store)) + zero32, "0x095ea7b3" + bare(pad(market)) + zero32, "0xa22cb465" + bare(pad(market)) + zero32];
  assert.deepEqual((asked as Record<string, string>[]).map(m => [m.functionSignature, m.nonce, m.from]),
    data.map((d, i) => [d, ["0", "1", "0"][i], actors.a.address]));
  const order = { ...terms(actors.a.address, fresh().address), other: actors.b.address, token: "1", id: "UC-21a" };
  const plan = planFor("UC-21a"), on = [mana, mana, order.collection];
  for (const [i, part] of plan.entries()) {
    const call = revocation(order, part), topics = [i < 2 ? events.mana : events.items, pad(actors.a.address), pad(i ? market : store)];
    assert.deepEqual([call.target.toLowerCase(), call.data, call.packed], [on[i].toLowerCase(), data[i], false]);
    for (const bad of [data[(i + 1) % 3], data[i].slice(0, -1) + "1", "0x"]) await assert.rejects(call.check(bad as Hex));
    const log = { address: on[i], topics, data: word(0n) }, verify = (logs: unknown[]) => effect(logs as never, order, part.action, call);
    verify([log]);
    for (const bad of [[], [log, log], [{ ...log, data: word(1n) }], [{ ...log, data: "0x" }], [{ ...log, address: order.other }],
      [{ ...log, topics: [topics[0], topics[1], pad(i ? store : market)] }], [{ ...log, topics: [topics[0], pad(order.other), topics[2]] }],
      [log, { address: on[i], topics: [events.transfer, pad(order.account), pad(order.other)], data: word(1n) }]]) assert.throws(() => verify(bad));
  }
  const relay = fresh(), signer = actors.a;
  for (const [i, part] of plan.entries()) {
    const call = revocation(order, part), sig = await signer.signTypedData(call.typed as never), cap = [100_000n, 80_000n, 90_000n][i];
    const raw = (limit: bigint, nonce = i) => relay.signTransaction({ type: "eip1559", chainId: 80002, nonce, gas: limit, maxFeePerGas: fee,
      maxPriorityFeePerGas: fee, to: call.target, data: relayData(signer.address, call.data, sig, false) });
    assert.ok(await inspectRelay(await raw(cap), relay.address, i, sig, call));
    for (const bad of [await raw(cap + 1n), await raw(cap, i + 1)]) await assert.rejects(inspectRelay(bad, relay.address, i, sig, call));
  }
  // A step of another case, or a copy of one, has no call.
  assert.throws(() => revocation(order, planFor("UC-20a")[0]));
  assert.throws(() => revocation(order, { ...plan[0] }));
  assert.throws(() => revocation({ ...order, id: "UC-20a" }, plan[0]));
});

const manager = "0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c", creditIds: TradeId[] = ["UC-02a", "UC-07e"];
const creditUsed = "0xa68d6ae15d7c3b8ca4d13dbccb4762b825753f5bbafab66b88d893af0c1b7179", creditsUsed = "0xbf0c0494baf6ed7e1481b0ec6d3ed75f70442f3ac8d509e54e80251640471373";
const batchPath = "/shop-api/v1/credit-authorizations/batch", submittedPath = "/shop-api/v1/credit-authorizations/submitted";
/** What the page asks A to sign: the payment with the credit it got. The page picks only the inner call's salt and expiry. */
async function pageCredit(order: ReturnType<typeof terms>, credit: ReturnType<typeof issued>) {
  const inner = encodeFunctionData({ abi: CALLS, functionName: "useCredits", args: [{ credits: [], creditsSignatures: [], customExternalCallSignature: "0x", maxUncreditedValue: 0n,
    maxCreditedValue: 0n, externalCall: { target: order.collection, selector: "0x00000000", data: "0x", expiresAt: BigInt(now / 1000 + 86400), salt: word(5n) } }] });
  const data = await exactCall(order, "credits", inner, credit);
  return { data, target: manager as Hex, asked: envelope(order, "credits", data, true) };
}
/** One signed POST to the local gateway, and its status. An empty `from` is a request without an origin. */
function askGateway(root: string, port: number, path: string, body: unknown, from: string, signed = true) {
  return new Promise<number>((resolve, reject) => {
    const req = httpsRequest({ host: "127.0.0.1", port, path, method: "POST", agent: false, ca: readFileSync(join(root, "cert")),
      headers: { "content-type": "application/json", ...(signed && { "x-identity-auth-chain-0": "{}" }), ...(from && { origin: from }) } }, res => { res.resume(); res.on("end", () => resolve(res.statusCode!)); });
    req.on("error", reject).end(JSON.stringify(body));
  });
}

const faults = ["none", "no page", "chain says open", "chain says sold", "Shop says open", "nothing granted", "relay sends another call", "wrong person", "another request", "step after the end", "Store nonce moved", "no credit", "credit asked twice", "manager pays more", "another payment reported", "report not recorded", "report answered 500", "no report"] as const;
const routeFaults = ["credits routes", "another amount", "card from the page", "no identity", "cancel"] as const;
type Input = { who: "a" | "b"; input: Parameters<ReturnType<Awaited<ReturnType<typeof writeGate>>["page"]>>[1] };
const people = () => ({ desk: fresh(), keys: { a: generatePrivateKey(), b: generatePrivateKey() }, relay: fresh(), creator: fresh().address, collector: fresh().address });

/** One whole run of a case. `script` sends these inputs instead of the page's own. Returns what the guard was sent and did. */
async function lane(t: TestContext, id: TradeId, fault: typeof faults[number] | typeof routeFaults[number] = "none", { desk, keys, relay, creator: treasury, collector } = people(), script?: Input[]) {
  t.mock.timers.reset();
  t.mock.reset();
  t.mock.timers.enable({ apis: ["Date"], now });
  const { seller: holder, permitted, trades, publications, end } = tradeCases[id];
  const plan = planFor(id), offer = isOffer(id), cancels = plan.some(s => s.action === "remove" || s.action === "withdraw");
  const root = mkdtempSync(join(tmpdir(), "cases-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  t.mock.method(console, "error", () => {});
  let recording = true;
  const inputs: Input[] = [], trace: string[] = [], asked: unknown[] = [];
  const actors = { a: privateKeyToAccount(keys.a), b: privateKeyToAccount(keys.b) };
  // In a creator's case, A is who made the collection.
  const makes = id === "UC-22a", creator = makes ? actors.a.address : treasury;
  let opened = false;
  const { collection } = item(creator, id === "UC-07b" || id === "UC-07e" ? 2 : 1, makes), credited = end === "credited", copies = id === "UC-02a" ? 1n : 2n, cart = end === "bought", given = end === "given", turnsOff = end === "revoked", sends = turnsOff ? 3 : 1, gas = turnsOff ? 70_000n : 90_000n;
  const payer = holder === "a" ? "b" : "a", maker = offer || cart || credited ? payer : holder, page = fault !== "no page";
  const sells = end === "sold", taker = maker === "a" ? "b" : "a", sender = actors[sells ? taker : maker];
  for (const who of ["a", "b"] as const) {
    const sign = actors[who].signTypedData;
    t.mock.method(actors[who], "signTypedData", async (typed: never) => {
      trace.push(who + " signs " + (typed as { primaryType: string }).primaryType);
      asked.push((typed as { message: unknown }).message);
      return sign(typed);
    });
  }
  const signer = actors[maker], owner = actors[holder].address, spender = actors[payer].address;
  const lines = ["0", "1"].slice(0, Number(copies));
  const credit = credited ? oneCredit({ account: spender, signer: desk.address, items: lines.map(x => collection + ":" + x) }) : undefined;
  const asksCredit = { items: lines.map(itemId => ({ contractAddress: collection, itemId })) };
  let posts: string[] = [];
  /** What the node signs: 2% over the price, for five minutes. */
  const signsCredit = async () => {
    const value = copies * 1_020_000_000_000_000_000n, expires = now / 1000 + 300, salt = word(77n), amount = String(value);
    return { credit: { id: salt, amount, availableAmount: amount, expiresAt: expires, contract: manager,
      signature: await desk.signMessage({ message: { raw: creditHash(spender, { value, expires: BigInt(expires), salt }) } }) },
    maxCreditedValue: amount, usdCents: 30 * lines.length, oracleRate: "25",
    lines: lines.map(itemId => ({ usdCents: 30, tradeId: null, contractAddress: collection, itemId, name: null })) };
  };
  const slots = tradeSlots(id, { seller: owner, buyer: spender }, creator);

  // A small chain that applies only the relayed call it receives.
  let height = 10, raw: Hex | undefined, sent = 0;
  const head = () => word(BigInt(height));
  const known = new Map<string, Hex>(), stopped = new Set<Hex>();
  const granted = { items: permitted || turnsOff, mana: permitted ? maxUint256 : 0n };
  const allowed = new Map<string, bigint>([store, market].map(x => [x.slice(2).toLowerCase(), maxUint256])), calls = new Map<string, number>();
  let logs: unknown[] = [], tx: { to: Hex; data: Hex } | undefined;
  const nonce = (to: string, who: string) => BigInt(who === sender.address.slice(2).toLowerCase() ? calls.get(to.toLowerCase()) ?? 0 : 0);
  const read = async (method: string, args: unknown[]) => {
    if (method === "eth_blockNumber") return toHex(height);
    if (method === "eth_getTransactionCount") return toHex(sent);
    if (method === "eth_getBalance") return toHex(one - gas * fee * BigInt(sent));
    if (method === "eth_getBlockByNumber") return { hash: head(), transactions: [keccak256(raw!)] };
    if (method === "eth_getTransactionByHash") return { hash: keccak256(raw!), blockHash: head(), blockNumber: toHex(height), input: tx!.data,
      nonce: toHex(sent - 1), to: tx!.to.toLowerCase(), from: relay.address.toLowerCase() };
    if (method === "eth_getTransactionReceipt") return { transactionHash: keccak256(raw!), status: "0x1", blockHash: head(), blockNumber: toHex(height),
      to: tx!.to.toLowerCase(), from: relay.address.toLowerCase(), gasUsed: toHex(gas), effectiveGasPrice: toHex(fee), logs };
    assert.equal(method, "eth_call");
    const { to, data } = args[0] as { to: Hex; data: Hex };
    const key = ("0x" + data.slice(10)) as Hex, who = data.slice(34, 74).toLowerCase();
    const open = (used: Map<string, Hex>) => { assert.ok([...used.values()].includes(key), "a key outside the signer and digest"); return stopped.has(key); };
    if (makes && data.startsWith(toFunctionSelector("items(uint256)")))
      return encodeAbiParameters(parseAbiParameters("string,uint256,uint256,uint256,address,string,string"), ["common", BigInt(saleCopies), 0n, one, creator, "", ""]);
    const values: Record<string, () => bigint> = {
      "globalMinters(address)": () => BigInt(opened && who === market.slice(2).toLowerCase()),
      "signerSignatureIndex(address)": () => 0n, "contractSignatureIndex()": () => 3n, "getNonce(address)": () => fault === "Store nonce moved" && to.toLowerCase() === store.toLowerCase() && sent ? 1n : nonce(to, who),
      "ownerOf(uint256)": () => BigInt(cart || credited || ((sells || (given && fault !== "nothing granted")) && sent) ? spender : owner),
      "balanceOf(address)": () => makes ? 0n : credited ? (to === collection ? copies * BigInt(sent) : who === manager.slice(2) ? 5n * one - BigInt(sent) * (copies * one + BigInt(fault === "manager pays more")) : 0n) : turnsOff ? to === collection ? 1n : who === owner.slice(2).toLowerCase() ? 0n : one : to === collection ? BigInt(2 * sent) : sells && sent ? 0n : cart ? 2n * one * BigInt(!sent || fault === "nothing granted") : one,
      "isApprovedForAll(address,address)": () => BigInt(granted.items), "allowance(address,address)": () => credited ? 0n : turnsOff ? allowed.get(data.slice(98).toLowerCase())! : cart ? maxUint256 - 2n * one * BigInt(sent) : granted.mana - (sells && sent ? one : 0n),
      "acceptedToken()": () => BigInt(mana), "feeOwner()": () => BigInt(collector), "fee()": () => 25000n,
      "cancelledSignatures(bytes32)": () => BigInt(open(known) && fault !== "chain says open"),
      "signatureUses(bytes32)": () => { const gone = open(known); return BigInt((sells && !!sent) || (gone && fault === "chain says sold")); },
      "usedTradeIds(bytes32)": () => BigInt(sells && !!sent), "manaAddress()": () => BigInt(mana), "royaltiesManager()": () => BigInt(royalties),
      "feeCollector()": () => BigInt(collector), "getRoyaltiesReceiver(address,uint256)": () => BigInt(creator),
      "feeRate()": () => 10000n, "royaltiesRate()": () => 15000n,
    };
    for (const [fn, value] of Object.entries(values)) if (data.startsWith(toFunctionSelector(fn))) return word(value());
    throw Error("Unexpected call");
  };
  const life = new Lifetime();
  await life.run(async () => {
    const tickets = Array.from({ length: trades }, (_, i) => "trade" + i);
    const passes = Array.from({ length: publications - 1 }, (_, i) => word(BigInt(i + 1)).slice(2)), publication = word(9n).slice(2);
    const rows: { row: TradePost & { id: string; createdAt: number; contract: Hex }; key?: Hex; digest?: Hex }[] = [];
    let published = 0, ticks = 0;
    const gate = await writeGate(life, {
      browserTrade: page, root, buyer: actors.b, collection, relay: relay.address, verify: async () => {}, read, publication,
      trade: { id, actors, creator, deadline: walletDeadline(), tickets, passes, credit,
        bind(...args) {
          const bound = slots.bind(...args);
          assert.equal(args[3], page && !offer ? keccak256(rows.at(-1)!.row.signature) : undefined);
          Object.assign(rows.at(-1)!, { key: bound.key, digest: args[1] });
          known.set(rows.at(-1)!.row.id, bound.key);
          return bound;
        },
        headers: who => signedHeaders(keys[who], "POST", "/shop-api/v1/trades", now, { signer: "dcl:marketplace", intent: "dcl:create-trade" }),
        async tick(uuid) { trace.push("tick"); assert.equal(uuid, rows.at(-1)!.row.id); ticks++; return BigInt(++height); } },
      async send(bytes) {
        assert.ok(++sent <= sends);
        calls.set(tx!.to.toLowerCase(), (calls.get(tx!.to.toLowerCase()) ?? 0) + 1);
        const { nonce: order = 0, value = 0n } = parseTransaction(bytes as Hex);
        trace.push("relay sends nonce " + order + " value " + value);
        raw = bytes as Hex;
        height++;
        const { args } = decodeFunctionData({ abi: relayed, data: tx!.data });
        const call = decodeFunctionData({ abi: CALLS, data: args[1] });
        const log = (topic: Hex, third: Hex, data: Hex) => [{ address: tx!.to, topics: [topic, pad(signer.address), third], data }];
        if (turnsOff) {
          assert.ok(call.functionName === "approve" || call.functionName === "setApprovalForAll");
          const [who, value] = call.args as [Hex, bigint | boolean];
          assert.equal(BigInt(value), 0n);
          if (fault !== "nothing granted") { if (call.functionName === "approve") allowed.set(who.slice(2).toLowerCase(), 0n); else granted.items = false; }
          logs = log(call.functionName === "approve" ? events.mana : events.items, pad(who), word(0n));
        }
        else if (call.functionName === "setApprovalForAll") { granted.items = fault !== "nothing granted"; logs = log(events.items, pad(market), word(1n)); }
        else if (call.functionName === "setMinters") {
          assert.deepEqual(call.args, [[getAddress(market)], [true]]);
          opened = fault !== "nothing granted";
          logs = [{ address: tx!.to, topics: [openedSales, pad(market)], data: word(1n) }];
        }
        else if (call.functionName === "approve") { granted.mana = fault === "nothing granted" ? 0n : one; logs = log(events.mana, pad(market), word(one)); }
        else if (call.functionName === "safeTransferFrom") logs = moves.given(collection, owner, spender);
        else if ((call.functionName as string) === "useCredits") {
          const used = (await signsCredit()).credit, two = (...x: bigint[]) => ("0x" + x.map(v => word(v).slice(2)).join("")) as Hex;
          // The manager pays what the buyer would, and then says what it spent.
          logs = [...moves.bought(collection, spender, creator, collector, manager as Hex, lines.length),
            { address: manager, topics: [creditUsed, pad(spender), creditHash(spender, { value: BigInt(used.amount), expires: BigInt(used.expiresAt), salt: used.id })],
              data: two(BigInt(used.amount), BigInt(used.expiresAt), BigInt(used.id), copies * one) },
            { address: manager, topics: [creditsUsed, pad(spender)], data: two(copies * one, copies * one) }];
        }
        else if (call.functionName === "buy") logs = moves.bought(collection, spender, creator, collector);
        else if (sells) {
          assert.equal(call.functionName, "accept");
          const paid = (who: Hex, amount: bigint) => ({ address: mana, topics: [events.transfer, pad(spender), pad(who)], data: word(amount) });
          logs = [{ address: market, topics: [traded, pad(sender.address), keccak256(rows[0].row.signature), rows[0].digest!] },
            { address: collection, topics: [events.transfer, pad(owner), pad(spender), word(1n)], data: "0x" },
            paid(owner, one * 985n / 1000n), paid(creator, one * 15n / 1000n)];
        } else {
          assert.equal(call.functionName, "cancelSignature");
          stopped.add(rows[0].key!);
          logs = log(events.cancelled, rows[0].digest!, "0x");
        }
        return keccak256(raw);
      },
    });
    const api = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const reply = (data: unknown, status = 200) => { res.writeHead(status).end(JSON.stringify(data)); };
      if (req.url === "/contracts/addresses.json") return reply({ amoy: { MANAToken: mana, MarketplaceV5: market, RoyaltiesManager: royalties, CollectionStore: store } });
      if (req.url === "/shop-api/v1/trades") {
        assert.equal(req.headers["x-local-proof"], tickets[rows.length]);
        trace.push("store trade");
        rows.push({ row: { ...JSON.parse(body), contract: market, createdAt: now, id: crypto.randomUUID() } });
        return reply({ ok: true, data: rows.at(-1)!.row }, 201);
      }
      if (/^\/(?:credits|shop-api\/v1\/credit-auth)/.test(req.url!)) {
        assert.ok(req.headers["x-identity-auth-chain-0"] && !req.headers["x-local-proof"]);
        posts.push(req.url!);
        if (req.url === submittedPath) return reply({ recorded: fault === "report not recorded" ? 0 : 1 }, fault === "report answered 500" ? 500 : 200);
        return reply(req.url!.endsWith("/batch") ? await signsCredit() : { ok: true });
      }
      const found = rows.find(({ row }) => req.url === "/shop-api/v1/trades/" + row.id);
      if (found) {
        // The Shop knows only what the last publication held.
        const status = !found.key || published < ticks + Number(permitted && sent) ? "unknown"
          : stopped.has(found.key) && fault !== "Shop says open" ? "cancelled" : sells && sent ? "sold" : "open";
        trace.push("trade is " + status);
        return reply({ ok: true, data: { ...found.row, status } });
      }
      if (req.url === "/local/publish") {
        assert.equal(req.headers["x-local-proof"], [...passes, publication][published++]);
        assert.equal(JSON.parse(body).head, height);
        trace.push("publish");
        return reply(JSON.parse(body));
      }
      const [to, data] = JSON.parse(body).transactionData.params;
      const other = relayData(sender.address, encodeFunctionData({ abi: CALLS, functionName: "setApprovalForAll", args: [collector, true] }), ("0x" + "11".repeat(64) + "1b") as Hex, false);
      tx = { to, data: fault === "relay sends another call" ? other : data };
      const bytes = await relay.signTransaction({ type: "eip1559", chainId: 80002, gas: turnsOff ? 80_000n : 110_000n, maxFeePerGas: fee, maxPriorityFeePerGas: fee, nonce: sent, to, data: tx.data });
      const result = await fetch("http://127.0.0.1:" + gate.port + "/" + gate.ticket, { method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", method: "eth_sendRawTransaction", params: [bytes], id: 1 }) });
      await result.body?.cancel();
      reply({ ok: true, txHash: keccak256(bytes) }, result.status);
    }).listen(0, "127.0.0.1");
    await once(api, "listening");
    life.own(() => { api.close(); api.closeAllConnections(); });
    const { port: shop } = api.address() as { port: number };
    const port = await gateway(life, root, 0, shop, undefined, "test", gate);
    const notices: string[] = [];
    const run = async () => {
      if (!page) return gate.run(port, shop);
      const send = gate.page(port, shop, async state => { notices.push(state); }, () => now);
      const submit = (who: "a" | "b", input: Input["input"]) => { if (recording) inputs.push(structuredClone({ who, input })); return send(who, input); };
      const origin = "https://127.0.0.1:" + port, asks = (path: string, body: unknown, from: string | undefined = origin) => askGateway(root, port, path, body, from);
      let paid: ReturnType<typeof issued> | undefined;
      if ((routeFaults as readonly string[]).includes(fault)) {
        const card = "/credits/topup/mock-card", ten = { credits: creditTopup };
        const tries = fault === "credits routes" ? [asks(card, ten, ""), asks(batchPath, asksCredit), asks(submittedPath, {})]
          : [fault === "another amount" ? asks(card, { credits: "11" }, "") : fault === "card from the page" ? asks(card, ten)
            : fault === "no identity" ? askGateway(root, port, batchPath, asksCredit, origin, false) : asks("/shop-api/v1/credit-authorizations/cancel", {})];
        for (const status of await Promise.all(tries)) assert.equal(status, 403);
        assert.deepEqual([posts, sent], [[], 0]);
        return [];
      }
      if (credited) {
        // The guard takes the card's one amount from the case, and the one credit that the page asks for.
        assert.equal(await asks("/credits/topup/mock-card", { credits: creditTopup }, ""), 200);
        if (fault !== "no credit") assert.equal(await asks(batchPath, asksCredit), 200);
        if (fault === "credit asked twice") assert.equal(await asks(batchPath, asksCredit), 403);
        paid = issued(asksCredit, await signsCredit());
      }
      if (script) {
        for (const { who, input } of script) await submit(who, input);
        return gate.complete();
      }
      const order = { ...terms(signer.address, collection), other: actors[maker === "a" ? "b" : "a"].address, token: "1", marketIndex: 3, id, items: cart || credited ? lines : ["0"] };
      const { EIP712Domain } = envelope(order, "market", "0x", true).types;
      const who = fault === "wrong person" ? (maker === "a" ? "b" : "a") : maker;
      let first: { draft: ReturnType<typeof walletDraft>; post: TradePost } | undefined;
      for (const [i, part] of plan.entries()) {
        if (signsTrade(part.action)) {
          const draft = makes ? sellDraft(order, { effective: String(now / 1000), expiration: String(now / 1000 + saleSeconds), salt: word(BigInt(i + 1)) }, now)
            : walletDraft(order, part.action === "listing" ? "list" : part.action as "offer" | "reprice", String(now / 1000), word(BigInt(i + 1)), walletDeadline());
          const typed = { ...draft.typed, types: { EIP712Domain, ...draft.typed.types } };
          const signature = await submit(who, { params: [signer.address, JSON.stringify(fault === "another request" ? { ...typed, extra: 1 } : typed)] }) as Hex;
          const post = draft.post(signature);
          first ??= { draft, post };
          const headers = await signedHeaders(keys[maker], "POST", "/shop-api/v1/trades", now, { signer: "dcl:marketplace", intent: "dcl:create-trade" });
          await submit(who, { headers, body: post });
        } else {
          const call = credited ? await pageCredit(order, paid!) : makes ? opening(order) : turnsOff ? revocation(order, part) : !trades ? await direct(order) : !first ? permission(order) : await (sells ? acceptance : cancellation)(order, first.draft, first.post);
          const who = (fault === "wrong person") === sells ? maker : taker;
          const asked = { ...call.asked, ...(fault === "another request" && { extra: 1 }) };
          const signature = await submit(who, { params: [sender.address, JSON.stringify(asked)] }) as Hex;
          await submit(who, { headers: {}, body: { transactionData: { from: sender.address, params: [call.target, relayData(sender.address, call.data, signature, part.packed)] } } });
        }
      }
      if (credited) {
        const report = (salt: Hex) => asks(submittedPath, { salts: [salt], txHash: gate.relay[0].hash });
        if (fault === "another payment reported") { assert.equal(await report(word(78n)), 403); }
        else if (fault === "report not recorded" || fault === "report answered 500") assert.equal(await report(word(77n)), 403);
        else if (fault === "no report") {
          // The payment itself is whole. Only the last check knows that the page said nothing.
          gate.complete();
          await gate.reported(200);
        }
        else if (fault === "none") {
          assert.throws(() => gate.complete(true));
          // The run can start to wait before the page reports.
          const waits = gate.reported();
          assert.equal(await report(word(77n)), 200);
          await waits;
          gate.complete(true);
          assert.deepEqual(posts, ["/credits/topup/mock-card", batchPath, submittedPath]);
        }
      }
      if (fault === "step after the end") await submit(who, { params: [] });
      await gate.verifyTrade();
      return gate.complete(fault === "none");
    };
    if (script) {
      await assert.rejects(run());
      assert.throws(() => gate.complete());
      const count = inputs.length;
      for (const { who, input } of script) await assert.rejects(gate.page(port, shop, async () => {})(who, input));
      assert.equal(inputs.length, count);
      return;
    }
    if ((routeFaults as readonly string[]).includes(fault)) return void await run();
    if (fault !== "none" && fault !== "no page") {
      await assert.rejects(run());
      assert.throws(() => gate.complete());
      const early = ["relay sends another call", "wrong person", "another request", "no credit", "credit asked twice"].includes(fault);
      assert.equal(sent, early ? 0 : fault === "step after the end" ? sends : 1, "the fault, and nothing before it, stopped the run");
      if (fault === "wrong person" || fault === "another request") assert.equal(rows.length, 0);
      // Whatever went wrong, no further request gets through.
      await assert.rejects(gate.page(port, shop, async () => {})(maker, { params: [] }));
      return;
    }
    assert.equal((await run()).length, sends);
    assert.deepEqual([rows.length, ticks, published, sent], [trades, trades, publications, sends]);
    assert.equal(rows.filter(r => stopped.has(r.key!)).length, Number(cancels));
    if (page) assert.deepEqual(notices, !trades ? [end] : id === "UC-14a" ? ["open", "cancelled", "open"] : sells ? ["open", "sold"] : cancels ? ["open", "cancelled"] : ["open"]);
    if (trades) {
      assert.equal(stopped.has(rows.at(-1)!.key!), end === "cancelled");
      const [wanted] = rows.at(-1)!.row.received;
      assert.equal("amount" in wanted ? wanted.amount : wanted.tokenId, offer ? "1" : makes ? "200000000000000000" : (id === "UC-14a" ? one * 3n / 2n : one).toString());
      for (let i = 0; i < trades; i++) assert.equal(JSON.parse(readFileSync(join(root, "stored-trade" + (i ? "-2" : "")), "utf8")).id, rows[i].row.id);
    }
    recording = false;
    await assert.rejects(run());
  });
  return { inputs, trace, asked, sent, stored: trace.filter(x => x === "store trade").length, actors, collection };
}

// A cancelled state needs a cancellation, and a permission can only be missing where setup didn't give it.
// A payment with Credits needs its page: without one there is no credit to sign with.
const applies = (id: TradeId, fault: typeof faults[number]) => fault === "no page" ? !creditIds.includes(id) : fault === "Store nonce moved" ? id === "UC-21a" || creditIds.includes(id)
  : ["no credit", "credit asked twice", "manager pays more", "another payment reported", "report not recorded", "report answered 500", "no report"].includes(fault) ? creditIds.includes(id) : creditIds.includes(id) && fault === "nothing granted" ? false : fault === "nothing granted" ? !tradeCases[id].permitted
  : !(fault.startsWith("chain says") || fault === "Shop says open") || planFor(id).some(s => s.action === "remove" || s.action === "withdraw");
for (const id of ids) for (const fault of faults.filter(f => applies(id, f))) test(id + " through the gateway / " + fault, t => lane(t, id, fault).then(() => {}));

// Written out from the two fixed sequences that the guard had before it followed a declared plan. Never derive these.
const sequence = (maker: string, taker: string) => [maker + " signs Trade", "store trade", "trade is unknown", "tick", "publish", "trade is open",
  taker + " signs MetaTransaction", "relay sends nonce 0 value 0", "publish", "trade is sold"];
for (const page of [true, false]) for (const id of ["UC-11b", "UC-18a"] as const) test(id + (page ? " with a page" : " without a page") + " keeps its original sequence and values", async t => {
  const { trace, asked, actors, collection } = await lane(t, id, page ? "none" : "no page");
  assert.deepEqual(trace, id === "UC-11b" ? sequence("a", "b") : sequence("b", "a"));
  const [trades, buys] = id === "UC-11b" ? [["a", "listing"], ["b", "resale"]] : [["b", "offer"], ["a", "accept"]];
  assert.deepEqual(planFor(id).map(part => [part.actor, part.action, part.cap, part.packed]), [[...trades, 0n, false], [...buys, 450_000n, true]]);
  assert.equal(asked.length, 2);
  const [trade, call] = asked as [{ checks: Record<string, unknown>; sent: object[]; received: object[] }, Record<string, unknown>];
  const copy = { assetType: "3", contractAddress: collection, value: "1", extra: "0x" };
  const price = { assetType: "1", contractAddress: mana, value: "1000000000000000000", extra: "0x" };
  const lower = (x: unknown) => JSON.parse(JSON.stringify(x).toLowerCase());
  assert.deepEqual(lower(trade.sent), lower([id === "UC-11b" ? copy : price]));
  assert.deepEqual(lower(trade.received), lower([id === "UC-11b" ? { ...price, beneficiary: actors.a.address } : { ...copy, beneficiary: actors.b.address }]));
  const { uses, contractSignatureIndex, signerSignatureIndex, externalChecks } = trade.checks;
  assert.deepEqual([uses, contractSignatureIndex, signerSignatureIndex, externalChecks].map(String), ["1", "3", "0", ""]);
  assert.deepEqual([call.nonce, call.from], ["0", actors[id === "UC-11b" ? "b" : "a"].address]);
  const { functionName, args } = decodeFunctionData({ abi: CALLS, data: call.functionData as Hex });
  assert.ok(functionName === "accept" && args[0].length === 1 && args[0][0].signer === actors[id === "UC-11b" ? "a" : "b"].address);
});

for (const id of Object.keys(tradeCases) as TradeId[]) test(id + " refuses a step out of order, repeated, extra or of another case", async t => {
  const who = people();
  const { inputs, sent, stored } = await lane(t, id, "none", who);
  assert.deepEqual([inputs.length, sent, stored], [2 * planFor(id).length, id === "UC-21a" ? 3 : 1, tradeCases[id].trades]);
  const scripts: Input[][] = [[...inputs, inputs[0]], [...inputs, inputs.at(-1)!]];
  for (let i = 0; i < inputs.length; i++) {
    const before = inputs.slice(0, i);
    if (i + 1 < inputs.length) scripts.push([...before, inputs[i + 1]]);
    if (i) scripts.push([...before, inputs[i - 1]]);
  }
  for (const other of Object.keys(tradeCases) as TradeId[]) {
    const entry = (await lane(t, other, "none", who)).inputs.find(x => !inputs.some(own => isDeepStrictEqual(own, x)));
    // A case can share every entry of another one, as UC-14a starts like UC-15a. Then order and count refuse it.
    if (entry) scripts.push([entry], [...inputs, entry]);
  }
  for (const script of scripts) {
    const done = await lane(t, id, "none", who, script);
    // Only the inputs before the wrong one had any effect.
    const good = script.findIndex((x, i) => !isDeepStrictEqual(x, inputs[i]));
    const steps = planFor(id).slice(0, Math.floor((good < 0 ? script.length : good) / 2));
    assert.equal(done.inputs.length, (good < 0 ? script.length : good + 1));
    assert.equal(done.stored, steps.filter(part => signsTrade(part.action)).length);
    assert.equal(done.sent, steps.filter(part => !signsTrade(part.action)).length);
  }
});

test("a payment with Credits never starts without a page, nor without its credit's desk", async t => {
  for (const id of creditIds) await assert.rejects(lane(t, id, "no page"));
  const a = fresh(), b = fresh();
  for (const [id, credit] of [["UC-02a", undefined], ["UC-07b", oneCredit({ account: a.address, signer: b.address, items: ["x"] })]] as const)
    await assert.rejects(new Lifetime().run(async () => { await writeGate(new Lifetime(), { browserTrade: true, root: "/nowhere", buyer: b, collection: a.address, relay: fresh().address, publication: "last",
      verify: async () => {}, read: async () => assert.fail("read"), send: async () => assert.fail("send"),
      trade: { id, actors: { a, b }, creator: a.address, deadline: 0, tickets: [], passes: [], credit, bind: () => assert.fail("bind"),
        headers: async () => assert.fail("headers"), tick: async () => assert.fail("tick") } }); }), /refused/);
});

test("the first refusal says once which check it was, and never a value", async t => {
  await lane(t, "UC-02a", "manager pays more");
  // The lane collects what the guard says.
  const { calls } = (console.error as unknown as { mock: { calls: { arguments: [string, string[]] }[] } }).mock;
  assert.equal(calls.length, 1);
  const [phase, at] = calls[0].arguments;
  assert.equal(phase, "Refused while reserved");
  assert.ok(at.some(x => x.startsWith("stack-send.mts:")) && at.every(x => /^[a-z-]+\.mts:\d+:\d+$/.test(x)), String(at));
  const secret = Error("0x" + "ab".repeat(32) + " /tmp/run/private.mts:1:2");
  assert.ok(failedAt(secret)[0].startsWith("stack-cases.test.mts:") && !/private|0x/.test(String(failedAt(secret))));
  assert.deepEqual([failedAt("text"), failedAt(undefined)], [[], []]);
});

test("the gateway takes only the three exact writes of a payment with Credits", async t => {
  // In any other case none of them exists, and a refused one ends the run.
  await lane(t, "UC-07b", "credits routes");
  for (const wrong of ["another amount", "card from the page", "no identity", "cancel"] as const) await lane(t, "UC-02a", wrong);
});

test("a case with no declared steps gets no guard", async () => {
  for (const id of ["UC-35a", "UC-12a", "UC-01a", "", "constructor"]) {
    const life = new Lifetime();
    await life.run(async () => {
      const a = fresh(), b = fresh();
      await assert.rejects(writeGate(life, { browserTrade: true, root: "/nowhere", buyer: b, collection: a.address, relay: fresh().address, publication: "last",
        verify: async () => {}, read: async () => assert.fail("read"), send: async () => assert.fail("send"),
        trade: { id: id as TradeId, actors: { a, b }, creator: a.address, deadline: 0, tickets: ["one"], passes: [], bind: () => assert.fail("bind"),
          headers: async () => assert.fail("headers"), tick: async () => assert.fail("tick") } }), /refused/);
    });
  }
});
