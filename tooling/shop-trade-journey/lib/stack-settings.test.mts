import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_NAMES } from "./contracts.mts";
import { digest, header, hex, pins, type Read } from "./stack-cache.mts";
import { refusedSettings, settingsEndpoint, settingsReads } from "./stack-settings.mts";
import { DEFAULT_RPC } from "./wallet.mts";

const landCode = "0xe8737b4d17df2f54fff5193a225561a9ff99b11f", estateCode = "0xd27b7075917579a3d243e4b6a058cef5c0aac5d5";
const implementation = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";
const admin = "0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b";

test("the Settings supplement asks for exactly the 18 agreed reads, and names no account of a case", () => {
  const list = settingsReads(), account = ["eth_getCode", "eth_getBalance", "eth_getTransactionCount"];
  assert.deepEqual(list.map(r => [r.method, ...r.params]), [
    ...[SEPOLIA_LAND, landCode, SEPOLIA_ESTATES, estateCode, SEPOLIA_NAMES].flatMap(address => account.map(method => [method, address, "0xbdc9d7"])),
    ["eth_getStorageAt", SEPOLIA_LAND, "0x0", "0xbdc9d7"],
    ["eth_getStorageAt", SEPOLIA_ESTATES, implementation, "0xbdc9d7"],
    ["eth_getStorageAt", SEPOLIA_ESTATES, admin, "0xbdc9d7"],
  ]);
  assert.equal(list.length, 18);
  assert.equal(settingsEndpoint, DEFAULT_RPC[11155111]);
});

test("the Settings supplement only adds rows, makes 20 requests and says where it stopped", t => {
  const dir = mkdtempSync(join(tmpdir(), "settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "sepolia.json"), runner = join(dir, "controlled.mjs"), count = join(dir, "count");
  const block = { hash: pins.sepolia.hash, number: hex(pins.sepolia.block) }, chain = hex(11155111);
  const rows: [Read, unknown][] = [[{ method: "eth_chainId", params: [] }, chain], [header("sepolia"), block]];
  const save = (x: unknown[]) => JSON.stringify({ rows: x, checksum: digest(JSON.stringify(x)) });
  const saved = save(rows), secret = "do-not-print-this", command = new URL("../prepare-cache.mts", import.meta.url).href;
  const pad = (address: string) => "0x" + address.slice(2).padStart(64, "0");
  function run(at: number, reply: string, { url = settingsEndpoint as string, list = settingsReads(), before = saved, existing = "" } = {}) {
    if (existing) writeFileSync(join(dir, refusedSettings), existing);
    writeFileSync(file, before);
    writeFileSync(count, "");
    writeFileSync(runner, `
      import { appendFileSync } from "node:fs";
      globalThis.fetch = async (_, { body }) => {
        const { id, method, params } = JSON.parse(body);
        appendFileSync(${JSON.stringify(count)}, method + "\\n");
        const ok = result => Response.json({ jsonrpc: "2.0", id, result });
        if (id === ${at}) { ${reply} }
        if (method === "eth_chainId") return ok("${chain}");
        if (method === "eth_getBlockByNumber") return ok(${JSON.stringify(block)});
        if (method === "eth_getStorageAt") return ok(params[1] === "0x0" ? "${pad(landCode)}" : params[1] === "${implementation}" ? "${pad(estateCode)}" : "${pad("0x1")}");
        return ok("0x1234");
      };
      await import(${JSON.stringify(command)});
    `);
    const child = spawnSync(process.execPath, [runner, "sepolia", dir, "--settings"], {
      env: {}, input: url + "\n" + JSON.stringify(list), encoding: "utf8", timeout: 5000,
    });
    assert.equal(child.stdout, "");
    assert.ok(!child.stderr.includes(secret) && !child.stderr.includes(dir));
    const asked = readFileSync(count, "utf8").split("\n").length - 1, kept = join(dir, refusedSettings);
    const files = ["controlled.mjs", "count", "sepolia.json"];
    assert.ok(!child.stderr || !asked || existing || readdirSync(dir).includes(refusedSettings) || asked === 1);
    if (readdirSync(dir).includes(refusedSettings) && readFileSync(kept, "utf8") === "taken") rmSync(kept);
    if (readdirSync(dir).includes(refusedSettings) && !existing) {
      // Only what was answered, in order, readable by its owner alone.
      assert.ok(child.stderr);
      const answers = JSON.parse(readFileSync(kept, "utf8")) as [Read, unknown][];
      assert.ok(answers.length === asked || answers.length === asked - 1);
      assert.deepEqual(answers.slice(2).map(([r]) => r), settingsReads().slice(0, Math.max(0, answers.length - 2)));
      assert.ok(!readFileSync(kept, "utf8").includes(secret));
      assert.equal(statSync(kept).mode & 0o777, 0o600);
      rmSync(kept);
    }
    if (existing) { assert.equal(readFileSync(kept, "utf8"), existing); rmSync(kept); }
    assert.deepEqual(readdirSync(dir).sort(), files);
    assert.equal(child.status, child.stderr ? 1 : 0);
    if (child.stderr) assert.equal(readFileSync(file, "utf8"), before);
    return [child.stderr.trim().replace("Cache preparation failed at ", ""), asked];
  }
  // Answers that can't be written say so, without the path. Here something else takes their name first.
  const taken = `appendFileSync(${JSON.stringify(join(dir, refusedSettings))}, "taken"); return ok("0x");`;
  assert.deepEqual(run(20, taken), ["read 20 of 20, eth_getStorageAt (unexpected value)\nThe refused answers could not be saved", 20]);
  assert.deepEqual(run(0, ""), ["", 20]);
  const added = JSON.parse(readFileSync(file, "utf8")).rows;
  assert.deepEqual(added.slice(0, 2), rows);
  assert.deepEqual(added.slice(2).map(([row]: [Read]) => row), settingsReads());
  // Nothing is asked when the address, the list or the saved file isn't the agreed one.
  for (const url of [settingsEndpoint + "/", "http://127.0.0.1:1/", "https://rpc.decentraland.org/amoy"]) assert.deepEqual(run(0, "", { url }), ["endpoint (refused)", 0]);
  const list = settingsReads();
  for (const bad of [list.slice(1), list.toReversed(), [...list, list[0]], [...list, { method: "eth_getCode", params: ["0x" + "1".repeat(40), "0xbdc9d7"] }], []])
    assert.deepEqual(run(0, "", { list: bad }), ["read list", 0]);
  assert.deepEqual(run(0, "", { before: JSON.stringify(added) }), ["saved cache", 0]);
  assert.deepEqual(run(0, "", { before: save(added) }), ["saved cache", 0]);
  // Answers that were kept are never replaced by asking again.
  assert.deepEqual(run(0, "", { existing: "[]" }), ["earlier refused answers", 0]);
  // It stops at the first problem, and names it.
  assert.deepEqual(run(7, `return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: "${secret}" } });`), ["read 7 of 20, eth_getBalance (RPC error -32000)", 7]);
  assert.deepEqual(run(2, `return ok({ ...${JSON.stringify(block)}, hash: "0x" + "1".repeat(64) });`), ["read 2 of 20, eth_getBlockByNumber (unexpected value)", 2]);
  // The saved block must come back as it was saved, before any of the 18 reads.
  assert.deepEqual(run(2, `return ok({ ...${JSON.stringify(block)}, timestamp: "0x1" });`), ["read 2, the chain and the block (not as saved)", 2]);
  assert.deepEqual(run(1, 'return ok("0x1");'), ["read 1 of 20, eth_chainId (unexpected value)", 1]);
  assert.deepEqual(run(3, 'return ok("0x");'), ["contracts (LANDProxy has no code)", 20]);
  const other = pad("0x" + "1".repeat(40));
  assert.deepEqual(run(18, `return ok("${other}");`), [`contracts (LANDProxy points to ${other} and not to LANDRegistry)`, 20]);
  assert.deepEqual(run(19, `return ok("${other}");`), [`contracts (EstateProxy points to ${other} and not to EstateCode)`, 20]);
});
