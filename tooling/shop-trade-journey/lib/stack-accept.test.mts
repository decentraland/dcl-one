import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type Hex, maxUint256, toFunctionSelector, concat, decodeFunctionData, encodeFunctionData, hashTypedData, keccak256, pad, toEventSelector, toHex, zeroHash } from "viem";
import { CALLS } from "./asked.mts";
import { one, relayData, envelope } from "./amoy-intent.mts";
import { AMOY } from "./places.mts";
import { walletDeadline, walletDraft } from "./stack-intent.mts";
import { signedHeaders } from "./signed.mts";
import { royalties, tradeSlots, item } from "./stack-store.mts";
import { Lifetime } from "./stack-life.mts";
import { gateway } from "./stack-gateway.mts";
import { terms, inspectRelay, writeGate } from "./stack-send.mts";
import { acceptance, movements, settlement, traded } from "./stack-accept.mts";

const fresh = () => privateKeyToAccount(generatePrivateKey());
const now = new Date(2027, 0, 3, 10).getTime();
const word = (n: bigint) => toHex(n, { size: 32 });

for (const id of ["UC-11b", "UC-18a"] as const) test(id + " only accepts this signature, beneficiary, packed form and price", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const a = fresh(), b = fresh(), relay = fresh(), collection = fresh().address;
  const [owner, caller] = id === "UC-11b" ? [a, b] : [b, a];
  const order = { ...terms(owner.address, collection), other: caller.address, token: "1", id };
  const make = (salt: Hex) => walletDraft(order, id === "UC-11b" ? "list" : "offer", String(now / 1000), salt, walletDeadline());
  const draft = make(word(1n));
  const sig = await owner.signTypedData(draft.typed as never);
  const proof = await acceptance(order, draft, draft.post(sig));
  const call = decodeFunctionData({ abi: CALLS, data: proof.data });
  assert.ok(call.functionName === "accept");
  const [item] = call.args[0];
  const other = await owner.signTypedData(make(word(2n)).typed as never);
  const { signature } = draft.post(other);
  for (const changed of [{ ...item, signature }, { ...item, sent: [{ ...item.sent[0], beneficiary: owner.address }] }])
    await assert.rejects(proof.check(encodeFunctionData({ abi: CALLS, functionName: "accept", args: [[changed]] })));
  await assert.rejects(proof.check(concat([proof.data, "0x00"])));
  const meta = await caller.signTypedData(proof.typed as never);
  for (const fault of ["none", "gas", "fee", "nonce", "split", "caller"]) {
    const data = relayData(fault === "caller" ? owner.address : caller.address, proof.data, meta, fault !== "split");
    const raw = await relay.signTransaction({ type: "eip1559", chainId: 80002, gas: fault === "gas" ? 450_001n : 450_000n,
      maxPriorityFeePerGas: 1000000000n, maxFeePerGas: fault === "fee" ? 1250000001n : 1000000000n, nonce: Number(fault === "nonce"), to: AMOY.marketplace, data });
    const check = inspectRelay(raw, relay.address, 0, meta, proof);
    if (fault === "none") assert.equal((await check).hash, keccak256(raw));
    else await assert.rejects(check);
  }
  const transfer = toEventSelector("Transfer(address,address,uint256)");
  const collector = fresh().address, creator = fresh().address;
  const mana = (to: Hex, amount: bigint) => ({ address: AMOY.mana, topics: [transfer, pad(b.address), pad(to)], data: word(amount) });
  const nft = { address: collection, topics: [transfer, pad(a.address), pad(b.address), word(1n)], data: "0x" };
  const event = { address: AMOY.marketplace, topics: [traded, pad(caller.address), keccak256(sig), hashTypedData(draft.typed as never)] };
  const cut = one * 15n / 1000n;
  const seller = mana(a.address, one - cut);
  const logs = [event, nft, mana(creator, cut), seller];
  const verify = (values: unknown[]) => movements(values as never, order, settlement(collector, 10000n, 15000n, creator), proof);
  verify(logs);
  for (const bad of [logs.slice(1), [...logs, nft], [...logs, event], [...logs, mana(collector, 1n)],
    [event, nft, mana(collector, cut), seller], [event, nft, mana(relay.address, cut), seller],
    [event, nft, mana(creator, cut - 1n), mana(a.address, one - cut + 1n)],
    [event, nft, mana(collector, one / 100n), mana(creator, one * 15n / 1000n), mana(a.address, one * 975n / 1000n)],
    [nft, { ...event, topics: [...event.topics.slice(0, 3), zeroHash] }, ...logs.slice(2)],
    [event, nft, seller], [event, nft, mana(a.address, one)], logs.slice(0, -1)]) assert.throws(() => verify(bad));
});

const stale = ["stale allowance", "stale nonce", "stale uses", "stale id", "cancelled"];
const unsigned = ["bad nonce", "wrong recipient", "page extra", "page wrong window", "page concurrent"];
const deniedPosts = new Map([
  ["page changed body", "signed body"],
  ["page unmounted path bid", "identity headers"],
  ["page invalid signature", "acceptance"],
  ["page closed gate", "reservation"],
]);
const failures = [...deniedPosts.keys(), ...stale, ...unsigned.slice(2), "page missing bid", "page wrong acceptance", "page seller accepts", "page seller posts", "lost", "id only", "changed", "bad read", "no row", "unknown", "bad publication", "bad nonce", "wrong recipient", "wrong status",
  "missing receipt", "wrong head", "wrong debit"];
for (const fault of ["listing", "bid", "page listing", "page bid", ...failures]) test("guarded order through the gateway / " + fault, async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const root = mkdtempSync(join(tmpdir(), "accept-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const errors = t.mock.method(console, "error", () => {});
  const keys = { a: generatePrivateKey(), b: generatePrivateKey() };
  const seller = privateKeyToAccount(keys.a), buyer = privateKeyToAccount(keys.b), relay = fresh();
  const a = seller.address, b = buyer.address, creator = fresh().address, collector = fresh().address;
  const collection = item(creator).collection, bid = fault.endsWith("bid"), page = fault.startsWith("page");
  const caller = bid ? a : b, id = crypto.randomUUID();
  const ownerSign = t.mock.method(bid ? buyer : seller, "signTypedData");
  const callerSign = t.mock.method(bid ? seller : buyer, "signTypedData");
  if (fault === "page invalid signature") ownerSign.mock.mockImplementationOnce(async () => zeroHash);
  const { mana, marketplace: market } = AMOY;
  const head = word(5n), fee = 1000000000n, gas = 330000n;
  let boundOrder = false;
  const observed = new Set<string>();
  let sent = 0, tick = 0, published = 0, posts = 0, txHash: Hex, input: Hex;
  let row: ReturnType<ReturnType<typeof walletDraft>["post"]>;
  const read = async (method: string, args: unknown[]) => {
    switch (method) {
      case "eth_blockNumber": return toHex(10 + tick + sent);
      case "eth_getTransactionCount": return toHex(sent);
      case "eth_getBalance": return toHex(one - gas * fee * BigInt(sent) + BigInt(sent && fault === "wrong debit"));
      case "eth_call": {
        const { data } = args[0] as { data: Hex };
        for (const fn of ["getNonce(address)", "signerSignatureIndex(address)"]) {
          if (data.startsWith(toFunctionSelector(fn))) observed.add(sent + data);
        }
        for (const [fn, value] of Object.entries({
          "signerSignatureIndex(address)": 0n, "contractSignatureIndex()": 3n,
          "getNonce(address)": BigInt(fault === "bad nonce" || (sent && fault !== "stale nonce" && data.endsWith(caller.slice(2)))),
          "ownerOf(uint256)": BigInt(sent ? b : a), "balanceOf(address)": sent ? 0n : one,
          "isApprovedForAll(address,address)": 1n, "allowance(address,address)": maxUint256 - (sent && fault !== "stale allowance" ? one : 0n),
          "signatureUses(bytes32)": BigInt(sent && fault !== "stale uses"),
          "usedTradeIds(bytes32)": BigInt(sent && fault !== "stale id"),
          "cancelledSignatures(bytes32)": BigInt(sent && fault === "cancelled"),
          "manaAddress()": BigInt(mana), "royaltiesManager()": BigInt(royalties), "feeCollector()": BigInt(collector),
          "getRoyaltiesReceiver(address,uint256)": BigInt(fault === "wrong recipient" ? a : creator),
          "feeRate()": 10000n, "royaltiesRate()": 15000n,
        })) if (data.startsWith(toFunctionSelector(fn))) return word(value);
        throw Error("Unexpected call");
      }
      case "eth_getBlockByNumber": return { hash: fault === "wrong head" ? zeroHash : head, transactions: [txHash] };
      case "eth_getTransactionByHash": return { hash: txHash, blockHash: head, blockNumber: "0xc", input, nonce: "0x0",
        to: market.toLowerCase(), from: relay.address.toLowerCase() };
      case "eth_getTransactionReceipt": {
        if (fault === "missing receipt") return null;
        const transfer = toEventSelector("Transfer(address,address,uint256)");
        const payment = (who: Hex, amount: bigint) => ({ address: mana, topics: [transfer, pad(b), pad(who)], data: word(amount) });
        const digest = hashTypedData(ownerSign.mock.calls[0].arguments[0] as never);
        return { transactionHash: txHash, status: "0x1", blockHash: head, blockNumber: "0xc",
          to: market.toLowerCase(), from: relay.address.toLowerCase(), gasUsed: toHex(gas), effectiveGasPrice: toHex(fee),
          logs: [{ address: market, topics: [traded, pad(caller), keccak256(row.signature), digest] },
            { address: collection, topics: [transfer, pad(a), pad(b), word(1n)], data: "0x" },
            payment(a, one * 985n / 1000n), payment(creator, one * 15n / 1000n)] };
      }
      default: throw Error("Unexpected read");
    }
  };
  const life = new Lifetime();
  await life.run(async () => {
    const firstPass = word(1n).slice(2), publication = word(2n).slice(2);
    const gate = await writeGate(life, {
      browserTrade: page, root, buyer, collection, relay: relay.address, verify: async () => {}, read, publication,
      trade: { tickets: ["trade"], passes: [firstPass], deadline: walletDeadline(), id: bid ? "UC-18a" : "UC-11b", creator, actors: { a: seller, b: buyer },
        bind(signer, digest, salt, listingHash) {
          assert.ok(!boundOrder && posts === 1 && !callerSign.mock.callCount() && !sent);
          assert.equal(signer, bid ? b : a);
          assert.equal(digest, hashTypedData(ownerSign.mock.calls[0].arguments[0] as never));
          assert.equal(salt, row.checks.salt);
          assert.equal(listingHash, page && !bid ? keccak256(row.signature) : undefined);
          boundOrder = true;
          return tradeSlots(bid ? "UC-18a" : "UC-11b", { seller: a, buyer: b }, creator).bind(signer, digest, salt, listingHash);
        },
        headers: actor => signedHeaders(keys[actor], "POST", "/shop-api/v1/trades", now, { signer: "dcl:marketplace", intent: "dcl:create-trade" }),
        async tick(uuid, _, active) {
          assert.ok(active() && uuid === id && !tick && !sent && !published);
          tick++;
          return 11n;
        } },
      async send(raw) {
        assert.equal(readFileSync(join(root, "relay-0"), "utf8").trim() === keccak256(raw), true);
        sent++;
        return txHash = keccak256(raw);
      },
    });
    const api = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const reply = (data: unknown, status = 200) => { res.writeHead(status).end(JSON.stringify(data)); };
      if (req.url === "/contracts/addresses.json")
        return reply({ amoy: { MANAToken: mana, MarketplaceV5: market, RoyaltiesManager: royalties } });
      if (req.url === "/shop-api/v1/trades") {
        posts++;
        row = { ...JSON.parse(body), contract: market, createdAt: now, id };
        if (fault === "lost") return res.destroy();
        if (fault === "changed") row = { ...row, ["signature"]: zeroHash };
        return reply({ ok: true, data: fault === "id only" ? { id } : row }, 201);
      }
      if (req.url === "/shop-api/v1/trades/" + id) {
        if (fault === "no row") return reply({}, 404);
        const status = !published || fault === "unknown" ? "unknown" : sent && fault !== "wrong status" ? "sold" : "open";
        return reply({ ok: true, data: { ...row, status, ...(fault === "bad read" && { received: [] }) } });
      }
      if (req.url === "/local/publish") {
        assert.equal(req.headers["x-local-proof"], published ? publication : firstPass);
        assert.equal(++published, tick + sent);
        return reply(JSON.parse(body), fault === "bad publication" ? 503 : 200);
      }
      const [to, data] = JSON.parse(body).transactionData.params;
      input = data;
      const raw = await relay.signTransaction({ type: "eip1559", chainId: 80002, gas: 450000n, maxFeePerGas: fee,
        maxPriorityFeePerGas: fee, nonce: 0, to, data });
      const result = await fetch("http://127.0.0.1:" + gate.port + "/" + gate.ticket, {
        method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "eth_sendRawTransaction", params: [raw], id: 1 }),
      });
      await result.body?.cancel();
      reply({ ok: true, txHash }, result.status);
    }).listen(0, "127.0.0.1");
    await once(api, "listening");
    life.own(() => { api.close(); api.closeAllConnections(); });
    const bound = api.address();
    assert.ok(bound && typeof bound !== "string");
    const port = await gateway(life, root, 0, bound.port, undefined, "test", gate);
    const run = async () => {
      if (!page) return gate.run(port, bound.port);
      const signer = bid ? "b" : "a", taker = bid ? "a" : "b";
      const who = bid ? b : a;
      const t = { ...terms(who, collection), other: caller, token: "1", marketIndex: 3, id: bid ? "UC-18a" : "UC-11b" };
      const draft = walletDraft(t, bid ? "offer" : "list", String(now / 1000), word(1n), walletDeadline());
      const api = gate.page(port, bound.port, async state => {
        assert.equal(published, state === "sold" ? 2 : 1);
        if (fault === "page missing bid") throw Error("missing notice");
      });
      const typed = { ...draft.typed, types: { EIP712Domain: envelope(t, "market", "0x", true).types.EIP712Domain, ...draft.typed.types } };
      if (fault === "page extra") Object.assign(typed, { extra: 1 });
      const first = { params: [who, JSON.stringify(typed)] };
      if (fault === "page concurrent") {
        await Promise.allSettled([api(signer, first), api(signer, first)]);
        return gate.complete();
      }
      const signed = await api(fault === "page wrong window" ? taker : signer, first) as Hex;
      const path = fault === "page unmounted path bid" ? "/v1/trades" : "/shop-api/v1/trades";
      const headers = await signedHeaders(keys[signer], "POST", path, now, { signer: "dcl:marketplace", intent: "dcl:create-trade" });
      const body = draft.post(signed);
      if (fault === "page changed body") body.checks.uses++;
      if (fault === "page closed gate") gate.refuse();
      await api(signer, { headers, body });
      assert.equal(published, 1);
      const proof = await acceptance(t, draft, draft.post(signed));
      const meta = envelope({ ...t, account: caller }, "market", proof.data, true);
      if (fault === "page wrong acceptance") Object.assign(meta, { extra: true });
      const requester = fault === "page seller accepts" ? "a" : taker;
      const sig = await api(requester, { params: [caller, JSON.stringify(meta)] }) as Hex;
      const sender = fault === "page seller posts" ? "a" : taker;
      await api(sender, { headers: {}, body: { transactionData: { from: caller, params: [market, relayData(caller, proof.data, sig, true)] } } });
      assert.equal(published, 2);
      return gate.complete();
    };
    const pass = !failures.includes(fault);
    if (pass) assert.equal((await run()).length, 1);
    else await assert.rejects(run());
    await assert.rejects(run());
    const reached = pass || [...stale, "wrong status", "wrong head", "missing receipt", "wrong debit"].includes(fault);
    assert.equal(callerSign.mock.callCount(), Number(reached || fault === "page seller posts"));
    if (reached) assert.equal(boundOrder, true);
    if (["lost", "changed", "bad read", "no row"].includes(fault)) assert.equal(boundOrder, false);
    if (pass) for (const count of [0, 1]) for (const who of [a, b])
      for (const fn of ["getNonce(address)", "signerSignatureIndex(address)"])
        assert.ok(observed.has(count + toFunctionSelector(fn) + pad(who).slice(2)));
    assert.equal(sent, Number(reached));
    assert.equal(ownerSign.mock.callCount(), Number(!unsigned.includes(fault)));
    const label = deniedPosts.get(fault);
    assert.equal(posts, Number(!unsigned.includes(fault) && !label));
    if (label) {
      const [first, ...more] = errors.mock.calls.map(c => c.arguments);
      assert.deepEqual(first, ["Local trade refused at " + label]);
      // Then only where it was, never a value. A gate that was already closed has nothing to add.
      assert.deepEqual(more.map(([phase]) => phase), fault === "page closed gate" ? [] : ["Refused while checking trade"]);
      for (const [, at] of more) assert.ok((at as string[]).length && (at as string[]).every(x => /^[a-z.-]+\.mts:\d+:\d+$/.test(x)));
    }
    assert.equal(tick, Number(reached || ["unknown", "bad publication", "page wrong acceptance", "page seller accepts", "page seller posts", "page missing bid"].includes(fault)));
  });
});
