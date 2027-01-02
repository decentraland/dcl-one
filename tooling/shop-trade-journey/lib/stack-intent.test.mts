import assert from "node:assert/strict";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { keccak256, zeroHash, toHex, type Hex } from "viem";
import { mkdtempSync, readdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { draft } from "./amoy-intent.mts";
import { terms } from "./stack-send.mts";
import { signedHeaders } from "./signed.mts";
import { walletDraft, validIdentity, readStored, walletDeadline, clockStep } from "./stack-intent.mts";

const fresh = () => privateKeyToAccount(generatePrivateKey());
const salt = keccak256("0x01");
const now = new Date(2027, 0, 3, 10).getTime();

test("the trade expires at the end of the local day reached after 720 hours across clock changes", t => {
  const prior = process.env.TZ;
  t.after(() => {
    if (prior === undefined) delete process.env.TZ;
    else process.env.TZ = prior;
  });
  process.env.TZ = "Europe/Madrid";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-02-26T23:00:00+01:00") });
  assert.equal(walletDeadline(), Date.parse("2027-03-29T23:59:59+02:00") / 1000);
  t.mock.timers.setTime(Date.parse("2027-10-02T00:30:00+02:00"));
  assert.equal(walletDeadline(), Date.parse("2027-10-31T23:59:59+01:00") / 1000);
  // Near the hour at which the expiry passes to the next day, which a clock change moves.
  for (const near of ["2027-02-26T22:50:00+01:00", "2027-10-02T00:50:00+02:00"]) {
    t.mock.timers.setTime(Date.parse(near));
    assert.throws(() => walletDeadline(), /Local trade refused/);
  }
});

for (const action of ["list", "offer"] as const) test("exact local wallet " + action + " and independent stored trade", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const signer = fresh(), key = generatePrivateKey();
  const account = privateKeyToAccount(key).address;
  const p = { ...terms(account, fresh().address), token: "1", other: fresh().address, marketIndex: 2 };
  const make = (when: number, tag: Hex = salt) => walletDraft(p, action, String(when), tag, walletDeadline());
  const seconds = now / 1000;
  assert.throws(() => make(seconds + 1));
  assert.throws(() => make(seconds - 91));
  assert.throws(() => make(seconds, zeroHash));
  const order = make(seconds);
  const original = draft(p, action, String(seconds), salt);
  assert.equal(order.typed.message.checks.expiration, String(new Date(2027, 1, 2, 23, 59, 59).getTime() / 1000));
  if (action === "offer") {
    assert.notEqual(order.typed.message.checks.expiration, original.typed.message.checks.expiration);
    assert.throws(() => order.check(original.typed));
  }
  order.check(order.typed);
  for (const section of [order.typed.domain, order.typed.types, order.typed.message.checks, ...order.typed.message.sent, ...order.typed.message.received]) {
    for (const field of [...Object.keys(section), "extraField"]) {
      const bad = JSON.parse(JSON.stringify(order.typed, (_, v) => v === section ? { ...section, [field]: "changed" } : v));
      assert.throws(() => order.check(bad));
    }
  }
  const sig = await privateKeyToAccount(key).signTypedData(order.typed as never);
  const post = order.post(sig);
  assert.equal(post.checks.expiration, +order.typed.message.checks.expiration * 1000);
  order.checkPost(sig, post);
  for (const field of Object.keys(post)) assert.throws(() => order.checkPost(sig, { ...post, [field]: "changed" }));
  const sign = (path: string) => signedHeaders(key, "POST", path, now, { signer: "dcl:marketplace", intent: "dcl:create-trade" });
  const headers = await sign("/shop-api/v1/trades");
  validIdentity(headers, account);
  for (const path of ["/v1/trades", "/shop-api/v1/trades/", "/shop-api/v1/trades?extra", "/shop-api/v1/orders"]) {
    const wrong = await sign(path);
    assert.throws(() => validIdentity(wrong, account));
  }
  assert.throws(() => validIdentity(headers, signer.address));
  for (const field of [...Object.keys(headers), "x-identity-auth-chain-3"])
    assert.throws(() => validIdentity({ ...headers, [field]: "wrong" }, account));
  const id = crypto.randomUUID();
  const data = { ...post, id, createdAt: now, network: "MATIC", contract: order.typed.domain.verifyingContract };
  const record = readStored({ ok: true, data }, post);
  const stored = { ok: true, data: { ...data, status: "open" } };
  record.check(stored, "open");
  assert.throws(() => record.check(stored, "sold"));
  for (const field of Object.keys(data)) {
    assert.throws(() => readStored({ ok: true, data: { ...data, [field]: "changed" } }, post));
    assert.throws(() => record.check({ ok: true, data: { ...stored.data, [field]: "changed" } }, "open"));
  }
  assert.throws(() => record.check({ ok: true, data: { ...stored.data, id: crypto.randomUUID() } }, "open"));
  t.mock.timers.setTime(new Date(2027, 0, 3, 23, 45).getTime());
  assert.throws(() => walletDeadline());
});

for (const fault of ["none", "early", "future", "wrong height", "wrong parent", "nonempty", "wrong time", "lost reply", "journal", "concurrent", "late"])
test("one journaled empty block / " + fault, async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const root = mkdtempSync(join(tmpdir(), "tick-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const calls: string[] = [];
  const slots: number[] = [];
  const stamp = now / 1000;
  const before = { hash: salt, number: "0x1", timestamp: toHex(fault === "future" ? stamp + 5 : stamp - 1000) };
  const after = { number: fault === "wrong height" ? "0x4" : "0x2", timestamp: toHex(stamp + Number(fault === "wrong time")),
    parentHash: fault === "wrong parent" ? zeroHash : salt, hash: keccak256(salt), transactions: fault === "nonempty" ? [salt] : [] };
  const tick = clockStep(root, async (method, params) => {
    if (method === "eth_getBlockByNumber") return calls.length ? after : before;
    calls.push(method);
    assert.deepEqual(params, calls.length === 1 ? [stamp] : []);
    if (fault === "lost reply") throw Error();
  }, time => slots.push(time), () => fault !== "early" && !(fault === "late" && calls.length === 1));
  const id = crypto.randomUUID();
  if (fault === "journal") writeFileSync(join(root, "trade-clock-reserved"), "");
  if (fault === "none" || fault === "concurrent") {
    const first = tick(id, stamp);
    if (fault === "concurrent") await assert.rejects(tick(id, stamp));
    assert.equal(await first, 2n);
    assert.deepEqual(calls, ["evm_setNextBlockTimestamp", "evm_mine"]);
    assert.deepEqual(slots, [stamp, stamp + 1]);
    assert.equal(JSON.parse(readFileSync(join(root, "trade-clock-mined"), "utf8")).hash, after.hash);
  } else await assert.rejects(tick(id, stamp));
  const count = calls.length;
  await assert.rejects(tick(id, stamp));
  assert.equal(calls.length, count);
  if (["early", "future", "journal"].includes(fault)) assert.equal(count, 0);
  if (["late", "lost reply"].includes(fault)) assert.equal(count, 1);
});

test("a case with two trades mines one journaled block for each, and refuses a repeated or a third one", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const root = mkdtempSync(join(tmpdir(), "ticks-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const stamp = now / 1000, slots: number[] = [], calls: string[] = [];
  const blocks = [{ hash: toHex(1, { size: 32 }), number: toHex(1), timestamp: toHex(stamp - 1000), parentHash: zeroHash as Hex, transactions: [] as Hex[] }];
  let next = 0;
  const tick = clockStep(root, async (method, params) => {
    if (method === "eth_getBlockByNumber") return blocks.at(-1);
    calls.push(method);
    if (method === "evm_setNextBlockTimestamp") next = Number(params[0]);
    else blocks.push({ hash: toHex(blocks.length + 1, { size: 32 }), number: toHex(blocks.length + 1), timestamp: toHex(next), parentHash: blocks.at(-1)!.hash, transactions: [] });
  }, time => slots.push(time), () => true, 2);
  const [one, two, three] = [1, 2, 3].map(() => crypto.randomUUID());
  assert.equal(await tick(one, stamp), 2n);
  await assert.rejects(tick(one, stamp), /refused/);
  assert.equal(calls.length, 2);
  assert.equal(await tick(two, stamp), 3n);
  for (const id of [one, two, three]) await assert.rejects(tick(id, stamp), /refused/);
  assert.deepEqual(calls, ["evm_setNextBlockTimestamp", "evm_mine", "evm_setNextBlockTimestamp", "evm_mine"]);
  // The second block needs a later second than the first.
  assert.deepEqual(slots, [stamp, stamp + 1, stamp + 1, stamp + 2]);
  assert.deepEqual(readdirSync(root).sort(), ["trade-clock-mined", "trade-clock-mined-2", "trade-clock-reserved", "trade-clock-reserved-2"]);
  for (const [suffix, id, height] of [["", one, 1], ["-2", two, 2]] as const) for (const [phase, n] of [["reserved", height], ["mined", height + 1]] as const) {
    const { id: kept, height: at } = JSON.parse(readFileSync(join(root, "trade-clock-" + phase + suffix), "utf8"));
    assert.deepEqual([kept, at], [id, toHex(n)]);
  }
});

test("the trade gateway forwards only the exact signed POST, once", async t => {
  const { gateway, endpoint } = await import("./stack-gateway.mts");
  const { Lifetime } = await import("./stack-life.mts");
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { request } = await import("node:https");
  const root = mkdtempSync(join(tmpdir(), "post-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const life = new Lifetime();
  await life.run(async () => {
    let count = 0, denied = 0;
    const api = createServer((req, res) => {
      count++;
      assert.equal(req.headers["x-identity-timestamp"], "123");
      assert.equal(req.headers["x-local-proof"], "trade");
      res.writeHead(201).end("{}");
    }).listen(0, "127.0.0.1");
    await once(api, "listening");
    life.own(() => { api.close(); api.closeAllConnections(); });
    const target = api.address();
    assert.ok(target && typeof target !== "string");
    const gate = { refuse() { denied++; }, admitTrade() {
      if (count) throw Error();
      return "trade";
    } };
    let reads = 0;
    const read = async () => ++reads;
    const rpc = await endpoint(life, { amoy: read, sepolia: read });
    const port = await gateway(life, root, rpc, target.port, undefined, "test", gate as never);
    const call = (path: string, method = "POST", body = "{}", extra = {}) => new Promise<number | undefined>((resolve,reject) => {
      const req = request({ host: "127.0.0.1", port, path, method, ca: readFileSync(join(root, "cert")),
        headers: { "content-type": "application/json", "x-identity-timestamp": "123", ...extra } }, res => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject).end(body);
    });
    for (const method of ["evm_mine", "evm_setNextBlockTimestamp"])
      assert.equal(await call("/rpc/amoy", "POST", JSON.stringify({ id: 1, method, jsonrpc: "2.0", params: [] })), 403);
    assert.equal(reads, 0);
    const path = "/shop-api/v1/trades";
    for (const extra of [{ "x-identity-timestamp": ["123", "123"] }, { "x-local-proof": "fake" },
      { "x-identity-auth-chain-3": "{}" }, { origin: "https://127.0.0.1:1111" }])
      assert.equal(await call(path, "POST", "{}", extra), 403);
    assert.equal(await call(path + "?foo"), 403);
    assert.equal(await call(path, "PUT"), 403);
    assert.equal(await call(path, "POST", JSON.stringify("x".repeat(8192))), 403);
    assert.equal(count, 0);
    assert.equal(await call(path), 201);
    assert.equal(await call(path), 403);
    assert.equal(count, 1);
    assert.ok(denied >= 3);
  });
});

test("admission binds both the signed body and all identity headers to one reservation", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { admission } = await import("./stack-intent.mts");
  const key = generatePrivateKey();
  const who = privateKeyToAccount(key);
  const headers = await signedHeaders(key, "POST", "/shop-api/v1/trades", now, { signer: "dcl:marketplace", intent: "dcl:create-trade" });
  const order = walletDraft({ ...terms(who.address, fresh().address), token: "1" }, "list", String(now / 1000), salt, walletDeadline());
  const sig = await who.signTypedData(order.typed as never);
  const post = order.post(sig);
  for (const bad of ["none", "header", "asset", "early", "repeat"]) {
    const gate = admission("ticket");
    if (bad !== "early") gate.reserve(post, headers);
    if (bad === "repeat" || bad === "none") assert.equal(gate.take(post, headers), "ticket");
    if (bad === "none") gate.stored();
    else {
      assert.throws(() => gate.take(bad === "asset" ? { ...post, sent: [] } : post,
        bad === "header" ? { ...headers, "x-identity-auth-chain-2": "{}" } : headers));
      assert.throws(() => gate.stored());
    }
    assert.throws(() => gate.reserve(post, headers));
    assert.throws(() => gate.take(post, headers));
  }
});
