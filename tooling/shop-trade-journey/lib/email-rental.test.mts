import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, erc20Abi, parseEther, zeroAddress, type Hex } from "viem";
import { CASES } from "./cases.mts";
import { SEPOLIA_LAND, SEPOLIA_RENTALS } from "./contracts.mts";
import { CLAIM, RENT, claimSelection, emailBudget, heldBesideEmail, listsRent, nextCall, paidId, payableEmail, paymentGas, sellsToEmail } from "./email-budget.mts";
import { claimedBack, dayRented, keepRent, paidPhase, readyToClaim, rentalRun, rentRecord, stillForRent, tenantGas } from "./email-rental.mts";
import { SEPOLIA } from "./places.mts";

const lessor = "0x00000000000000000000000000000000000000a1", tenant = "0x00000000000000000000000000000000000000b2", collector = "0x00000000000000000000000000000000000000c3";
const hash = ("0x" + "1".repeat(64)) as Hex;
const id = "00000000-0000-4000-8000-000000000001";
const scenario = CASES.find(s => s.id === "UC-30c")!;
const inDir = (use: (dir: string) => unknown) => { const dir = mkdtempSync(join(tmpdir(), "scenario-")); try { use(dir); } finally { rmSync(dir, { recursive: true, force: true }); } };

test("each run of the case has its own attempt and its own budget, and no other name has one", () => inDir(dir => {
  assert.equal(paidId(scenario), "UC-30c");
  for (const phase of [undefined, "", "Rent", "other"]) assert.equal(paidPhase(scenario, phase), scenario);
  assert.equal(paidPhase(CASES.find(s => s.id === "UC-29f")!, "rent").paidAs, undefined);
  assert.throws(() => emailBudget([scenario], ["UC-30c"], "0.0016", "0.0054"), /not-payable/);
  for (const [phase, name, cap] of [["rent", RENT, "0.0016"], ["claim", CLAIM, "0.0026"]] as const) {
    const run = paidPhase(scenario, phase);
    assert.equal(paidId(run), name);
    assert.ok(payableEmail(name));
    assert.equal(emailBudget([run], ["UC-30c"], cap, "0.0054"), parseEther(cap));
    assert.throws(() => emailBudget([run], ["UC-30c"], "0.0027", "0.0054"), /budget-invalid/);
    { using _ = claimSelection([run], ["UC-30c"], "buyer@example.com", cap, "0.0054", dir); }
    assert.throws(() => claimSelection([run], ["UC-30c"], "buyer@example.com", cap, "0.0054", dir), /claim-unavailable/);
  }
  assert.deepEqual(readdirSync(dir).sort(), [CLAIM, RENT].sort());
  assert.ok(listsRent(RENT) && !listsRent(CLAIM));
  assert.deepEqual([sellsToEmail(RENT), sellsToEmail(CLAIM)], [{ bound: 2, sent: 2 }, { bound: 0, sent: 0 }]);
  assert.deepEqual([heldBesideEmail(RENT, true), heldBesideEmail(RENT, false), heldBesideEmail(CLAIM, true)], [false, true, true]);
  assert.ok(nextCall(CLAIM, [], "claim") && !nextCall(CLAIM, ["claim"], "claim") && !nextCall(CLAIM, [], "bumpAssetIndex"));
  assert.equal(paymentGas("claim"), 650_000n);
}));

test("the rent is kept beside its attempt, and the claim reads nothing that is incomplete", () => inDir(dir => {
  const record = { id, land: "6", lessor };
  keepRent(record, dir);
  assert.throws(() => rentRecord(dir), /email-rent-record/);
  writeFileSync(join(dir, RENT), "1");
  assert.deepEqual(rentRecord(dir), record);
  keepRent({ ...record, hash, end: "9" }, dir);
  assert.deepEqual(rentRecord(dir), { ...record, hash, end: "9" });
  assert.equal(statSync(join(dir, RENT + ".json")).mode & 0o777, 0o600);
  for (const bad of [{ ...record, id: undefined }, { ...record, id: "all" }, { ...record, land: "" }, { ...record, lessor: "0x1" }]) {
    keepRent(bad as never, dir);
    assert.throws(() => rentRecord(dir), /email-rent-record/);
  }
  mkdirSync(join(dir, "none"));
  assert.throws(() => rentRecord(join(dir, "none")), /email-rent-record/);
  assert.throws(() => keepRent(record, join(dir, "missing")), /email-rent-record/);
}));

test("the claim only starts for the recorded rental, once it has ended on chain and while the Shop shows it as rented", async () => {
  const state = { holder: SEPOLIA_RENTALS as string, lessor: lessor as string, tenant: tenant as string, end: 10n, now: 11n };
  const chain = {
    getBlock: async () => ({ number: 7n, timestamp: state.now }),
    readContract: async ({ functionName, blockNumber }: { functionName: string; blockNumber: bigint }) => {
      assert.equal(blockNumber, 7n);
      return functionName === "ownerOf" ? state.holder : [state.lessor, state.tenant, state.end];
    },
  };
  const row = { id, status: "executed", lessor, tenant };
  const ready = (change: Partial<typeof state> = {}, shown: object | null | undefined = row, land = "6") => {
    Object.assign(state, { holder: SEPOLIA_RENTALS, lessor, tenant, end: 10n, now: 11n }, change);
    return readyToClaim({ id, land: "6", lessor }, land, tenant, chain as never, async () => shown as never);
  };
  assert.equal((await ready()).id, id);
  for (const [change, why] of [[{ now: 10n }, /running/], [{ end: 0n }, /running/], [{ holder: lessor }, /other/], [{ lessor: collector }, /other/], [{ tenant: collector }, /other/]] as const)
    await assert.rejects(ready(change), why);
  await ready();
  for (const shown of [null, undefined, { ...row, id: id.replace(/1$/, "2") }, { ...row, status: "open" }, { ...row, status: "claimed" }, { ...row, lessor: collector }, { ...row, tenant: null }])
    await assert.rejects(readyToClaim({ id, land: "6", lessor }, "6", tenant, { ...chain, getBlock: async () => ({ number: 7n, timestamp: 11n }) } as never, async () => shown as never), /email-rent-unlisted/);
  await assert.rejects(ready({}, row, "7"), /email-rent-land/);
});

test("B's rent counts from the moment its wallet is asked for it, and only once something was sent", () => {
  const wallet = { address: tenant, sent: [] as Hex[], submissions: 0, lost: 0 };
  const run = rentalRun();
  run.watch(wallet as never);
  const sends = (hash?: Hex) => { wallet.submissions++; if (hash) wallet.sent.push(hash); };
  const seen = () => [run.submitted(), run.hash()];
  sends("0xa0");
  assert.deepEqual(seen(), [false, undefined]);
  run.asked();
  run.asked();
  assert.deepEqual(seen(), [false, undefined]);
  sends("0xb0");
  assert.deepEqual(seen(), [true, "0xb0"]);
  run.asked();
  assert.deepEqual(seen(), [true, "0xb0"]);
  wallet.sent.pop();
  assert.deepEqual(seen(), [true, undefined]);
  wallet.sent.push("0xb0");
  wallet.lost++;
  assert.deepEqual(seen(), [true, undefined]);
});

test("the rent has to be B's, of this LAND, for 24 hours from its block, and paid once with the fee", async () => {
  const base = { from: tenant as string, to: SEPOLIA_RENTALS as string, status: "success", holder: SEPOLIA_RENTALS as string, operator: tenant as string, lessor: lessor as string, tenant: tenant as string, end: 86_500n, left: 0n,
    paid: [[tenant, lessor, parseEther("0.975")], [tenant, collector, parseEther("0.025")]] as [Hex, Hex, bigint][] };
  const check = (change: Partial<typeof base> = {}) => {
    const now = { ...base, ...change };
    const reads: Record<string, unknown> = { ownerOf: now.holder, updateOperator: now.operator, getRental: [now.lessor, now.tenant, now.end], getFee: 25_000n, getFeeCollector: collector, allowance: now.left };
    const logs = now.paid.map(([from, to, value]) => ({ address: SEPOLIA.mana, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }), data: encodeAbiParameters([{ type: "uint256" }], [value]) }));
    const land = { address: SEPOLIA_LAND, topics: [logs[0]?.topics[0]], data: "0x" };
    return dayRented({
      getTransactionReceipt: async () => ({ status: now.status, from: now.from, to: now.to, blockNumber: 5n, logs: [...logs, land] }),
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => { assert.equal(blockNumber, 5n); return { timestamp: 100n }; },
      readContract: async ({ functionName, blockNumber }: { functionName: string; blockNumber: bigint }) => { assert.equal(blockNumber, 5n); return reads[functionName]; },
    } as never, { hash, lessor, tenant, land: "6" });
  };
  assert.equal(await check(), 86_500n);
  assert.equal(await check({ paid: base.paid.toReversed() }), 86_500n);
  for (const [change, why] of [
    [{ status: "reverted" }, /failed/], [{ from: collector }, /failed/], [{ to: SEPOLIA_LAND }, /failed/], [{ holder: lessor }, /other/], [{ lessor: collector }, /other/], [{ tenant: collector }, /other/],
    [{ operator: collector }, /other/], [{ end: 86_501n }, /end/], [{ left: 1n }, /allowance/], [{ paid: base.paid.slice(1) }, /paid/], [{ paid: [...base.paid, base.paid[0]!] }, /paid/],
    [{ paid: [[tenant, lessor, parseEther("1")]] as typeof base.paid }, /paid/],
  ] as [Partial<typeof base>, RegExp][]) await assert.rejects(check(change), why);
});

test("after the claim the account holds the LAND and nobody else may edit it", async () => {
  const back = (holder: string, operator: string) => claimedBack({ getBlock: async () => ({ number: 1n }), readContract: async ({ functionName }: { functionName: string }) => functionName === "ownerOf" ? holder : operator } as never, "6", lessor);
  assert.deepEqual([await back(lessor, zeroAddress), await back(SEPOLIA_RENTALS, zeroAddress), await back(lessor, tenant)], [true, false, false]);
});

test("B's gas in the rent has its own limits", () => {
  const sepolia = SEPOLIA.chain.id, gwei = 1_000_000_000n;
  const gas = tenantGas(sepolia);
  gas(sepolia, 165_000n, 4n * gwei, false);
  gas(sepolia, 1_600_000n, 4n * gwei, false);
  assert.throws(() => gas(sepolia, 1n, 1n, false), /over its limit/);
  for (const [chain, used, price] of [[80_002, 1n, 1n], [sepolia, 1_600_001n, 1n], [sepolia, 1n, 4n * gwei + 1n]] as const) assert.throws(() => tenantGas(sepolia)(chain, used, price, false), /over its limit/);
  assert.throws(() => tenantGas(sepolia, 9n)(sepolia, 10n, 1n, false), /over its limit/);
});

test("B only approves and pays while this run's listing is open, and once its ID is kept for the claim", async () => {
  for (const [listing, why] of [[undefined, /no ID/], [{ state: async () => "open" }, /no ID/], [{ id, state: async () => "rented" }, /somebody else/], [{ id, state: async () => "cancelled" }, /is cancelled/],
    [{ id, state: async () => "open" }, null]] as const) {
    const kept: unknown[] = [];
    const rental = { run: rentalRun(), listing: () => listing as never, keep: (r: unknown) => { kept.push(r); } };
    if (why) await assert.rejects(stillForRent(rental, "6", lessor), why);
    else await stillForRent(rental, "6", lessor);
    assert.deepEqual(kept, why ? [] : [{ id, land: "6", lessor }]);
  }
  // Both steps ask it before they touch the page.
  const page = new Proxy({}, { get: () => { throw new Error("page opened"); } });
  const steps = scenario.steps({ gas: true, a: { name: "A", address: lessor }, b: { name: "B", address: tenant, page }, get rental() { throw new Error("asked first"); } } as never);
  for (const name of ["B approves exactly 1 MANA", "B pays for one day"]) await assert.rejects(steps.find(s => s.name === name)!.run({ shot: async () => {} } as never), /asked first/);
});

test("the listing isn't taken down once B has sent its rent or somebody else holds it", async () => {
  for (const [submitted, state, removes] of [[true, "open", false], [false, "rented", false], [false, "open", true]] as const) {
    const wallet = { rentals: [{}], signed: [], sent: [], submissions: 0 };
    const steps = scenario.steps({ gas: true, get sites() { throw new Error("page opened"); }, a: { name: "A", address: lessor, wallet, page: { getByTestId: () => ({ getByRole: () => ({ and: () => ({}) }), locator: () => ({}) }), getByRole: () => ({}) } },
      b: { name: "B", address: tenant }, rental: { run: { submitted: () => submitted }, listing: () => ({ state: async () => state }) } } as never);
    const run = () => steps.find(s => s.name === "A removes the rental listing")!.run({ shot: async () => {} } as never);
    if (removes) await assert.rejects(run(), /page opened|undefined/);
    else assert.equal(await run(), "There is no open listing");
  }
});
