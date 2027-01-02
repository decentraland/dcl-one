import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { digest, header, hex, pins, type Read } from "./stack-cache.mts";
import { creditsReads, refusedCredits } from "./stack-credits.mts";
import { settingsEndpoint, settingsReads } from "./stack-settings.mts";
import { DEFAULT_RPC } from "./wallet.mts";

test("the Credits supplement asks only for the contract's code, once, and adds it to the saved rows", t => {
  const manager = "0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c";
  assert.deepEqual(creditsReads(), [{ method: "eth_getCode", params: [manager, hex(pins.amoy.block)] }]);
  const dir = mkdtempSync(join(tmpdir(), "credits-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "amoy.json"), kept = join(dir, refusedCredits), runner = join(dir, "controlled.mjs"), count = join(dir, "count");
  const block = { hash: pins.amoy.hash, number: hex(pins.amoy.block) };
  const rows: [Read, unknown][] = [[{ method: "eth_chainId", params: [] }, hex(80002)], [header("amoy"), block]];
  const save = (x: unknown[]) => JSON.stringify({ rows: x, checksum: digest(JSON.stringify(x)) });
  const command = new URL("../prepare-cache.mts", import.meta.url).href;
  function run({ at = 0, reply = "", url = DEFAULT_RPC[80002], list = creditsReads(), before = save(rows), net = "amoy" } = {}) {
    writeFileSync(file, before);
    writeFileSync(count, "");
    writeFileSync(runner, `
      import { appendFileSync } from "node:fs";
      globalThis.fetch = async (_, { body }) => {
        const { id, method } = JSON.parse(body);
        appendFileSync(${JSON.stringify(count)}, method + "\\n");
        const ok = result => Response.json({ jsonrpc: "2.0", id, result });
        if (id === ${at}) { ${reply} }
        return ok(method === "eth_chainId" ? "${hex(80002)}" : method === "eth_getCode" ? "0x1234" : ${JSON.stringify(block)});
      };
      await import(${JSON.stringify(command)});
    `);
    const child = spawnSync(process.execPath, [runner, net, dir, "--credits-code"], { env: {}, input: url + "\n" + JSON.stringify(list), encoding: "utf8", timeout: 5000 });
    assert.equal(child.status, child.stderr ? 1 : 0);
    if (child.stderr) assert.equal(readFileSync(file, "utf8"), before);
    return [child.stderr.trim().replace("Cache preparation failed at ", ""), readFileSync(count, "utf8").split("\n").length - 1, readdirSync(dir).includes(refusedCredits)];
  }
  assert.deepEqual(run(), ["", 3, false]);
  const added = JSON.parse(readFileSync(file, "utf8")).rows;
  assert.deepEqual(added, [...rows, [creditsReads()[0], "0x1234"]]);
  // Nothing is asked when the address, the list, the network or the saved file isn't the agreed one, or when the code is already there.
  assert.deepEqual(run({ before: save(added) }), ["saved cache", 0, false]);
  assert.deepEqual(run({ before: JSON.stringify(rows) }), ["saved cache", 0, false]);
  for (const url of [settingsEndpoint, DEFAULT_RPC[80002] + "/", "http://127.0.0.1:1/"]) assert.deepEqual(run({ url }), ["endpoint (refused)", 0, false]);
  const [code] = creditsReads();
  for (const list of [[], [code, code], [code, { method: "eth_getBalance", params: code.params }], settingsReads(), [{ ...code, params: [manager, "latest"] }]])
    assert.deepEqual(run({ list }), ["read list", 0, false]);
  assert.deepEqual(run({ net: "sepolia" }), ["Cache preparation refused or incomplete", 0, false]);
  // A failed check keeps the answers apart, readable by their owner alone, and they stop any other try.
  assert.deepEqual(run({ at: 3, reply: 'return ok("0x");' }), ["contracts (CreditsManager has no code)", 3, true]);
  assert.equal(statSync(kept).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(kept, "utf8")), [...rows, [code, "0x"]]);
  assert.deepEqual(run(), ["earlier refused answers", 0, true]);
});
