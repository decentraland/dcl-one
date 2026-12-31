import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { keccak256, parseTransaction, toHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { runBatch } from "../scenario.mts";
import { AMOY, SEPOLIA, placeOf, type Place } from "./places.mts";
import type { Restored, RunRecord } from "./report.mts";
import type { Scenario } from "./scenarios.mts";

for (const kind of ["blocked", "mixed", "failed before starting", "failed after starting", "pending RPC", "write failed",
  "lost reply", "definite refusal", "refused after case failure", "batch stopped", "same wallet twice", "isolated purchase",
  "creator first", "seller first", "creator first with failed save", "seller first with failed save"] as const) it("restores only admitted wallets — " + kind, async t => {
  const runs = mkdtempSync(join(tmpdir(), "restore-"));
  t.after(() => rmSync(runs, { recursive: true, force: true }));
  const keys = { a: generatePrivateKey(), b: generatePrivateKey(), third: generatePrivateKey() };
  const address = privateKeyToAccount(keys.a).address;
  const mixedRoles = kind.includes(" first");
  const failAt = kind.endsWith("failed save") ? (kind.startsWith("creator") ? 1 : 2) : undefined;
  const accounts = new Map([[address, "seller"], [privateKeyToAccount(keys.b).address, "buyer"],
    [privateKeyToAccount(keys.third).address, "creator"]]);
  const snapshots = new Map<string, number>();
  let refuse: string | undefined;
  const reads: string[] = [], sends: string[] = [], logs: string[] = [], starts: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  const pending: Restored[][] = [];
  const saved = (): Restored[] => readdirSync(runs).flatMap(dir => ["run.json", "batch.json"].flatMap(file => {
    const path = join(runs, dir, file);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).restored ?? [] : [];
  }));
  function node(on: Place) {
    let first = true;
    return { rpc: "http://127.0.0.1:" + (on === AMOY ? 8001 : 8002), maxBatchGas: 1, chain: {
      chain: on.chain, getBlock: async () => ({ baseFeePerGas: 1n }), estimateMaxPriorityFeePerGas: async () => 1n,
      readContract: async ({ functionName, args }: { functionName: string; args: Hex[] }) => {
        reads.push(on.name + (args[0] === address ? " A" : " other"));
        if (functionName !== "allowance") return false;
        if (mixedRoles && args[1] === on.spenders[0]) {
          const owner = on.name + " " + accounts.get(args[0]!);
          const count = snapshots.get(owner) ?? 0;
          snapshots.set(owner, count + 1);
          return count === 0 ? 1n : 0n;
        }
        if (!mixedRoles && first && args[0] === address) { first = false; return 1n; }
        return 0n;
      },
      waitForTransactionReceipt: async () => ({ status: "success" }),
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (refuse) {
          rmSync(refuse, { recursive: true });
          refuse = undefined;
        }
        if (kind === "lost reply") throw new Error("not mined");
        return { transactionHash: hash, status: "success", gasUsed: 21000n, effectiveGasPrice: 1000000000n };
      },
    } };
  }
  let hash: Hex | undefined;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { method, params, id } = JSON.parse(String(init.body));
    const result = (value: unknown) => Response.json({ jsonrpc: "2.0", id, result: value });
    switch (method) {
      case "eth_chainId": return result(toHex(String(url).includes("8001") ? AMOY.chain.id : SEPOLIA.chain.id));
      case "eth_getTransactionCount": return result("0x1");
      case "eth_estimateGas": return result("0x15000");
      case "eth_getBlockByNumber": return result({ baseFeePerGas: "0x1", number: "0x1" });
      case "eth_maxPriorityFeePerGas": return result("0x1");
      case "eth_sendRawTransaction":
        sends.push(placeOf(parseTransaction(params[0]).chainId).name);
        hash = keccak256(params[0]);
        pending.push(saved());
        if (sends.length === failAt) {
          refuse = join(runs, readdirSync(runs).find(dir => existsSync(join(runs, dir, "batch.json")))!, "batch.json.tmp");
          mkdirSync(refuse);
        }
        if (kind === "lost reply") throw new Error("Connection closed after submission");
        if (kind === "definite refusal" || kind === "refused after case failure") return Response.json({ jsonrpc: "2.0", id,
          error: { code: -32000, message: "insufficient funds for gas * price + value" } });
        return result(hash);
      default: return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unsupported " + method } });
    }
  });
  const denied: Scenario = { id: "UC-08h", uc: "UC-08h", title: "Blocked", roles: { a: "buyer" }, third: "creator",
    sends: "alone", localOnly: true, steps: () => [] };
  const allowed: Scenario = { id: "UC-25a", uc: "UC-25a", title: "Admitted", roles: { a: "buyer" },
    sends: "alone", on: SEPOLIA, steps: () => [] };
  if (kind === "isolated purchase") allowed.inWorld = true;
  const creator: Scenario = { ...allowed, id: "UC-22a", uc: "UC-22a", on: AMOY, creator: true };
  const seller: Scenario = { ...allowed, id: "UC-19e", uc: "UC-19e", on: AMOY, roles: { a: "seller", b: "buyer" }, third: "creator" };
  const cases = mixedRoles ? (kind.startsWith("creator") ? [creator, seller] : [seller, creator])
    : kind === "blocked" ? [denied] : kind === "mixed" ? [denied, allowed]
    : kind === "batch stopped" || kind === "same wallet twice" ? [allowed, allowed] : [allowed];
  const site = { origin: "https://shop.example", commit: "abc" };
  const setup = { runs, gas: true, keys, site, item: { contract: AMOY.marketplace, itemId: "0" },
    simulations: { pending: async (s: Scenario) => s.localOnly ? "disposable wallets required" : null },
    at: { Amoy: node(AMOY), Sepolia: node(SEPOLIA) } };
  const dir = join(runs, "single");
  await runBatch(setup as never, cases, cases.map(s => s.id), 1, async (o, s, _cleans, _spent, _sent, enter) => {
    starts.push(s.id);
    if (kind === "failed before starting") throw new Error("no window");
    const participant = (name: string, key: Hex) => ({ name, key, address: privateKeyToAccount(key).address });
    const people = s.creator ? [participant("A", keys.third)] : s === seller
      ? [participant("A", keys.a), participant("B", keys.b), participant("C", keys.third)] : [participant("A", keys.a)];
    await enter(people);
    assert.deepEqual(people.map(p => p.name), s === seller ? ["A", "B", "C"] : ["A"]);
    if (kind === "failed after starting" || kind === "refused after case failure" || kind === "mixed") throw new Error("case failed");
    if (kind === "batch stopped") o.reconcile = "Reconcile the relay payment";
    mkdirSync(dir, { recursive: true });
    if (kind === "write failed") mkdirSync(join(dir, "run.json.tmp"));
    const run: RunRecord = { scenario: s.id, uc: s.uc, title: s.title, on: "Sepolia", site: site.origin, commit: site.commit,
      startedAt: new Date().toISOString(), endedAt: null, planned: [], windows: [], steps: [] };
    return { run, dir, full: null };
  });
  if (mixedRoles) {
    assert.deepEqual(starts, cases.map(s => s.id));
    const order = kind.startsWith("creator") ? ["creator", "seller", "buyer"] : ["seller", "buyer", "creator"];
    assert.deepEqual(snapshots, new Map(order.map(name => ["Amoy " + name, 2])));
    const payers = order.slice(0, failAt);
    assert.deepEqual(sends, payers.map(() => "Amoy"));
    assert.deepEqual(pending.map(rows => rows.flatMap(row => row.tx.map(tx => tx.by))), payers.map((_, i) => payers.slice(0, i + 1)));
    assert.deepEqual(saved().flatMap(row => row.tx.map(tx => [tx.by, tx.fee])), payers.map(name => [name, 0.000021]));
    if (failAt !== undefined) {
      assert.ok(logs.some(line => line.includes("Could not save " + order[failAt] + "'s permission")));
      assert.ok(logs.some(line => line.includes("Amoy — " + order[failAt] + "'s permission for")));
    }
    assert.ok(!logs.some(line => /0x[0-9a-f]{40}|Request Arguments|\bdata:\s+0x/i.test(line)));
    return;
  }
  assert.deepEqual(starts, kind === "blocked" ? [] : kind === "same wallet twice" ? [allowed.id, allowed.id] : [allowed.id]);
  if (kind === "blocked" || kind === "failed before starting" || kind === "isolated purchase") {
    assert.deepEqual(sends, []);
    assert.deepEqual(reads, []);
    return;
  }
  assert.deepEqual(sends, kind === "write failed" ? [] : ["Sepolia"]);
  assert.deepEqual([...new Set(reads)], ["Sepolia A"]);
  if (kind === "write failed") {
    assert.match(logs.join(" "), /Sepolia.*seller's permission.*MANA/s);
    assert.match(logs.join(" "), /could not save/i);
    return;
  }
  const expected = { hash, by: "seller" };
  assert.deepEqual(pending.map(rows => rows.map(row => [row.on, row.tx])), [[["Sepolia", [expected]]]]);
  const final = saved().flatMap(row => row.tx.map(tx => [row.on, tx]));
  if (kind === "refused after case failure") {
    const link = logs.find(line => line.includes("All of them: "))!.split("All of them: ")[1]!;
    assert.match(readFileSync(link, "utf8"), /case failed/);
  }
  assert.deepEqual(final, kind === "definite refusal" || kind === "refused after case failure" ? [] :
    [["Sepolia", { ...expected, fee: kind === "lost reply" ? null : 0.000021 }]]);
});
