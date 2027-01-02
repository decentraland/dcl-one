import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, erc20Abi, parseEther, zeroAddress, type Hex } from "viem";
import { CASES } from "./cases.mts";
import { SEPOLIA_LAND, SEPOLIA_RENTALS } from "./contracts.mts";
import { CLAIM, RENT, claimSelection, emailBudget, heldBesideEmail, listsRent, loginKey, nextCall, paidId, payableEmail, paymentGas, sellsToEmail } from "./email-budget.mts";
import { emailFailure } from "./email-failure.mts";
import { claimedBack, dayRented, keepRent, paidByTenant, paidPhase, readyToClaim, rentalRun, rentKeeper, rentRecord, stillForRent, takesAttempt, tenantGas } from "./email-rental.mts";
import { SEPOLIA } from "./places.mts";

const lessor = "0x00000000000000000000000000000000000000a1", tenant = "0x00000000000000000000000000000000000000b2", collector = "0x00000000000000000000000000000000000000c3";
const hash = ("0x" + "1".repeat(64)) as Hex;
const id = "00000000-0000-4000-8000-000000000001";
const login = loginKey("buyer@example.com");
const scenario = CASES.find(s => s.id === "UC-30c")!;
const inDir = (use: (dir: string) => unknown) => { const dir = mkdtempSync(join(tmpdir(), "scenario-")); try { use(dir); } finally { rmSync(dir, { recursive: true, force: true }); } };

test("each run of the case has its own attempt and its own budget, and no other name has one", t => inDir(dir => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2027, 0, 10, 12) });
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
  const record = { id, land: "6", lessor, login };
  keepRent(record, dir);
  assert.throws(() => rentRecord(dir), /email-rent-record/);
  writeFileSync(join(dir, RENT), "1");
  assert.deepEqual(rentRecord(dir), record);
  keepRent({ ...record, hash, end: "9" }, dir);
  assert.deepEqual(rentRecord(dir), { ...record, hash, end: "9" });
  assert.equal(statSync(join(dir, RENT + ".json")).mode & 0o777, 0o600);
  for (const bad of [{ ...record, id: undefined }, { ...record, id: "all" }, { ...record, land: "" }, { ...record, lessor: "0x1" }, { ...record, login: "buyer@example.com" }, { ...record, login: undefined }]) {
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
    return readyToClaim({ id, land: "6", lessor, login }, land, tenant, chain as never, async () => shown as never);
  };
  assert.equal((await ready()).id, id);
  for (const [change, why] of [[{ now: 10n }, /running/], [{ end: 0n }, /running/], [{ holder: lessor }, /other/], [{ lessor: collector }, /other/], [{ tenant: collector }, /other/]] as const)
    await assert.rejects(ready(change), why);
  await ready();
  for (const shown of [null, undefined, { ...row, id: id.replace(/1$/, "2") }, { ...row, status: "open" }, { ...row, status: "claimed" }, { ...row, lessor: collector }, { ...row, tenant: null }])
    await assert.rejects(readyToClaim({ id, land: "6", lessor, login }, "6", tenant, { ...chain, getBlock: async () => ({ number: 7n, timestamp: 11n }) } as never, async () => shown as never), /email-rent-unlisted/);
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
  // One that the node refused leaves no hash, and the next one that is sent is the rent.
  wallet.submissions++;
  assert.deepEqual(seen(), [true, "0xb0"]);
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
  gas(sepolia, 150_000n, 4n * gwei, false);
  assert.throws(() => tenantGas(sepolia)(sepolia, 150_001n, 1n, false), /over its limit/);
  gas(sepolia, 1_600_000n, 4n * gwei, false);
  const over = tenantGas(sepolia);
  over(sepolia, 1n, 1n, false);
  assert.throws(() => over(sepolia, 1_600_001n, 1n, false), /over its limit/);
  assert.throws(() => gas(sepolia, 1n, 1n, false), /over its limit/);
  for (const [chain, used, price] of [[80_002, 1n, 1n], [sepolia, 1n, 4n * gwei + 1n]] as const) assert.throws(() => tenantGas(sepolia)(chain, used, price, false), /over its limit/);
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

test("the listing stays only while B's rent holds or may hold the LAND, or somebody else rented it", async () => {
  for (const [what, b, receipt, states, says] of [
    ["B rented it", { submissions: 2, sent: ["0xa0", "0xb0"] }, "success", ["open"], /B sent its rent/],
    ["a node was late with the revert", { submissions: 2, sent: ["0xa0", "0xb0"] }, "late", ["open"], null],
    ["the receipt never comes", { submissions: 2, sent: ["0xa0", "0xb0"] }, null, ["open"], /B sent its rent/],
    ["the reply was lost", { submissions: 2, sent: ["0xa0"], lost: 1 }, null, ["open"], /B sent its rent/],
    ["somebody else rented it", { submissions: 1, sent: ["0xa0"] }, null, ["rented"], /Somebody else/],
    ["somebody else did, and a node was late", { submissions: 1, sent: ["0xa0"] }, null, [null, "rented"], /Somebody else/],
    ["B's rent reverted", { submissions: 2, sent: ["0xa0", "0xb0"] }, "reverted", ["open"], null],
    ["the node refused B's rent", { submissions: 2, sent: ["0xa0"] }, null, ["open"], null],
    ["B sent nothing", { submissions: 1, sent: ["0xa0"] }, null, ["open"], null],
    ["no node answers", { submissions: 1, sent: ["0xa0"] }, null, [null], null],
  ] as [string, { submissions: number; sent: string[]; lost?: number }, string | null, (string | null)[], RegExp | null][]) {
    const tenantWallet = { address: tenant, sent: ["0xa0"], submissions: 1, lost: 0 };
    const run = rentalRun();
    run.watch(tenantWallet as never);
    run.asked();
    Object.assign(tenantWallet, b);
    const wallet = { rentals: [{}], signed: [], sent: [], submissions: 0 };
    let asked = 0, opened = 0, reads = 0;
    const state = async () => { const now = states[Math.min(asked++, states.length - 1)]; if (!now) throw new Error("block not found"); return now; };
    const locator = { getByRole: () => ({ and: () => ({}) }), locator: () => ({}) };
    const steps = scenario.steps({ gas: true, get sites() { opened++; throw new Error("the page didn't open"); }, a: { name: "A", address: lessor, wallet, page: { getByTestId: () => locator, getByRole: () => ({}) } },
      b: { name: "B", address: tenant }, rental: { run, listing: () => ({ state }) },
      chain: { getTransactionReceipt: async () => { if (!receipt || (receipt === "late" && !reads++)) throw new Error("not found"); return { status: receipt === "late" ? "reverted" : receipt }; } } } as never);
    const wait = async (_: string, probe: () => Promise<unknown>) => { for (let i = 0; i < 3; i++) { const now = await probe(); if (now !== undefined) return now; } throw new Error("timed out"); };
    const result = await steps.find(s => s.name === "A removes the rental listing")!.run({ shot: async () => {}, wait } as never).then(String, (e: Error) => e);
    if (says) assert.match(String(result), says, what);
    else assert.ok(result instanceof Error && opened === 2, what);
    if (says) assert.equal(opened, 0, what);
  }
});

test("everything that can refuse a paid run comes before its attempt is taken", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2027, 0, 10, 12) });
  const dir = mkdtempSync(join(tmpdir(), "scenario-"));
  try {
    const fees = { base: "0x1" };
    let now = 10n;
    const chain = {
      request: async ({ method }: { method: string }) => method === "eth_feeHistory" ? { baseFeePerGas: ["0x1", fees.base] } : "0x1",
      getBlock: async () => ({ number: 7n, timestamp: now }),
      readContract: async ({ functionName }: { functionName: string }) => functionName === "ownerOf" ? SEPOLIA_RENTALS : [lessor, tenant, 10n],
    };
    const take = (phase: string, single: string, inbox = "buyer@example.com") => takesAttempt([paidPhase(scenario, phase)], ["UC-30c"], inbox, { single, batch: "0.0054", chain: chain as never, land: "6", tenant: () => tenant,
      shown: async () => ({ id, status: "executed", lessor, tenant }), dir });
    const files = () => readdirSync(dir).sort();
    await assert.rejects(take("claim", "0.0026"), /email-rent-record/);
    fees.base = "0xffffffffff";
    await assert.rejects(take("rent", "0.0016"), /email-quote-near-limit/);
    assert.deepEqual(files(), []);
    fees.base = "0x1";
    { const { claiming, payment } = await take("rent", "0.0016"); using _ = payment; assert.equal(claiming, undefined); }
    rentKeeper(" Buyer@example.com", dir)({ id, land: "6", lessor, hash, end: "10" });
    const before = files();
    await assert.rejects(take("claim", "0.0026"), /email-rent-running/);
    now = 11n;
    await assert.rejects(take("claim", "0.0026", "other@example.com"), /email-rent-login/);
    fees.base = "0xffffffffff";
    await assert.rejects(take("claim", "0.0026"), /email-quote-near-limit/);
    keepRent({ id, land: "6", lessor, login, hash, end: "9" }, dir);
    fees.base = "0x1";
    await assert.rejects(take("claim", "0.0026"), /email-rent-other/);
    assert.deepEqual(files(), before);
    rentKeeper(" Buyer@example.com", dir)({ id, land: "6", lessor, hash, end: "10" });
    { const { claiming, payment } = await take("claim", "0.0026"); using _ = payment; assert.equal(claiming, id); }
    assert.ok(files().includes(CLAIM));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B's gas is added to what the run may spend, and only in the paid rent", () => {
  const wallet = () => ({ address: tenant, sent: [], submissions: 0, lost: 0, reserveGas: undefined as unknown });
  const run = rentalRun();
  const b = wallet();
  assert.ok(Math.abs(paidByTenant(paidPhase(scenario, "rent"), true, 0.0016, run, b as never) - 0.0087) < 1e-12);
  assert.equal(run.tenant, tenant);
  assert.equal(typeof b.reserveGas, "function");
  for (const [phase, gas] of [["rent", false], ["claim", true], ["", true]] as const) {
    const other = wallet();
    assert.equal(paidByTenant(paidPhase(scenario, phase), gas, 0.0016, undefined, other as never), 0.0016);
    assert.equal(other.reserveGas, undefined);
  }
});

test("a claim that can't start says why, and that its attempt is still there", () => {
  for (const [code, why] of [["record", /record of the rent/], ["login", /inbox/], ["land", /E2E_EMAIL_RENTED_LAND/], ["other", /recorded rental/], ["running", /hasn't ended/], ["unlisted", /Shop doesn't show/]] as const) {
    const says = emailFailure(new Error("email-rent-" + code), undefined, "email-setup-failed");
    assert.match(says, why);
    assert.match(says, /was not claimed/);
  }
});

test("B's payment is recorded as its rent, and the check after it keeps what the claim needs and what the account got", async t => {
  const rows: Record<string, unknown> = { bids: { data: { results: [] } }, nfts: { data: [{ nft: { tokenId: "6", owner: lessor }, order: null, rental: null }], total: 1 } };
  t.mock.method(globalThis, "fetch", async (url: string) => Response.json(String(url).includes("/bids") ? rows.bids : rows.nfts));
  const wallet = { address: tenant, sent: ["0xa0"] as Hex[], submissions: 1, lost: 0 };
  const run = rentalRun();
  run.watch(wallet as never);
  const signed = { signer: lessor, contractAddress: SEPOLIA_LAND, tokenId: 6n, expiration: 123n, indexes: [1n, 2n, 3n], minDays: [1n], maxDays: [1n], pricePerDay: [parseEther("1")], target: "0x0", signature: "0x1b" };
  const kept: unknown[] = [];
  const expected = { nonce: 1, gas: 1n, mana: 5n, lands: ["6", "7"] };
  const transfer = (to: Hex, value: bigint) => ({ address: SEPOLIA.mana, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: tenant, to } }), data: encodeAbiParameters([{ type: "uint256" }], [value]) });
  let holder: string = lessor;
  const reads = (): Record<string, unknown> => ({ ownerOf: holder, updateOperator: tenant, getRental: [lessor, tenant, 86_500n], getFee: 25_000n, getFeeCollector: collector, allowance: 0n });
  const steps = scenario.steps({ gas: true, sites: "https://shop.example", expected, parcels: { rental: "6" },
    a: { name: "A", address: lessor, wallet: { rentals: [{ contract: SEPOLIA_LAND, tokenId: "6", index: "3", signature: "0x1b", message: signed }] } }, b: { name: "B", address: tenant, wallet },
    rental: { run, listing: () => ({ id, state: async () => "open" }), keep: (r: unknown) => kept.push(r) },
    chain: { readContract: async ({ functionName }: { functionName: string }) => reads()[functionName], getBlock: async () => ({ number: 5n, timestamp: 100n }),
      getTransactionReceipt: async () => ({ status: "success", from: tenant, to: SEPOLIA_RENTALS, blockNumber: 5n, logs: [transfer(lessor, parseEther("0.975")), transfer(collector, parseEther("0.025"))] }) } } as never);
  const tools = { shot: async () => {}, note: () => {}, wait: async (_: string, probe: () => Promise<unknown>) => probe() } as never;
  const step = (name: RegExp) => steps.find(s => name.test(s.name))!;
  await step(/^A owns the selected LAND/).run(tools);
  await step(/2\.5% fee/).run(tools);
  const after = step(/^B has the LAND for exactly 24 hours/);
  await assert.rejects(async () => after.run(tools), /no transaction hash/);
  const pays = step(/^B pays for one day/).stops as (asked: unknown) => unknown;
  const ask = (listing: object) => pays({ what: "to rent and pay the gas", contract: SEPOLIA_RENTALS, call: { name: "acceptListing", args: [listing, tenant, 0n, 1n, "0x0"] } });
  assert.throws(() => ask({ ...signed, expiration: 124n }));
  wallet.submissions++;
  assert.equal(run.submitted(), false);
  wallet.submissions--;
  ask(signed);
  wallet.submissions++;
  wallet.sent.push(hash);
  holder = SEPOLIA_RENTALS;
  assert.match(String(await after.run(tools)), /must then be claimed/);
  assert.deepEqual(kept, [{ id, land: "6", lessor, hash, end: "86500" }]);
  assert.deepEqual(expected, { nonce: 1, gas: 1n, mana: 5n + parseEther("0.975"), lands: ["7"] });
});
