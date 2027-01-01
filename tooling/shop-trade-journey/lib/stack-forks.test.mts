import assert from "node:assert/strict";
import { test } from "node:test";
import { fixtureReads, item, recipe, setupCalls, word } from "./stack-store.mts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, hex, pins } from "./stack-cache.mts";
import { Lifetime } from "./stack-life.mts";
import { laneAccounts, proveNode, startStore, readOnly, anvilArgs } from "./stack-forks.mts";

const actor = (n: number) => ("0x" + n.toString(16).padStart(40, "0")) as `0x${string}`;
const plan = recipe(actor(1), actor(2), actor(5));

test("the Store recipe grants exactly one call per setup role, then no calls", async () => {
  const calls: string[] = [];
  const rpc = async (method: string) => {
    calls.push(method);
    if (method === "eth_blockNumber") return calls.length;
    if (method === "anvil_stopImpersonatingAccount") return null;
    if (method === "eth_accounts") return [];
    if (method === "eth_sendTransaction") return word(1);
    if (method === "eth_getTransactionReceipt") return { status: "0x1", transactionHash: word(1) };
    return true;
  };
  const gate = setupCalls(plan, rpc);
  for (const tx of plan.transactions) {
    for (const change of [{ from: actor(3) }, { to: actor(4) }, { data: tx.data + "00" }, { value: "0x1" }, { gas: "0x1" }]) {
      await assert.rejects(gate.send({ ...tx, ...change }));
    }
    const before = calls.length;
    await gate.send(tx);
    assert.deepEqual(calls.slice(before), ["anvil_setBalance", "eth_blockNumber", "anvil_impersonateAccount", "eth_sendTransaction",
      "anvil_stopImpersonatingAccount", "eth_accounts", "eth_blockNumber", "eth_getTransactionReceipt"]);
    await assert.rejects(gate.send(tx));
  }
  gate.finish();
  for (const tx of plan.transactions) await assert.rejects(gate.send(tx));
  assert.equal(calls.length, 8 * plan.transactions.length);
});

test("a lost setup reply ends impersonation and prevents a second attempt", async () => {
  const calls: string[] = [];
  const gate = setupCalls(plan, async m => {
    calls.push(m);
    if (m === "eth_accounts") return [];
    if (m === "eth_sendTransaction") throw Error("lost");
    return true;
  });
  const first = plan.transactions[0]!;
  await assert.rejects(gate.send(first), /lost/);
  await assert.rejects(gate.send(first));
  assert.throws(gate.finish);
  assert.equal(calls.at(-2), "anvil_stopImpersonatingAccount");
  assert.equal(calls.filter(m => m === "eth_sendTransaction").length, 1);
});

test("neither fork exposes setup methods or signing to a case", async () => {
  for (const net of ["amoy", "sepolia"] as const) {
    const args = anvilArgs(net, "http://127.0.0.1:4123", "fork.ipc");
    assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1");
    assert.equal(args[args.indexOf("--accounts") + 1], "0");
    assert.throws(() => anvilArgs(net, "https://192.0.2.1:4123", "fork.ipc"));
  }
  let calls = 0;
  const read = readOnly(async () => ++calls);
  for (const method of ["anvil_setBalance", "anvil_impersonateAccount", "anvil_setStorageAt", "anvil_mine",
    "eth_sendTransaction", "eth_sendRawTransaction", "eth_sign", "personal_sign", "debug_traceCall", "evm_mine"]) {
    await assert.rejects(read(method, []));
  }
  assert.equal(await read("eth_chainId", []), 1);
});

test("the private exclusions are required and no caller supplies any account", async t => {
  const root = mkdtempSync(join(tmpdir(), "accounts-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  assert.throws(() => laneAccounts(root));
  const excluded = digest("example");
  writeFileSync(join(root, "exclude"), excluded);
  assert.throws(() => laneAccounts(root));
  writeFileSync(join(root, "exclude.sha256"), digest("different"));
  assert.throws(() => laneAccounts(root));
  writeFileSync(join(root, "exclude.sha256"), digest(excluded));
  const first = laneAccounts(root);
  assert.ok(laneAccounts(root).addresses.every(a => !first.addresses.includes(a)));
  const input = { exclusions: root, cache: root, revision: "" };
  for (const field of ["key", "walletFile", "envFile"]) {
    await assert.rejects(startStore({ ...input, [field]: "offered" }, new Lifetime()), /Invalid stack options/);
  }
  await assert.rejects(startStore(input, new Lifetime()), /revision/);
  const old = process.env.E2E_ENV_FILE;
  try {
    process.env.E2E_ENV_FILE = "refused";
    assert.throws(() => laneAccounts(root), /configuration/);
  } finally {
    if (old === undefined) delete process.env.E2E_ENV_FILE;
    else process.env.E2E_ENV_FILE = old;
  }
});

test("node replacement, a wrong pin and a public client are refused on both chains", async () => {
  for (const net of ["amoy", "sepolia"] as const) {
    const pin = pins[net];
    const replies = { web3_clientVersion: "anvil/test", eth_chainId: hex(pin.chain),
      anvil_nodeInfo: { currentBlockNumber: pin.block }, eth_getBlockByNumber: { number: hex(pin.block), hash: pin.hash } };
    const rpc = async (m: string) => replies[m as keyof typeof replies];
    await proveNode(net, rpc);
    for (const field of Object.keys(replies))
      await assert.rejects(proveNode(net, async m => m === field ? "wrong" : rpc(m)));
  }
});

test("only the current accounts and their predicted collection have empty local state", () => {
  const here = item(actor(1)).collection;
  const other = item(actor(2)).collection;
  const lookup = fixtureReads("amoy", [actor(1), here], () => { throw Error("missing"); });
  assert.equal(lookup("eth_getCode", [here, "latest"]), "0x");
  assert.equal(lookup("eth_getBalance", [actor(1), "latest"]), "0x0");
  assert.throws(() => lookup("eth_getCode", [other, "latest"]));
  assert.throws(() => lookup("eth_getCode", [here, "pending"]));
  assert.throws(() => lookup("eth_getStorageAt", [other, "0x4", "latest"]));
  assert.throws(() => lookup("eth_sendTransaction", []));
});

test("an unconfirmed stop or a bad receipt prevents the next setup call", async () => {
  for (const failure of ["stop", "account", "receipt", "revert"]) {
    let count = 0;
    const gate = setupCalls(plan, async m => {
      if (m === "eth_blockNumber") return count;
      if (m === "eth_sendTransaction") { count++; return word(1); }
      if (m === "anvil_stopImpersonatingAccount") return failure !== "stop";
      if (m === "eth_accounts") return failure === "account" ? [actor(1)] : [];
      if (m === "eth_getTransactionReceipt")
        return { status: failure === "revert" ? "0x0" : "0x1", transactionHash: word(failure === "receipt" ? 2 : 1) };
      return true;
    });
    await assert.rejects(gate.send(plan.transactions[1]));
    await assert.rejects(gate.send(plan.transactions[0]));
    await assert.rejects(gate.send(plan.transactions[1]));
    assert.throws(gate.finish);
    assert.equal(count, 1);
  }
});
