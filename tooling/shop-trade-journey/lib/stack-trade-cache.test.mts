import assert from "node:assert/strict";
import { AMOY_TRADE_CONTRACTS } from "./contracts.mts";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RPC } from "./wallet.mts";
import { digest, header, pins, hex, type Read } from "./stack-cache.mts";
import { tradeReads, tradeEndpoint, tradeExtension } from "./stack-trade-cache.mts";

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

test("trade cache failures report only a fixed step and reason, never provider text", t => {
  const dir = mkdtempSync(join(tmpdir(), "trade-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "amoy.json"), runner = join(dir, "controlled.mjs");
  const block = { hash: pins.amoy.hash, number: hex(pins.amoy.block) };
  const chain = hex(80002);
  const rows = [[{ method: "eth_chainId", params: [] }, chain], [header("amoy"), block]];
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
        return ok("0x1234");
      };
      await import(${JSON.stringify(command)});
    `);
    const child = spawnSync(process.execPath, [runner, "amoy", dir, "--trades"], {
      env: {}, input: url + "\n" + JSON.stringify(tradeReads()), encoding: "utf8", timeout: 5000,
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
  const steps = ["chain ID", "block header", "MarketplaceV5 contract code", "MarketplaceV5 balance", "MarketplaceV5 nonce",
    "RoyaltiesManager contract code", "RoyaltiesManager balance", "RoyaltiesManager nonce", "header recheck"];
  for (const [i, step] of steps.entries()) {
    const reply = 'return Response.json({ jsonrpc: "2.0", id, error: { code: -32001, message: secret, data: secret } });';
    assert.equal(run(i + 1, reply), "Cache preparation failed at " + step + " (RPC error -32001)");
  }
  for (const [reply, reason] of [
    ['throw Error(secret)', "no answer in time"],
    ['throw new DOMException(secret, "TimeoutError")', "no answer in time"],
    ['return new Response(secret, { status: 503, statusText: secret })', "HTTP 503"],
    ['return Response.json({ jsonrpc: "2.0", id, error: { code: secret } })', "unexpected value"],
    ['return ok(secret)', "unexpected value"], ['return ok("0x")', "unexpected value"],
  ]) assert.equal(run(3, reply), "Cache preparation failed at MarketplaceV5 contract code (" + reason + ")");
  assert.equal(run(9, 'return ok({hash: "0x" + "0".repeat(64), number: "' + block.number + '"})'),
    "Cache preparation failed at header recheck (header changed)");
  assert.equal(run(9, 'appendFileSync(join(process.argv[3], "amoy.json"), " ")', endpoint, saved + " "),
    "Cache preparation failed at cache recheck (cache changed)");
  writeFileSync(file, saved);
  assert.equal(run(9, 'fs.writeFileSync = () => { throw Error(secret) }; syncBuiltinESMExports()'),
    "Cache preparation failed at write");
  assert.equal(run(0, ""), "");
  const added = JSON.parse(readFileSync(file, "utf8")).rows;
  assert.deepEqual(added.slice(0, rows.length), rows);
  assert.deepEqual(added.slice(rows.length).map(([row]: [Read]) => row), tradeReads());
});
