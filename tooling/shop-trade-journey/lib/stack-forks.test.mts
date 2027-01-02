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

test("the trade fixture mints only T and gives only the two marketplace permissions", async () => {
  const { decodeFunctionData, parseAbi, maxUint256 } = await import("viem");
  const { AMOY_MANA, AMOY_TRADE_CONTRACTS } = await import("./contracts.mts");
  const a = actor(6), b = actor(7);
  const trade = recipe(actor(1), actor(2), actor(5), { seller: a, buyer: b, permitted: true });
  const calls = trade.transactions.slice(plan.transactions.length);
  assert.deepEqual(calls.map(x => [x.from, x.to]), [[actor(1), trade.collection], [a, trade.collection], [b, AMOY_MANA]]);
  const abi = parseAbi(["function issueTokens(address[],uint256[])", "function setApprovalForAll(address,bool)", "function approve(address,uint256)"]);
  const decoded = calls.map(({data}) => decodeFunctionData({ abi, data }));
  const market = AMOY_TRADE_CONTRACTS[1].toLowerCase();
  assert.deepEqual(decoded[0].args, [[a], [0n]]);
  assert.deepEqual(decoded.slice(1).map(x => [x.functionName, String(x.args[0]).toLowerCase(), x.args[1]]),
    [["setApprovalForAll", market, true], ["approve", market, maxUint256]]);
  // A case that starts with no permission mints T and nothing else, and no person spends any gas.
  const bare = recipe(actor(1), actor(2), actor(5), { seller: a, buyer: b, permitted: false });
  assert.deepEqual(bare.transactions, trade.transactions.slice(0, -2));
  assert.deepEqual(bare.clear, []);
  assert.throws(() => recipe(actor(1), actor(2), actor(5), { seller: a, buyer: a, permitted: true }));
  assert.throws(() => recipe(actor(1), actor(2), actor(5), { seller: actor(1), buyer: b, permitted: true }));
});

test("the cart fixture has two items, no copy, and only its buyer's permission for the Store", async () => {
  const { decodeFunctionData, parseAbi, maxUint256 } = await import("viem");
  const { AMOY_MANA } = await import("./contracts.mts");
  const { store } = await import("./stack-store.mts");
  const a = actor(6), b = actor(7);
  const cart = recipe(actor(1), actor(2), actor(5), { seller: b, buyer: a, permitted: false, trades: 0, cart: true }, 2);
  const [permission, ...more] = cart.transactions.slice(plan.transactions.length);
  assert.deepEqual([permission.from, permission.to, more], [a, AMOY_MANA, []]);
  const { args } = decodeFunctionData({ abi: parseAbi(["function approve(address,uint256)"]), data: permission.data });
  assert.deepEqual([args[0].toLowerCase(), args[1]], [store.toLowerCase(), maxUint256]);
  assert.deepEqual(cart.clear, [a]);
  // The second item gives the collection another address. Every other case keeps the one it had.
  assert.notEqual(cart.collection, plan.collection);
  assert.equal(cart.collection, item(actor(1), 2).collection);
  assert.equal(plan.collection, item(actor(1)).collection);
  const names = (data: string) => ["Store 1", "Cap"].map(name => data.includes(Buffer.from("1:w:" + name + ":").toString("hex")));
  assert.deepEqual([names(plan.transactions[0].data), names(cart.transactions[0].data)], [[true, false], [true, true]]);
});

test("the creator's fixture is A's own collection, which nobody may sell and nobody holds a copy of", async () => {
  const { creatorNames } = await import("./stack-store.mts");
  const { KEPT, NEVER } = await import("./creator.mts");
  const a = actor(6), b = actor(7), holders = { seller: a, buyer: b, permitted: false, trades: 1, sells: true } as const;
  const own = recipe(a, actor(2), actor(5), holders);
  assert.equal(own.transactions.length, 3);
  // It is created and approved like every other one, by the same roles. A itself sends nothing.
  assert.deepEqual(own.transactions.map(x => [x.from, x.to]), plan.transactions.slice(0, 3).map(x => [x.from, x.to]));
  assert.deepEqual(own.clear, []);
  assert.equal(own.collection, item(a, 1, true).collection);
  // The case finds both by these names.
  assert.deepEqual([creatorNames.collection, creatorNames.item], [KEPT, NEVER]);
  const has = (data: string, name: string) => data.includes(Buffer.from(name).toString("hex"));
  assert.ok(has(own.transactions[0].data, KEPT) && has(own.transactions[0].data, "1:w:" + NEVER + ":") && !has(own.transactions[0].data, "Store 1"));
  for (const [creator, bad] of [[actor(1), holders], [a, { ...holders, buyer: a }], [a, { ...holders, sells: false }]] as const)
    assert.throws(() => recipe(creator, actor(2), actor(5), bad), /Duplicate/);
});

test("the turn-off fixture gives its holder's three permissions, and nobody else's", async () => {
  const { AMOY_MANA } = await import("./contracts.mts");
  const { AMOY } = await import("./places.mts");
  const { store } = await import("./stack-store.mts");
  const a = actor(6), b = actor(7);
  const given = recipe(actor(1), actor(2), actor(5), { seller: a, buyer: b, permitted: false, trades: 0, gives: true });
  const [issued, ...permissions] = given.transactions.slice(plan.transactions.length);
  const bare = (x: string) => x.slice(2).toLowerCase().padStart(64, "0"), most = "f".repeat(64), yes = bare("0x1");
  assert.deepEqual([issued.from, issued.to], [actor(1), given.collection]);
  assert.deepEqual(permissions.map(x => [x.from, x.to, x.data]), [
    [a, AMOY_MANA, "0x095ea7b3" + bare(store) + most], [a, AMOY_MANA, "0x095ea7b3" + bare(AMOY.marketplace) + most],
    [a, given.collection, "0xa22cb465" + bare(AMOY.marketplace) + yes]]);
  assert.deepEqual(given.clear, [a]);
});

test("temporary gas is removed from the two permission senders only after both receipts", async () => {
  const a = actor(6), b = actor(7);
  const plan = recipe(actor(1), actor(2), actor(5), { seller: a, buyer: b, permitted: true });
  for (const fail of [0, 6, 7, -7]) {
    const zeroed: unknown[][] = [];
    let count = 0;
    const gate = setupCalls(plan, async (method, params) => {
      if (method === "eth_blockNumber") return count;
      if (method === "eth_accounts") return [];
      if (method === "eth_sendTransaction") return word(++count);
      if (method === "eth_getTransactionReceipt") return fail === -count ? null :
        { transactionHash: word(count), status: fail === count ? "0x0" : "0x1" };
      if (method === "anvil_setBalance" && params[1] === "0x0") {
        assert.equal(count, 7);
        zeroed.push(params);
      }
      return true;
    });
    const run = async () => {
      for (const tx of plan.transactions) await gate.send(tx);
      await gate.finish();
    };
    if (fail) { await assert.rejects(run()); assert.throws(() => gate.finish()); }
    else { await run(); assert.throws(() => gate.finish()); }
    assert.deepEqual(zeroed, fail ? [] : [[a, "0x0"], [b, "0x0"]]);
  }
});

test("both permission senders keep the journaled setup nonces and no native funds", async () => {
  const { nativeBaseline } = await import("./stack-store.mts");
  for (const who of [actor(6), actor(7)]) for (const fault of ["latest", "pending", "balance"]) {
    const dir = mkdtempSync(join(tmpdir(), "baseline-"));
    try {
      let bad = 0;
      const read = async (method: string, [address, tag]: unknown[]) =>
        method === "eth_getBalance" ? (address === who && fault === "balance" && bad !== 1 ? "0x1" : "0x0") :
          hex(address === who && tag === fault ? bad : 1);
      const start = () => nativeBaseline(dir, read, [{ address: actor(6), nonce: 1 }, { address: actor(7), nonce: 1 }]);
      await assert.rejects(start());
      bad = 2;
      await assert.rejects(start());
      bad = 1;
      const verify = await start();
      await verify();
      bad = 2;
      await assert.rejects(verify());
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("trade clock slots wrap without admitting neighbouring reads", async () => {
  const { beaconRoots, addBeacon } = await import("./stack-store.mts");
  const ring = new Set<bigint>();
  const lookup = fixtureReads("amoy", [], () => { throw Error("missing"); }, undefined, true, true, ring);
  const slot = (n: number) => lookup("eth_getStorageAt", [beaconRoots, hex(n), "latest"]);
  assert.throws(() => slot(8190));
  addBeacon(ring, 8190);
  addBeacon(ring, 8191);
  for (const n of [8190, 16381, 0, 8191]) assert.equal(slot(n), word(0));
  for (const n of [8189, 16380, 1, 8192, 16382]) assert.throws(() => slot(n));
});
