import assert from "node:assert/strict";
import { AMOY_TRADE_CONTRACTS } from "./contracts.mts";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { test } from "node:test";
import { header, pins, hex, type Read } from "./stack-cache.mts";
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
