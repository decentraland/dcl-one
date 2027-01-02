import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { committee } from "./stack-store.mts";
import { readsFor } from "../uc-01h-reads.mts";

const hash = "0xf0712cfb1323737839b1c362d1cf9ada932a54820e45087413e153f439ad8ed2";
const height = "0x" + (56744096).toString(16);
const chain = "0x" + (80002).toString(16);
const account = "0x" + "1".repeat(40);
const withdrawal = { index: "0x0", validatorIndex: "0x1", address: account, amount: "0xf" };
const read = { method: "eth_getBalance", params: [account, height] };
const token = "do-not-record-this-query";

test("the separate cache command checks the fork before publishing any read", async t => {
  const parent = mkdtempSync(join(tmpdir(), "cache-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const calls: string[] = [];
  let fault = "";
  const server = createServer(async (req, res) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/rpc?auth=" + token);
    assert.equal(req.headers.cookie, undefined);
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    calls.push(method);
    const out = (result: unknown) => res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Set-Cookie", "ignore=1");
    if (fault === "redirect") return res.writeHead(307, { location: "/next" }).end();
    if (fault === "text") return res.end(token);
    if (fault === "echo") return out({ error: token });
    if (fault === "protocol") return res.end(JSON.stringify({ id, result: chain }));
    if (method === "eth_chainId") return out(fault === "chain" ? "0x1" : chain);
    if (method === "eth_getBlockByNumber") {
      if (params[1]) return out({ number: height, hash, transactions: [{ blockHash: hash, blockNumber: height,
        hash, transactionIndex: "0x0" }] });
      assert.deepEqual(params, [height, false]);
      return out({ number: height, hash: fault === "hash" ? "0x" + "0".repeat(64) : hash, transactions: [], withdrawals: [withdrawal], ...(fault === "field" ? { [token]: "0x7" } : {}) });
    }
    if (method === "eth_getStorageAt") {
      assert.deepEqual(params, [committee.toLowerCase(), "0x0", height]);
      return out("0x" + "0".repeat(24) + account.slice(2));
    }
    assert.equal(method, read.method);
    assert.deepEqual(params, read.params);
    return out(fault === "value" ? token : "0x7");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + "/rpc?auth=" + token;
  const cache = join(parent, "state");
  async function run(reads: unknown[], env = {}, endpoint = url, args: string[] = []) {
    calls.length = 0;
    const child = spawn(process.execPath, ["prepare-cache.mts", "amoy", cache, ...args], { env });
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => text += chunk);
    child.stdin.on("error", () => {});
    child.stdin.end(endpoint + "\n" + JSON.stringify(reads));
    const [exit] = await once(child, "close");
    assert.equal(text.includes(token), false);
    assert.equal(text.includes(endpoint), false);
    return exit;
  }
  for (const method of ["eth_sendRawTransaction", "eth_sign", "personal_sign", "anvil_setBalance", "debug_traceCall", "read"]) {
    assert.notEqual(await run([read, { method, params: [] }]), 0);
    assert.deepEqual(calls, []);
  }
  for (const tag of ["latest", "pending", "0x1", { blockHash: "0x" + "1".repeat(64) }]) {
    assert.notEqual(await run([{ ...read, params: [account, tag] }]), 0);
    assert.deepEqual(calls, []);
  }
  assert.notEqual(await run([read], { E2E_SELLER_KEY: "unexpected" }), 0);
  assert.deepEqual(calls, []);
  for (const flag of ["--key", "--env-file"]) {
    assert.notEqual(await run([read], {}, url, [flag, "unexpected"]), 0);
    assert.deepEqual(calls, []);
  }
  assert.notEqual(await run([read], {}, "http://192.0.2.1/" + token), 0);
  assert.deepEqual(calls, []);
  for (fault of ["redirect", "text", "echo", "protocol", "chain", "hash", "field", "value"]) {
    assert.notEqual(await run([read]), 0);
    assert.equal(calls.length, fault === "hash" || fault === "field" ? 2 : fault === "value" ? 3 : 1);
    assert.deepEqual(readdirSync(parent), []);
  }
  fault = "";
  assert.notEqual(await run([{ method: "eth_getBlockByNumber", params: [height, true] }]), 0);
  assert.deepEqual(readdirSync(parent), []);
  assert.equal(await run([read]), 0);
  assert.deepEqual(calls, ["eth_chainId", "eth_getBlockByNumber", read.method]);
  assert.deepEqual(readdirSync(parent), ["state"]);
  const { replay } = await import("./stack-cache.mts");
  const offline = replay(cache, "amoy");
  assert.equal(offline("eth_chainId", []), chain);
  assert.equal(offline("eth_blockNumber", []), height);
  assert.equal(offline("eth_getBalance", [account, "latest"]), "0x7");
  for (const requireCanonical of [true, false])
    assert.equal(offline("eth_getBalance", [account, { blockHash: hash, requireCanonical }]), "0x7");
  for (const extra of [{ requireCanonical: null }, { requireCanonical: "false" }, { requireCanonical: true, extra: 1 }])
    assert.throws(() => offline("eth_getBalance", [account, { blockHash: hash, ...extra }]));
  assert.throws(() => offline("eth_getBalance", [account, "pending"]));
  assert.throws(() => offline("eth_getBalance", [account, { blockHash: "0x0" }]));
  for (const method of ["anvil_impersonateAccount", "anvil_setBalance", "eth_sign", "eth_sendRawTransaction"]) {
    assert.throws(() => offline(method, []));
  }
  assert.deepEqual(calls, ["eth_chainId", "eth_getBlockByNumber", read.method]);
  fault = "chain";
  assert.notEqual(await run([read]), 0);
  const { openCache } = await import("./stack-cache.mts");
  const lookup = openCache(cache, "amoy");
  assert.equal(lookup(read), "0x7");
  assert.throws(() => lookup({ ...read, params: ["0x" + "2".repeat(40), height] }), /missing/i);
  const files = readdirSync(cache);
  assert.equal(files.length, 1);
  const file = join(cache, files[0]!);
  const data = readFileSync(file, "utf8");
  assert.ok(!data.includes(url) && !data.includes(token));
  for (const changed of [data.replace(hash, "0x" + "2".repeat(64)), data.replace("0x7", "0x8")]) {
    writeFileSync(file, changed);
    assert.throws(() => openCache(cache, "amoy"));
  }
  fault = "";
  const slot = { method: "eth_getStorageAt", params: [committee.toLowerCase(), "0x0", height] };
  const indirect = { method: read.method, params: ["@committee-owner", height] };
  assert.notEqual(await run([indirect, slot]), 0);
  assert.deepEqual(calls, []);
  assert.notEqual(await run([slot, { ...indirect, method: "eth_sendTransaction" }]), 0);
  assert.deepEqual(calls, []);
  assert.equal(await run([slot, indirect]), 0);
  assert.equal(openCache(cache, "amoy")(read), "0x7");
});

test("the public plans enumerate only pinned reads, with no cached results", () => {
  for (const net of ["amoy", "sepolia"] as const) {
    const plan = readsFor(net);
    assert.equal(plan.length, net === "amoy" ? 214 : 42);
    assert.equal(new Set(plan.map(r => JSON.stringify(r))).size, plan.length);
    assert.equal(plan.filter(r => r.params[0] === "@committee-owner").length, net === "amoy" ? 3 : 0);
    for (const read of plan) assert.deepEqual(Object.keys(read), ["method", "params"]);
  }
});

test("the pinned Sepolia header carries a block access list hash and a slot number", async () => {
  const { checked, pins, hex, header } = await import("./stack-cache.mts");
  const block = { hash: pins.sepolia.hash, number: hex(pins.sepolia.block), blockAccessListHash: hash, slotNumber: "0x12" };
  const verify = (fields: object) => checked("sepolia", header("sepolia"), { ...block, ...fields });
  verify({});
  for (const bad of [{ blockAccessListHash: "0x11" }, { slotNumber: "0x00" }, { slot: "0x1" }])
    assert.throws(() => verify(bad));
});

test("the fork can request transactions only for its pinned block", async () => {
  const { checked, pins, hex } = await import("./stack-cache.mts");
  const pin = pins.sepolia;
  const number = hex(pin.block);
  const tx = { hash, blockHash: pin.hash, blockNumber: number, transactionIndex: "0x0", accessList: [] };
  const full = (row: object, tag = number) => checked("sepolia", { method: "eth_getBlockByNumber", params: [tag, true] },
    { hash: pin.hash, number, transactions: [row] });
  full(tx);
  assert.throws(() => full(tx, "latest"));
  for (const change of [{ blockHash: hash }, { transactionIndex: "0x1" }, { input: token }, { unexpected: token }])
    assert.throws(() => full({ ...tx, ...change }));
});
