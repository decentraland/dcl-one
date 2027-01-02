import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type Hex, concat, keccak256, maxUint256, pad, toEventSelector,
  toFunctionSelector, toHex, zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { contracts, envelope, exactCall, one, relayData } from "./amoy-intent.mts";
import { readsFor } from "../uc-01h-reads.mts";
import { validate } from "./stack-cache.mts";
import { Lifetime } from "./stack-life.mts";
import { gateway } from "./stack-gateway.mts";
import { inspect, relayOrigin, relayPath, terms, writeGate } from "./stack-send.mts";

const fresh = () => privateKeyToAccount(generatePrivateKey());
const fees = { type: "eip1559", chainId: 80002, gas: 110_000n, maxFeePerGas: 1_200_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n, value: 0n } as const;

test("the relay extends only the Amoy plan with 14 pinned reads", () => {
  assert.deepEqual(readsFor("sepolia", true), readsFor("sepolia"));
  const base = new Set(readsFor("amoy").map(row => JSON.stringify(row)));
  const extra = readsFor("amoy", true).filter(row => !base.delete(JSON.stringify(row)));
  assert.equal(base.size, 0);
  assert.equal(extra.length, 14);
  assert.equal(new Set(extra.map(row => JSON.stringify(row))).size, 14);
  for (const read of extra) validate("amoy", read);
});

test("the relay proof accepts one literal HTTPS origin", () => {
  const local = "https://127.0.0.1:4123";
  assert.equal(relayOrigin(local, 4123), local);
  for (const host of ["localhost", "[::1]", "shop.example.test", "10.0.0.1", "192.0.2.1", "127.1", "user@127.0.0.1"])
    assert.throws(() => relayOrigin("https://" + host + ":4123", 4123));
  assert.throws(() => relayOrigin(local, 4124));
});

test("even a real relay signature cannot authorize another transaction", async () => {
  const buyer = fresh(), relay = fresh(), other = fresh();
  const t = terms(buyer.address, other.address);
  for (const step of [0, 1]) {
    const asset = step ? "store" : "mana";
    const data = await exactCall(t, step ? "buy" : "store", "0x");
    const typed = { ...envelope(t, asset, data, false), primaryType: "MetaTransaction" as const };
    const sig = await buyer.signTypedData(typed);
    const tx = { ...fees, nonce: step, to: contracts(t)[asset], data: relayData(t.account, data, sig, false) };
    const accept = (raw: Hex) => inspect(raw, relay.address, t, step, sig);
    await accept(await relay.signTransaction(tx));
    await assert.rejects(accept(await other.signTransaction(tx)));
    for (const change of [{ chainId: 1 }, { chainId: 11155111 }, { nonce: step + 1 }, { value: 1n },
      { to: other.address }, { gas: step ? 460_001n : 130_001n }, { maxFeePerGas: 1_250_000_001n },
      { data: concat([tx.data, "0x00"]) }, { data: relayData(other.address, data, sig, false) }]) {
      await assert.rejects(accept(await relay.signTransaction({ ...tx, ...change })));
    }
    for (const wrong of [
      await other.signTypedData(typed),
      await buyer.signTypedData({ ...typed, domain: { ...typed.domain, salt: toHex(1, { size: 32 }) } }),
      await buyer.signTypedData({ ...typed, message: { ...typed.message, nonce: "1" } }),
    ]) {
      await assert.rejects(inspect(await relay.signTransaction({ ...tx, data: relayData(t.account, data, wrong, false) }),
        relay.address, t, step, wrong));
    }
  }
});

const transfer = toEventSelector("Transfer(address,address,uint256)");
const asWord = (v: bigint) => toHex(v, { size: 32 });
const hash = asWord(97n);
const price = 1_000_000_000n;
const used = 50_000n;
const failures = ["oversized", "unfinished", "wrong certificate", "redirect", "node changed", "nonce", "early", "wrong post", "repeat post", "batch", "setup", "altered",
  "repeated", "journal", "lost send", "lost reply", "wrong reply", "missing receipt", "revert", "block", "payer", "allowance",
  "publication refused", "publication wrong head", "no mint", "duplicate mint", "wrong item", "wrong owner", "no debit", "native debit", "buyer nonce", "relay gas", "relay nonce"];

for (const buying of [false, true]) for (const fault of ["none", ...failures.filter(f => buying || !f.startsWith("publication"))])
test((buying ? "browser relay" : "relay proof") + " / " + fault, async t => {
  const life = new Lifetime();
  const root = mkdtempSync(join(tmpdir(), "proof-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const buyer = fresh(), relay = fresh(), collection = fresh().address;
  const { mana, store } = contracts(terms(buyer.address, collection));
  let signs = 0, posts = 0, sent = 0, published = 0;
  const proof = generatePrivateKey().slice(2);
  let tx: Record<string, unknown>, txHash: Hex;
  const read = async (method: string, args: unknown[]) => {
    const mine = args[0] === buyer.address;
    switch (method) {
      case "eth_blockNumber": return toHex(10 + sent);
      case "eth_getBalance": return toHex(mine ? BigInt(!!sent && fault === "native debit") :
        one - BigInt(sent) * used * price + BigInt(sent && fault === "relay gas"));
      case "eth_getTransactionCount": return toHex(mine ? Number(sent && fault === "buyer nonce") :
        sent + Number(!!sent && fault === "relay nonce"));
      case "eth_call": {
        const { to, data } = args[0] as { to: Hex; data: Hex };
        if (data.startsWith(toFunctionSelector("getNonce(address)")))
          return asWord(BigInt(fault === "nonce" || sent > Number(to === store)));
        if (data.startsWith(toFunctionSelector("allowance(address,address)")))
          return asWord(sent && fault !== "allowance" ? maxUint256 : 0n);
        if (data.startsWith(toFunctionSelector("balanceOf(address)")))
          return asWord(sent === 2 && fault !== "no debit" ? 0n : one);
        return asWord(BigInt(fault === "wrong owner" ? collection : buyer.address));
      }
      case "eth_getTransactionByHash": return tx;
      case "eth_getBlockByNumber": return { hash: fault === "block" ? asWord(0n) : hash, transactions: [txHash] };
      case "eth_getTransactionReceipt": {
        const log = { address: collection, data: "0x", topics: [transfer, pad(zeroAddress), pad(buyer.address),
          asWord(fault === "wrong item" ? 1n << 216n : 1n)] };
        return fault === "missing receipt" ? null : { ...tx, transactionHash: txHash, gasUsed: toHex(used),
          status: fault === "revert" ? "0x0" : "0x1", effectiveGasPrice: toHex(price),
          logs: sent < 2 || fault === "no mint" ? [] : fault === "duplicate mint" ? [log, log] : [log] };
      }
      default: throw Error("Unexpected read");
    }
  };
  const sign = t.mock.method(buyer, "signTypedData");
  await life.run(async () => {
    const gate = await writeGate(life, {
      root, buyer, buying, publication: proof, relay: relay.address, collection, read,
      async verify() { if (fault === "node changed") throw Error("Fork changed"); },
      async send(raw) {
        const record = join(root, "relay-" + sent);
        txHash = keccak256(raw);
        assert.equal(readFileSync(record, "utf8").trim() === txHash, true);
        sent++;
        if (fault === "lost send") throw Error("lost");
        tx.hash = txHash;
        return txHash;
      },
    });
    const target = "http://127.0.0.1:" + gate.port + "/" + gate.ticket;
    const submit = async (body: unknown) => {
      const result = await fetch(target, { method: "POST", body: JSON.stringify(body) });
      await result.body?.cancel();
      return result.status;
    };
    if (fault === "early") assert.equal(await submit({}), 403);
    if (fault === "journal") writeFileSync(join(root, "relay-0"), "taken");
    if (fault === "unfinished") t.mock.timers.enable({ apis: ["setTimeout"] });
    const api = createServer(async (req, res) => {
      if (req.method === "GET") {
        if (fault === "oversized") return void res.end(" ".repeat(256_001));
        if (fault === "unfinished") {
          res.write("{");
          // Leave the body open past the deadline and release the socket on shutdown.
          setImmediate(() => t.mock.timers.tick(40_001));
          return;
        }
        if (fault === "redirect") return void res.writeHead(302, { location: "/next" }).end();
        return void res.end(JSON.stringify({ amoy: { MANAToken: mana, CollectionStore: store } }));
      }
      if (req.url === "/local/publish") {
        assert.equal(req.method, "POST");
        assert.equal(sent, 2);
        assert.equal(++published, 1);
        assert.equal(req.headers["x-local-proof"], proof);
        assert.notEqual(proof, gate.ticket);
        let text = "";
        for await (const chunk of req) text += chunk;
        assert.deepEqual(JSON.parse(text), { head: 12 });
        return void res.writeHead(fault === "publication refused" ? 503 : 200)
          .end(JSON.stringify({ head: fault === "publication wrong head" ? 11 : 12 }));
      }
      if (req.headers["x-local-proof"] !== gate.ticket) return void res.writeHead(403).end();
      posts++;
      let text = "";
      for await (const chunk of req) text += chunk;
      if (fault === "repeat post") {
        assert.throws(() => gate.admit(JSON.parse(text)));
        return void res.writeHead(403).end();
      }
      const { params: [to, input] } = JSON.parse(text).transactionData;
      const data = fault === "altered" ? concat([input, "0x00"]) : input;
      const raw = await relay.signTransaction({ ...fees, nonce: sent, to, data });
      tx = { to: to.toLowerCase(), input, nonce: toHex(sent), blockHash: hash, blockNumber: toHex(sent + 11),
        from: (fault === "payer" ? buyer : relay).address.toLowerCase() };
      const call = { id: 1, method: fault === "setup" ? "anvil_mine" : "eth_sendRawTransaction", jsonrpc: "2.0", params: [raw] };
      const status = await submit(fault === "batch" ? [call] : call);
      if (fault === "repeated") await submit(call);
      if (fault === "lost reply") return res.destroy();
      res.writeHead(status).end(JSON.stringify({ ok: true, txHash: fault === "wrong reply" ? hash : txHash }));
    });
    api.listen(0, "127.0.0.1");
    await once(api, "listening");
    life.own(() => { api.close(); api.closeAllConnections(); });
    const apiAddress = api.address();
    assert.ok(apiAddress && typeof apiAddress !== "string");
    if (fault === "wrong post") t.mock.method(gate, "admit", gate.admit.bind(null, {}));
    const port = await gateway(life, root, 0, apiAddress.port, buying ? apiAddress.port : undefined, "test", gate);
    if (fault === "wrong certificate") writeFileSync(join(root, "cert"), "not the gateway certificate");
    async function run() {
      if (!buying) return gate.run(port);
      const origin = "https://127.0.0.1:" + port;
      const termsForBuyer = terms(buyer.address, collection);
      for (const step of [0, 1]) {
        const to = step ? store : mana;
        const data = await exactCall(termsForBuyer, step ? "buy" : "store", "0x");
        const typed = envelope(termsForBuyer, step ? "store" : "mana", data, true);
        const sig = await gate.ask(port, [buyer.address, JSON.stringify(typed)]);
        const params = [to, relayData(buyer.address, data, sig, false)];
        await new Promise<void>((resolve, reject) => {
          const req = request(origin + relayPath, {
            method: "POST", ca: readFileSync(join(root, "cert")), agent: false, headers: { origin },
          }, response => {
            response.resume();
            response.on("end", () => response.statusCode === 200 ? resolve() : reject(Error("refused")));
          });
          req.on("error", reject).end(JSON.stringify({ transactionData: { from: buyer.address, params } }));
        });
      }
      return gate.complete();
    }
    if (fault === "none") assert.equal((await run()).length, 2);
    else {
      if (fault === "oversized" || fault === "unfinished") {
        const deadline = AbortSignal.timeout(2000);
        const hung = new Promise((_, reject) => deadline.addEventListener("abort", () => reject(Error("still pending"))));
        await assert.rejects(Promise.race([run(), hung]), /Local Shop (response too large|request timed out)/);
      } else await assert.rejects(run());
      assert.throws(() => gate.complete());
      await assert.rejects(run());
    }
    assert.equal(published, Number(buying && (fault === "none" || fault.startsWith("publication"))));
    signs = sign.mock.callCount();
    const before = ["oversized", "unfinished", "wrong certificate", "redirect", "node changed", "nonce", "early"].includes(fault);
    const denied = ["wrong post", "repeat post", "batch", "setup", "altered", "journal"].includes(fault);
    const late = ["publication refused", "publication wrong head", "no mint", "duplicate mint", "wrong item", "wrong owner", "no debit", "none"].includes(fault);
    assert.equal(signs, before ? 0 : late ? 2 : 1);
    assert.equal(posts, fault === "wrong post" ? 0 : signs);
    assert.equal(sent, before || denied ? 0 : late ? 2 : 1);
    await assert.rejects(submit({}));
    if (sent) assert.ok(existsSync(join(root, "relay-0")));
  });
});

test("the browser cannot reach publication through the gateway or pass a private proof", async t => {
  const life = new Lifetime();
  const root = mkdtempSync(join(tmpdir(), "publish-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  await life.run(async () => {
    let calls = 0;
    const trap = createServer((_, res) => { calls++; res.end(); });
    trap.listen(0, "127.0.0.1");
    await once(trap, "listening");
    life.own(() => { trap.close(); trap.closeAllConnections(); });
    const target = trap.address();
    assert.ok(target && typeof target !== "string");
    const port = await gateway(life, root, target.port, target.port, target.port, "test");
    for (const path of ["/local/publish", "/local/", "/local/publish?q=1", "/%6cocal/publish",
      "/local%252fpublish", "/shop/../local/publish", "/local\\publish", "/shop-api/v1/trades"])
      for (const method of ["GET", "POST", "HEAD"]) {
        const status = await new Promise(resolve => {
          const req = request({ host: "127.0.0.1", port, path, method, ca: readFileSync(join(root, "cert")),
            headers: path.startsWith("/shop-api") ? { "x-local-proof": "fake" } : {} },
          res => { res.resume(); resolve(res.statusCode); });
          req.end();
        });
        assert.equal(status, 403, path);
      }
    assert.equal(calls, 0);
  });
});
