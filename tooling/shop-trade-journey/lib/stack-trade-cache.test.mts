import assert from "node:assert/strict";
import { AMOY_TRADE_CONTRACTS } from "./contracts.mts";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { test } from "node:test";
import { polygonAmoy } from "viem/chains";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RPC } from "./wallet.mts";
import { digest, header, pins, hex, type Read } from "./stack-cache.mts";
import { checkTradeRuntime, proveTolerance, refusedTolerance, toleranceProblem, toleranceReads, tradeReads, tradeEndpoint, tradeExtension } from "./stack-trade-cache.mts";

test("the trade supplement accepts only its exact contract reads at the Amoy pin", async () => {
  const rows = tradeReads();
  assert.equal(rows.length, 6);
  assert.ok(rows.every(r => r.params[1] === "0x361d8a0"));
  assert.deepEqual(rows.map(r => r.method), Array(2).fill(["eth_getCode", "eth_getBalance", "eth_getTransactionCount"]).flat());
  const first = rows[0];
  const check = (requests: Read[], wrong = 0) => {
    const seen: Read[] = [];
    let headers = 0;
    const run = tradeExtension(requests, async row => {
      seen.push(row);
      if (row.method === "eth_chainId") return hex(80002);
      if (row.method === "eth_getBlockByNumber") return { number: hex(pins.amoy.block), hash: ++headers === wrong ? "0x" : pins.amoy.hash };
      return "0x1234";
    });
    return { seen, run };
  };
  const good = check(rows);
  await good.run;
  assert.deepEqual(good.seen, [{ method: "eth_chainId", params: [] }, header("amoy"), ...rows, header("amoy")]);
  for (const wrong of [1, 2]) {
    const bad = check(rows, wrong);
    await assert.rejects(bad.run);
    assert.equal(bad.seen.length, wrong === 1 ? 2 : 9);
  }
  for (const method of ["eth_call", "eth_sendRawTransaction",
    "eth_getStorageAt", "anvil_mine", "eth_getLogs"]) {
    const bad = check([{ ...first, method }, ...rows.slice(1)]);
    await assert.rejects(bad.run);
    assert.equal(bad.seen.length, 0);
  }
  for (const params of [[first.params[0], "latest"], [first.params[0], hex(pins.sepolia.block)],
    [rows[3].params[0], first.params[1]], ["0x", first.params[1]]])
    await assert.rejects(check([{ ...first, params }, ...rows.slice(1)]).run);
  const actors = ["A", "B", "relay", "treasury"].map(() => privateKeyToAccount(generatePrivateKey()).address);
  for (const [i, row] of rows.entries()) {
    const [target, height] = row.params;
    const cases = [
      ...[...actors, AMOY_TRADE_CONTRACTS[4]].map(address => [address, height]),
      ...["latest", "pending", "0x361d8a1", pins.amoy.hash, { blockHash: pins.amoy.hash }].map(tag => [target, tag]),
      [target, height, false],
    ];
    for (const params of cases) {
      const bad = check(rows.with(i, { ...row, params }));
      await assert.rejects(bad.run);
      assert.equal(bad.seen.length, 0);
    }
  }
  for (const url of ["https://192.0.2.1/", "http://127.0.0.1:8123/", "https://192.0.2.1/?x=1"])
    assert.throws(() => tradeEndpoint(url));
});

test("the storage supplement admits just seven fixed MarketplaceV5 slots in order", async () => {
  const plan = tradeReads(true);
  const target = AMOY_TRADE_CONTRACTS[1].toLowerCase();
  const pin = hex(pins.amoy.block);
  assert.deepEqual([...plan], [3, 7, 8, 12, 13, 16, 17].map(n => ({
    method: "eth_getStorageAt", params: [target, hex(n), pin],
  })));
  const seen: Read[] = [];
  const run = (reads: Read[]) => tradeExtension(reads, async row => {
    seen.push(row);
    if (row.method === "eth_chainId") return hex(80002);
    if (row.method === "eth_getBlockByNumber") return { number: pin, hash: pins.amoy.hash };
    return "0x" + "0".repeat(64);
  }, true);
  const bad = async (rows: Read[]) => {
    await assert.rejects(run(rows));
    assert.deepEqual(seen, []);
  };
  for (const other of [tradeReads(), plan.slice(1), [...plan, plan[0]], plan.toReversed()]) await bad(other);
  for (const [i, row] of plan.entries()) {
    const [, slot] = row.params;
    for (const params of [[target, slot, "latest"], [target, slot, "pending"], [target, slot, hex(pins.amoy.block + 1)],
      [target, slot, pin, false], [target, "0xe", pin], [target, "0x4", pin], [tradeReads()[3].params[0], slot, pin],
      [privateKeyToAccount(generatePrivateKey()).address, slot, pin]])
      await bad(plan.with(i, { ...row, params }));
    await bad(plan.with(i, { ...row, method: "eth_getCode" }));
  }
  await run(plan);
  assert.deepEqual(seen, [{ method: "eth_chainId", params: [] }, header("amoy"), ...plan, header("amoy")]);
});

test("the rate feed accepts only the full Paris build including its metadata", () => {
  const feed = "MockAggregatorManaUsd";
  const paris = "Rtqb66V7mXRbsl0vvNX8sPF0oi4RDPLeBp6aknmw+/o=";
  const shanghai = "Dt8Jo3+LmQ7TGBpsnSjuCMPfkzQ0zB6Ry9ioO1WYmj0=";
  checkTradeRuntime(feed, 948, paris);
  assert.throws(() => checkTradeRuntime(feed, 923, shanghai), /runtime/);
  assert.throws(() => checkTradeRuntime(feed, 923, paris), /runtime/);
  assert.throws(() => checkTradeRuntime(feed, 948, shanghai), /runtime/);
  assert.throws(() => checkTradeRuntime("Multicall3", 948, paris), /runtime/);
});

test("the trade pages request only the pinned display feed and listing checks", async () => {
  const block = hex(pins.amoy.block);
  const registry = new URL("../../../services/catalyst/shop/src/evm/addresses.json", import.meta.url);
  const feed = JSON.parse(readFileSync(registry, "utf8")).amoy.MockAggregatorManaUsd.toLowerCase();
  const slot = (address: string, n: number) => ({ method: "eth_getStorageAt", params: [address, hex(n), block] });
  const account = (address: string) => ["eth_getCode", "eth_getBalance", "eth_getTransactionCount"]
    .map(method => ({ method, params: [address, block] }));
  const rows = tradeReads("pages");
  assert.deepEqual(rows, [slot(AMOY_TRADE_CONTRACTS[1].toLowerCase(), 14), ...account(feed),
    ...[3, 1, 2].map(n => slot(feed, n)), ...account(polygonAmoy.contracts.multicall3.address.toLowerCase())]);
  const seen: Read[] = [];
  const attempt = (input: Read[], address: string) => tradeExtension(input, async q => {
    seen.push(q);
    if (q.method === "eth_chainId") return hex(80002);
    if (q.method === "eth_getBlockByNumber") return { number: block, hash: pins.amoy.hash };
    if (q.method === "eth_getStorageAt") return "0x" + address.slice(2).padStart(64, "0");
    return "0x" + "12".repeat(948);
  }, "pages");
  for (const bad of [rows.toReversed(), rows.slice(1), [...rows, rows[0]], rows.with(0, slot(feed, 14)), tradeReads(true)])
    await assert.rejects(attempt(bad, feed));
  assert.equal(seen.length, 0);
  await assert.rejects(attempt(rows, AMOY_TRADE_CONTRACTS[1].toLowerCase()), /feed address/);
  assert.equal(seen.length, 3);
  seen.length = 0;
  await assert.rejects(attempt(rows, feed), /runtime/);
  assert.equal(seen.length, 4);
});

for (const slots of [false, true]) test("trade cache failures never print provider text / " + (slots ? "slots" : "accounts"), t => {
  const dir = mkdtempSync(join(tmpdir(), "trade-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "amoy.json"), runner = join(dir, "controlled.mjs");
  const block = { hash: pins.amoy.hash, number: hex(pins.amoy.block) };
  const chain = hex(80002);
  const rows: [Read, unknown][] = [[{ method: "eth_chainId", params: [] }, chain], [header("amoy"), block]];
  if (slots) for (const row of tradeReads()) rows.push([row, "0x1234"]);
  const saved = JSON.stringify({ rows, checksum: digest(JSON.stringify(rows)) });
  writeFileSync(file, saved);
  const endpoint = DEFAULT_RPC[80002];
  const secret = "Bearer do-not-print-this-token";
  const command = new URL("../prepare-cache.mts", import.meta.url).href;
  function run(at: number, reply: string, url = endpoint, expected = saved) {
    // Replace fetch before loading the actual command, with the same empty environment and stdin.
    writeFileSync(runner, `
      import fs, { appendFileSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { join } from "node:path";
      const secret = ${JSON.stringify(secret)};
      globalThis.fetch = async (_, { body }) => {
        const { id, method } = JSON.parse(body);
        const ok = result => Response.json({ jsonrpc: "2.0", id, result });
        if (id === ${at}) { ${reply} }
        if (method === "eth_chainId") return ok("${chain}");
        if (method === "eth_getBlockByNumber") return ok(${JSON.stringify(block)});
        if (method === "eth_getStorageAt") return ok("0x" + "0".repeat(64));
        return ok("0x1234");
      };
      await import(${JSON.stringify(command)});
    `);
    const child = spawnSync(process.execPath, [runner, "amoy", dir, slots ? "--trade-slots" : "--trades"], {
      env: {}, input: url + "\n" + JSON.stringify(tradeReads(slots)), encoding: "utf8", timeout: 5000,
    });
    assert.equal(child.stdout, "");
    assert.ok(!child.stderr.includes(secret) && !child.stderr.includes(endpoint));
    if (at) {
      assert.equal(child.status, 1);
      assert.equal(readFileSync(file, "utf8"), expected);
      assert.deepEqual(readdirSync(dir).sort(), ["amoy.json", "controlled.mjs"]);
    } else assert.equal(child.status, 0);
    return child.stderr.trim();
  }
  assert.equal(run(1, "", endpoint + "/"), "Cache preparation failed at endpoint (refused)");
  if (slots) {
    const base = rows.slice(0, 2);
    const incomplete = JSON.stringify({ rows: base, checksum: digest(JSON.stringify(base)) });
    writeFileSync(file, incomplete);
    assert.equal(run(1, "throw Error(secret)", endpoint, incomplete), "Cache preparation failed at trade account cache");
    writeFileSync(file, saved);
  }
  const steps = slots ? ["chain ID", "block header", ...["contractSignatureIndex", "paused", "reentrancy guard", "feeCollector",
    "feeRate", "royaltiesManager", "royaltiesRate"].map(label => "MarketplaceV5 " + label), "header recheck"] : ["chain ID", "block header", "MarketplaceV5 contract code", "MarketplaceV5 balance", "MarketplaceV5 nonce",
    "RoyaltiesManager contract code", "RoyaltiesManager balance", "RoyaltiesManager nonce", "header recheck"];
  for (const [i, step] of steps.entries()) {
    const reply = 'return Response.json({ jsonrpc: "2.0", id, error: { code: -32001, message: secret, data: secret } });';
    assert.equal(run(i + 1, reply), "Cache preparation failed at " + step + " (RPC error -32001)");
  }
  for (const [reply, reason] of [
    ['throw Error(secret)', "no connection"],
    ['throw new DOMException(secret, "TimeoutError")', "no answer in time"],
    ['return new Response(secret, { status: 503, statusText: secret })', "HTTP 503"],
    ['return Response.json({ jsonrpc: "2.0", id, error: { code: secret } })', "unexpected value"],
    ['return ok(secret)', "unexpected value"], ['return ok("0x")', "unexpected value"],
  ]) assert.equal(run(3, reply), "Cache preparation failed at " + steps[2] + " (" + reason + ")");
  const last = steps.length;
  assert.equal(run(last, 'return ok({hash: "0x" + "0".repeat(64), number: "' + block.number + '"})'),
    "Cache preparation failed at header recheck (header changed)");
  assert.equal(run(last, 'return ok({ ...' + JSON.stringify(block) + ', timestamp: "0x1" })'),
    "Cache preparation failed at header recheck (unexpected value)");
  assert.equal(run(last, 'appendFileSync(join(process.argv[3], "amoy.json"), " ")', endpoint, saved + " "),
    "Cache preparation failed at cache recheck (cache changed)");
  writeFileSync(file, saved);
  assert.equal(run(last, 'fs.writeFileSync = () => { throw Error(secret) }; syncBuiltinESMExports()'),
    "Cache preparation failed at write");
  assert.equal(run(0, ""), "");
  const added = JSON.parse(readFileSync(file, "utf8")).rows;
  assert.deepEqual(added.slice(0, rows.length), rows);
  assert.deepEqual(added.slice(rows.length).map(([row]: [Read]) => row), tradeReads(slots));
});

test("the price tolerance is one read of the marketplace's own slot, asked once and added to the saved rows", t => {
  const [market] = tradeReads()[0].params;
  assert.deepEqual(toleranceReads(), [{ method: "eth_getStorageAt", params: [market, "0xf", hex(pins.amoy.block)] }]);
  const dir = mkdtempSync(join(tmpdir(), "tolerance-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "amoy.json"), runner = join(dir, "controlled.mjs"), count = join(dir, "count");
  const block = { hash: pins.amoy.hash, number: hex(pins.amoy.block), timestamp: "0x64" };
  const rows: [Read, unknown][] = [[{ method: "eth_chainId", params: [] }, hex(80002)], [header("amoy"), block]];
  const save = (x: unknown[]) => JSON.stringify({ rows: x, checksum: digest(JSON.stringify(x)) });
  const word = (n: number) => "0x" + n.toString(16).padStart(64, "0");
  function run(value: string, before = save(rows), list = toleranceReads(), proves = true) {
    writeFileSync(file, before);
    writeFileSync(count, "");
    // The fork is replaced here. It gets the new value while the saved file is still the old one.
    writeFileSync(runner, `
      import { appendFileSync, readFileSync } from "node:fs";
      import { registerHooks } from "node:module";
      globalThis.proof = async (folder, row) => {
        if (readFileSync(${JSON.stringify(file)}, "utf8") !== ${JSON.stringify(before)} || JSON.stringify(row) !== ${JSON.stringify(JSON.stringify([toleranceReads()[0], value]))} || !${proves}) throw Error();
        appendFileSync(${JSON.stringify(count)}, "p");
      };
      registerHooks({ load: (url, context, next) => url.endsWith("/stack-forks.mts")
        ? { format: "module", shortCircuit: true, source: "export const proveUnsaved = globalThis.proof;" } : next(url, context) });
      globalThis.fetch = async (_, { body }) => {
        const { id, method } = JSON.parse(body);
        appendFileSync(${JSON.stringify(count)}, "x");
        return Response.json({ jsonrpc: "2.0", id, result: method === "eth_chainId" ? "${hex(80002)}" : method === "eth_getStorageAt" ? "${value}" : ${JSON.stringify(block)} });
      };
      await import(${JSON.stringify(new URL("../prepare-cache.mts", import.meta.url).href)});
    `);
    const child = spawnSync(process.execPath, [runner, "amoy", dir, "--trade-tolerance"], { env: {}, input: DEFAULT_RPC[80002] + "\n" + JSON.stringify(list), encoding: "utf8", timeout: 5000 });
    if (child.stderr) assert.equal(readFileSync(file, "utf8"), before);
    return [child.status, child.stderr.trim().replace("Cache preparation failed at ", ""), readFileSync(count, "utf8"), existsSync(join(dir, refusedTolerance))];
  }
  assert.deepEqual(run(word(100)), [0, "", "xxxp", false]);
  const added = JSON.parse(readFileSync(file, "utf8")).rows;
  assert.deepEqual(added, [...rows, [toleranceReads()[0], word(100)]]);
  assert.deepEqual(run(word(1), save(added)), [1, "saved cache", "", false]);
  assert.deepEqual(run(word(1), undefined, [...toleranceReads(), ...toleranceReads()]), [1, "read list", "", false]);
  assert.deepEqual(run(word(101)), [1, "contracts (the tolerance is above the block's time)", "xxx", true]);
  assert.deepEqual(run(word(1)), [1, "earlier refused answers", "", true]);
  rmSync(join(dir, refusedTolerance));
  assert.deepEqual(run(word(1), undefined, undefined, false), [1, "the value on the fork", "xxx", true]);
  assert.match(toleranceProblem(rows) ?? "", /incomplete/);
});

test("setup stops unless the deployed code reads the saved tolerance", async () => {
  const word = (n: bigint) => "0x" + n.toString(16).padStart(64, "0"), asked: string[] = [];
  const prove = (slot: unknown, told: unknown) => proveTolerance(async (method, params) => {
    asked.push(method + JSON.stringify(params));
    return method === "eth_call" ? told : slot;
  });
  await prove("0xe10", word(3600n));
  const [market] = tradeReads()[0].params;
  assert.deepEqual(asked, ["eth_getStorageAt" + JSON.stringify([market, "0xf", "latest"]), "eth_call" + JSON.stringify([{ to: market, data: "0x79fc633f" }, "latest"])]);
  for (const [slot, told] of [[word(1n), word(2n)], [word(1n), "0x"], [word(1n), "0x1"], [null, word(0n)], [word(0n), word(0n) + "00"]])
    await assert.rejects(prove(slot, told), /Unexpected price tolerance/);
});
