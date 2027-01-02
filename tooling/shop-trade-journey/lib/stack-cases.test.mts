import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, encodeFunctionData, hashTypedData, keccak256, maxUint256, pad, parseAbi, toEventSelector, toFunctionSelector, toHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { envelope, one, relayData } from "./amoy-intent.mts";
import { CALLS } from "./asked.mts";
import { AMOY } from "./places.mts";
import { signedHeaders } from "./signed.mts";
import { cancellation, effect, permission } from "./stack-accept.mts";
import { gateway } from "./stack-gateway.mts";
import { walletDeadline, walletDraft, type TradePost } from "./stack-intent.mts";
import { Lifetime } from "./stack-life.mts";
import { isOffer, planFor, signsTrade, tradeCases, type TradeId } from "./stack-plan.mts";
import { inspectRelay, terms, writeGate } from "./stack-send.mts";
import { item, royalties, tradeSlots } from "./stack-store.mts";

const fresh = () => privateKeyToAccount(generatePrivateKey());
const now = new Date(2027, 0, 3, 10).getTime();
const word = (n: bigint) => toHex(n, { size: 32 });
const { mana, marketplace: market } = AMOY;
const fee = 1_000_000_000n, gas = 90_000n;
const relayed = parseAbi(["function executeMetaTransaction(address,bytes,bytes32,bytes32,uint8)", "function executeMetaTransaction(address,bytes,bytes)"]);
const events = {
  items: toEventSelector("ApprovalForAll(address,address,bool)"), mana: toEventSelector("Approval(address,address,uint256)"),
  cancelled: toEventSelector("SignatureCancelled(address,bytes32)"), transfer: toEventSelector("Transfer(address,address,uint256)"),
};
const ids = ["UC-13a", "UC-14a", "UC-15a", "UC-16a", "UC-17a"] as const;

for (const id of ["UC-13a", "UC-16a"] as const) test(id + " relays only its one exact permission", async () => {
  const signer = fresh(), other = fresh(), relay = fresh(), collection = fresh().address;
  const order = { ...terms(signer.address, collection), other: other.address, token: "1", id };
  const call = permission(order), items = id === "UC-13a";
  assert.equal(call.target, items ? collection : mana);
  assert.equal(call.data, items ? encodeFunctionData({ abi: CALLS, functionName: "setApprovalForAll", args: [market, true] })
    : encodeFunctionData({ abi: CALLS, functionName: "approve", args: [market, one] }));
  const wrong = items ? [
    encodeFunctionData({ abi: CALLS, functionName: "setApprovalForAll", args: [market, false] }),
    encodeFunctionData({ abi: CALLS, functionName: "setApprovalForAll", args: [other.address, true] }),
  ] : [one + 1n, one - 1n, maxUint256].map(amount => encodeFunctionData({ abi: CALLS, functionName: "approve", args: [market, amount] }));
  for (const data of wrong) await assert.rejects(call.check(data));
  const sig = await signer.signTypedData(call.typed as never);
  const make = (data: Hex, limit = 130_000n, packed = false, to = call.target) => relay.signTransaction({ type: "eip1559", chainId: 80002, nonce: 0,
    gas: limit, maxFeePerGas: fee, maxPriorityFeePerGas: fee, to, data: relayData(signer.address, data, sig, packed) });
  assert.ok((await inspectRelay(await make(call.data), relay.address, 0, sig, call)).hash);
  for (const raw of [await make(call.data, 130_001n), await make(call.data, 130_000n, true), await make(call.data, 130_000n, false, market), await make(wrong[0])])
    await assert.rejects(inspectRelay(raw, relay.address, 0, sig, call));
  const log = (to: Hex, topic: Hex, operator: Hex, data: Hex) => ({ address: to, topics: [topic, pad(signer.address), pad(operator)], data });
  const good = log(call.target, items ? events.items : events.mana, market, word(items ? 1n : one));
  const verify = (logs: unknown[]) => effect(logs as never, order, planFor(id)[0].action, call);
  verify([good]);
  const moved = log(call.target, events.transfer, market, word(one));
  for (const bad of [[], [good, good], [good, moved], [{ ...good, address: market }], [{ ...good, data: word(0n) }],
    [log(call.target, good.topics[0], other.address, good.data)]]) assert.throws(() => verify(bad));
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
  assert.deepEqual([call.target, call.cap, call.packed, call.account], [market, 160_000n, true, signer.address]);
  const [trade] = decoded.args[0];
  for (const bad of [another.call.data, encodeFunctionData({ abi: CALLS, functionName: "cancelSignature", args: [[trade, trade] as never] }),
    encodeFunctionData({ abi: CALLS, functionName: "accept", args: [[trade] as never] })]) await assert.rejects(call.check(bad));
  await assert.rejects(cancellation(order, draft, another.post));
  const sig = await signer.signTypedData(call.typed as never);
  const raw = (limit: bigint) => relay.signTransaction({ type: "eip1559", chainId: 80002, nonce: 0, gas: limit, maxFeePerGas: fee,
    maxPriorityFeePerGas: fee, to: market, data: relayData(signer.address, call.data, sig, true) });
  assert.ok(await inspectRelay(await raw(160_000n), relay.address, 0, sig, call));
  await assert.rejects(inspectRelay(await raw(160_001n), relay.address, 0, sig, call));
  const log = { address: market, topics: [events.cancelled, pad(signer.address), hashTypedData(draft.typed as never)], data: "0x" };
  const verify = (logs: unknown[]) => effect(logs as never, order, planFor(id)[1].action, call);
  verify([log]);
  for (const bad of [[], [log, log], [{ ...log, address: mana }], [{ ...log, topics: [events.cancelled, pad(other.address), log.topics[2]] }],
    [{ ...log, topics: [events.cancelled, log.topics[1], hashTypedData(another.draft.typed as never)] }],
    [{ ...log, topics: [events.cancelled, log.topics[1], keccak256(post.signature)] }]]) assert.throws(() => verify(bad));
});

const faults = ["none", "no page", "chain says open", "chain says sold", "Shop says open", "nothing granted", "relay sends another call", "wrong person", "another request", "step after the end"] as const;
for (const id of ids) for (const fault of faults) test(id + " through the gateway / " + fault, async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { seller: holder, permitted, trades, publications, end } = tradeCases[id];
  const plan = planFor(id), offer = isOffer(id), cancels = plan.some(s => s.action === "remove" || s.action === "withdraw");
  if ((fault.startsWith("chain says") || fault === "Shop says open") && !cancels) return t.skip("nothing is cancelled");
  if (fault === "nothing granted" && permitted) return t.skip("the permissions come from setup");
  const root = mkdtempSync(join(tmpdir(), "cases-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  t.mock.method(console, "error", () => {});
  const keys = { a: generatePrivateKey(), b: generatePrivateKey() };
  const actors = { a: privateKeyToAccount(keys.a), b: privateKeyToAccount(keys.b) };
  const relay = fresh(), creator = fresh().address, collector = fresh().address, { collection } = item(creator);
  const payer = holder === "a" ? "b" : "a", maker = offer ? payer : holder, page = fault !== "no page";
  const signer = actors[maker], owner = actors[holder].address, spender = actors[payer].address;
  const slots = tradeSlots(id, { seller: owner, buyer: spender }, creator);

  // A small chain that applies only the relayed call it receives.
  let height = 10, raw: Hex | undefined, sent = 0;
  const head = () => word(BigInt(height));
  const known = new Map<string, Hex>(), stopped = new Set<Hex>();
  const granted = { items: permitted, mana: permitted ? maxUint256 : 0n };
  let logs: unknown[] = [], tx: { to: Hex; data: Hex } | undefined;
  const nonce = (to: string, who: string) => BigInt(sent && tx!.to.toLowerCase() === to.toLowerCase() && who === signer.address.slice(2).toLowerCase());
  const read = async (method: string, args: unknown[]) => {
    if (method === "eth_blockNumber") return toHex(height);
    if (method === "eth_getTransactionCount") return toHex(sent);
    if (method === "eth_getBalance") return toHex(one - gas * fee * BigInt(sent));
    if (method === "eth_getBlockByNumber") return { hash: head(), transactions: [keccak256(raw!)] };
    if (method === "eth_getTransactionByHash") return { hash: keccak256(raw!), blockHash: head(), blockNumber: toHex(height), input: tx!.data,
      nonce: "0x0", to: tx!.to.toLowerCase(), from: relay.address.toLowerCase() };
    if (method === "eth_getTransactionReceipt") return { transactionHash: keccak256(raw!), status: "0x1", blockHash: head(), blockNumber: toHex(height),
      to: tx!.to.toLowerCase(), from: relay.address.toLowerCase(), gasUsed: toHex(gas), effectiveGasPrice: toHex(fee), logs };
    assert.equal(method, "eth_call");
    const { to, data } = args[0] as { to: Hex; data: Hex };
    const key = ("0x" + data.slice(10)) as Hex, who = data.slice(34, 74).toLowerCase();
    const open = (used: Map<string, Hex>) => { assert.ok([...used.values()].includes(key), "a key outside the signer and digest"); return stopped.has(key); };
    const values: Record<string, () => bigint> = {
      "signerSignatureIndex(address)": () => 0n, "contractSignatureIndex()": () => 3n, "getNonce(address)": () => nonce(to, who),
      "ownerOf(uint256)": () => BigInt(owner), "balanceOf(address)": () => one,
      "isApprovedForAll(address,address)": () => BigInt(granted.items), "allowance(address,address)": () => granted.mana,
      "cancelledSignatures(bytes32)": () => BigInt(open(known) && fault !== "chain says open"),
      "signatureUses(bytes32)": () => BigInt(open(known) && fault === "chain says sold"),
      "usedTradeIds(bytes32)": () => 0n, "manaAddress()": () => BigInt(mana), "royaltiesManager()": () => BigInt(royalties),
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
      trade: { id, actors, creator, deadline: walletDeadline(), tickets, passes,
        bind(...args) {
          const bound = slots.bind(...args);
          assert.equal(args[3], page && !offer ? keccak256(rows.at(-1)!.row.signature) : undefined);
          Object.assign(rows.at(-1)!, { key: bound.key, digest: args[1] });
          known.set(rows.at(-1)!.row.id, bound.key);
          return bound;
        },
        headers: who => signedHeaders(keys[who], "POST", "/shop-api/v1/trades", now, { signer: "dcl:marketplace", intent: "dcl:create-trade" }),
        async tick(uuid) { assert.equal(uuid, rows.at(-1)!.row.id); ticks++; return BigInt(++height); } },
      async send(bytes) {
        assert.equal(++sent, 1);
        raw = bytes as Hex;
        height++;
        const { args } = decodeFunctionData({ abi: relayed, data: tx!.data });
        const call = decodeFunctionData({ abi: CALLS, data: args[1] });
        const log = (topic: Hex, third: Hex, data: Hex) => [{ address: tx!.to, topics: [topic, pad(signer.address), third], data }];
        if (call.functionName === "setApprovalForAll") { granted.items = fault !== "nothing granted"; logs = log(events.items, pad(market), word(1n)); }
        else if (call.functionName === "approve") { granted.mana = fault === "nothing granted" ? 0n : one; logs = log(events.mana, pad(market), word(one)); }
        else {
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
      if (req.url === "/contracts/addresses.json") return reply({ amoy: { MANAToken: mana, MarketplaceV5: market, RoyaltiesManager: royalties } });
      if (req.url === "/shop-api/v1/trades") {
        assert.equal(req.headers["x-local-proof"], tickets[rows.length]);
        rows.push({ row: { ...JSON.parse(body), contract: market, createdAt: now, id: crypto.randomUUID() } });
        return reply({ ok: true, data: rows.at(-1)!.row }, 201);
      }
      const found = rows.find(({ row }) => req.url === "/shop-api/v1/trades/" + row.id);
      if (found) {
        // The Shop knows only what the last publication held.
        const status = !found.key || published < ticks + Number(permitted && sent) ? "unknown"
          : stopped.has(found.key) && fault !== "Shop says open" ? "cancelled" : "open";
        return reply({ ok: true, data: { ...found.row, status } });
      }
      if (req.url === "/local/publish") {
        assert.equal(req.headers["x-local-proof"], [...passes, publication][published++]);
        assert.equal(JSON.parse(body).head, height);
        return reply(JSON.parse(body));
      }
      const [to, data] = JSON.parse(body).transactionData.params;
      const other = relayData(signer.address, encodeFunctionData({ abi: CALLS, functionName: "setApprovalForAll", args: [collector, true] }), ("0x" + "11".repeat(64) + "1b") as Hex, false);
      tx = { to, data: fault === "relay sends another call" ? other : data };
      const bytes = await relay.signTransaction({ type: "eip1559", chainId: 80002, gas: 130_000n, maxFeePerGas: fee, maxPriorityFeePerGas: fee, nonce: 0, to, data: tx.data });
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
      const submit = gate.page(port, shop, async state => { notices.push(state); });
      const order = { ...terms(signer.address, collection), other: actors[maker === "a" ? "b" : "a"].address, token: "1", marketIndex: 3, id };
      const { EIP712Domain } = envelope(order, "market", "0x", true).types;
      const who = fault === "wrong person" ? (maker === "a" ? "b" : "a") : maker;
      let first: { draft: ReturnType<typeof walletDraft>; post: TradePost } | undefined;
      for (const [i, part] of plan.entries()) {
        if (signsTrade(part.action)) {
          const draft = walletDraft(order, part.action === "listing" ? "list" : part.action as "offer" | "reprice", String(now / 1000), word(BigInt(i + 1)), walletDeadline());
          const typed = { ...draft.typed, types: { EIP712Domain, ...draft.typed.types } };
          const signature = await submit(who, { params: [signer.address, JSON.stringify(fault === "another request" ? { ...typed, extra: 1 } : typed)] }) as Hex;
          const post = draft.post(signature);
          first ??= { draft, post };
          const headers = await signedHeaders(keys[maker], "POST", "/shop-api/v1/trades", now, { signer: "dcl:marketplace", intent: "dcl:create-trade" });
          await submit(who, { headers, body: post });
        } else {
          const call = first ? await cancellation(order, first.draft, first.post) : permission(order);
          const asked = { ...call.asked, ...(fault === "another request" && { extra: 1 }) };
          const signature = await submit(who, { params: [signer.address, JSON.stringify(asked)] }) as Hex;
          await submit(who, { headers: {}, body: { transactionData: { from: signer.address, params: [call.target, relayData(signer.address, call.data, signature, part.packed)] } } });
        }
      }
      if (fault === "step after the end") await submit(who, { params: [] });
      await gate.verifyTrade();
      return gate.complete();
    };
    if (fault !== "none" && fault !== "no page") {
      await assert.rejects(run());
      assert.throws(() => gate.complete());
      const early = ["relay sends another call", "wrong person", "another request"].includes(fault);
      assert.equal(sent, Number(!early), "the fault, and nothing before it, stopped the run");
      if (fault === "wrong person" || fault === "another request") assert.equal(rows.length, 0);
      // Whatever went wrong, no further request gets through.
      await assert.rejects(gate.page(port, shop, async () => {})(maker, { params: [] }));
      return;
    }
    assert.equal((await run()).length, 1);
    assert.deepEqual([rows.length, ticks, published, sent], [trades, trades, publications, 1]);
    assert.equal(rows.filter(r => stopped.has(r.key!)).length, Number(cancels));
    if (page) assert.deepEqual(notices, id === "UC-14a" ? ["open", "cancelled", "open"] : cancels ? ["open", "cancelled"] : ["open"]);
    assert.equal(stopped.has(rows.at(-1)!.key!), end === "cancelled");
const [asked] = rows.at(-1)!.row.received;
    assert.equal("amount" in asked ? asked.amount : asked.tokenId, offer ? "1" : (id === "UC-14a" ? one * 3n / 2n : one).toString());
    for (let i = 0; i < trades; i++) assert.equal(JSON.parse(readFileSync(join(root, "stored-trade" + (i ? "-2" : "")), "utf8")).id, rows[i].row.id);
    await assert.rejects(run());
  });
});
