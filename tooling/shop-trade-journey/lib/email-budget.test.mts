import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEther, parseGwei, toHex } from "viem";
import { emailFailure } from "./email-failure.mts";
import { CASES } from "./cases.mts";
import { capGas, MAX_GWEI } from "./fees.mts";
import { emailBudget, offerBudget, quoteFits, saleDateHolds, heldBesideEmail, leftForPayment, nextCall, paymentGas, payableEmail, sellsToEmail, claimCase, claimSelection, receiptCost, cancellation } from "./email-budget.mts";
import type { ChainClient } from "./funding.mts";
import { SEPOLIA } from "./places.mts";

test("a fee quote near the run's gas price limit stops a paid case before its claim, and an offer above it", async (t) => {
  t.after(() => capGas(MAX_GWEI));
  const at = (base: bigint, tip = 0n) => ({ request: async ({ method }: { method: string }) =>
    method === "eth_feeHistory" ? { baseFeePerGas: ["0x1", toHex(base)] } : toHex(tip) }) as unknown as ChainClient;
  const gwei = (n: string) => parseGwei(n);
  capGas(1);
  const most = parseEther("0.003");
  for (const id of ["UC-27d", "UC-27c"]) {
    await quoteFits(id, at(gwei("0.35"), gwei("0.1")), most);
    await assert.rejects(quoteFits(id, at(gwei("0.35"), gwei("0.1") + 1n), most), /email-quote-near-limit/);
    await assert.rejects(quoteFits(id, at(0n), most), /email-quote-unread/);
    await assert.rejects(quoteFits(id, { request: async () => null } as unknown as ChainClient, most), /email-quote-unread/);
  }
  await offerBudget(at(gwei("0.5")), cancellation, "offer");
  await assert.rejects(offerBudget(at(gwei("0.5"), 1n), cancellation, "offer"), /email-offer-fee-limit/);
  await assert.rejects(offerBudget(at(1n), cancellation, "cancel", { gas: 1n, maxFeePerGas: gwei("1") + 1n }), /email-offer-budget/);
  // With the default limit, 10 gwei on Sepolia, an offer keeps its own 4. The Shop counts at most 3 of a tip.
  capGas(MAX_GWEI);
  // The permission, at 165,000 gas, and the payment have to fit in four fifths of the budget at the quoted fee.
  for (const [id, budget, gas] of [["UC-27d", "0.003", 1_200_000n], ["UC-26d", "0.0005", 400_000n], ["UC-28d", "0.0005", 400_000n], ["UC-28e", "0.0005", 400_000n], ["UC-26e", "0.0005", 600_000n], ["UC-29f", "0.003", 1_765_000n], ["UC-29f", "0.0015", 1_765_000n],
    ["UC-25j", "0.0022", 1_165_000n], ["UC-31c", "0.0022", 450_000n]] as const) {
    const quote = (parseEther(budget) * 8n / 10n) / gas;
    await quoteFits(id, at(quote / 2n, quote % 2n), parseEther(budget));
    await assert.rejects(quoteFits(id, at(quote / 2n, quote % 2n + 1n), parseEther(budget)), /email-quote-near-limit/);
  }
  await quoteFits("UC-27d", at(1n, gwei("9")), parseEther("0.01"));
  await quoteFits("UC-27c", at(gwei("1.6")), most);
  await assert.rejects(quoteFits("UC-27c", at(gwei("1.6") + 1n), most), /email-quote-near-limit/);
  await assert.rejects(offerBudget(at(gwei("2"), 1n), cancellation, "offer"), /email-offer-fee-limit/);
});

test("a case that lists doesn't start within an hour of the change of its last day, clock changes included", t => {
  const prior = process.env.TZ;
  t.after(() => { if (prior === undefined) delete process.env.TZ; else process.env.TZ = prior; });
  process.env.TZ = "Europe/Madrid";
  for (const [at, ok] of [["2027-01-10T22:59:00+01:00", true], ["2027-01-10T23:00:00+01:00", false], ["2027-01-11T00:00:00+01:00", true],
    ["2027-02-26T22:30:00+01:00", false], ["2027-02-26T23:30:00+01:00", true], ["2027-10-02T00:30:00+02:00", false]] as const) {
    for (const id of ["UC-26d", "UC-26e", "UC-28d", "UC-28e"]) {
      if (ok) saleDateHolds(id, Date.parse(at));
      else assert.throws(() => saleDateHolds(id, Date.parse(at)), /email-sale-date/, at);
    }
    saleDateHolds("UC-27d", Date.parse(at));
  }
});

test("a case that lists isn't claimed near the change of its last day", t => {
  const dir = mkdtempSync(join(tmpdir(), "scenario-"));
  try {
    const near = new Date(2027, 0, 10, 23, 30);
    t.mock.timers.enable({ apis: ["Date"], now: near });
    const claim = (id: string, limit = "0.0016") => claimSelection([CASES.find(s => s.id === id)!], [id], "buyer@example.com", limit, "0.0054", dir);
    for (const [id, limit] of [["UC-26d"], ["UC-26e", "0.0024"], ["UC-28d"], ["UC-28e"]] as const) assert.throws(() => claim(id, limit), /email-sale-date/);
    assert.deepEqual(readdirSync(dir), []);
    t.mock.timers.setTime(near.getTime() + 3_600_000);
    { using _ = claim("UC-28d"); }
    assert.deepEqual(readdirSync(dir), ["UC-28d"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("one paid email case per invocation and one durable claim per case, including retries", () => {
  const dir = mkdtempSync(join(tmpdir(), "scenario-"));
  try {
    let total = 0n;
    for (const s of CASES.filter(s => s.email)) {
      const lists = ["UC-26d", "UC-26e", "UC-28d", "UC-28e"].includes(s.id);
      const offer = lists || ["UC-43h", "UC-27c"].includes(s.id);
      const two = ["UC-27d", "UC-29f"].includes(s.id);
      const limit = s.id === "UC-26e" ? "0.0024" : offer ? "0.0016" : two ? "0.003" : "0.0022";
      const plan = (one = limit, batch = "0.0054") => emailBudget([s], [s.id], one, batch);
      if (!offer && !two && !["UC-31c", "UC-25j"].includes(s.id)) {
        assert.throws(() => plan());
        continue;
      }
      assert.equal(plan(), parseEther(limit));
      total += plan()!;
      assert.throws(() => emailBudget([s], [s.id], undefined, "0.0054"));
      assert.throws(() => emailBudget([s], [s.id], limit, undefined));
      assert.throws(() => plan(limit + "0".repeat(20 - limit.length - 1) + "1"));
      assert.throws(() => plan(limit, "0.005400000000000001"));
      assert.throws(() => emailBudget([s, s], [s.id], limit, limit));
      assert.throws(() => emailBudget([s], ["all"], limit, limit));
      if (offer) {
        // The permission and every cancellation, all at the highest fee. A case that lists needs its whole cap.
        if (!lists) assert.equal(plan("0.00146"), parseEther("0.00146"));
        assert.throws(() => plan(lists ? limit.slice(0, -1) + (Number(limit.at(-1)) - 1) + "9" : "0.001459999999999999"));
      }
      claimCase(s.id, plan()!, dir);
      assert.throws(() => claimCase(s.id, plan()!, dir));
    }
    assert.equal(total, parseEther("0.0208"));
    assert.equal(cancellation, parseEther("0.0008"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("an unavailable site consumes the attempt before setup", () => {
  const dir = mkdtempSync(join(tmpdir(), "scenario-"));
  const one = CASES.find(s => s.id === "UC-31c")!;
  const start = () => {
    using claim = claimSelection([one], [one.id], "buyer@example.com", "0.0022", "0.0054", dir);
    assert.equal(claim?.limit, parseEther("0.0022"));
    throw new Error("site unavailable");
  };
  try {
    assert.throws(start, /site unavailable/);
    assert.throws(start, /email-claim-unavailable/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("different paid cases cannot use the same email account concurrently or consume the blocked attempt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scenario-"));
  const start = (id: string, login = "buyer@example.com") =>
    claimSelection([CASES.find(s => s.id === id)!], [id], login, "0.0016", "0.0054", dir);
  try {
    {
      using first = start("UC-43h");
      assert.ok(first);
      await Promise.resolve();
      assert.throws(() => start("UC-27c", "Buyer@EXAMPLE.COM"), /email-account-locked/);
      assert.ok(!readdirSync(dir).includes("UC-27c"));
      assert.ok(readdirSync(dir).every(name => !/buyer|@/.test(name)));
      using other = start("UC-31c", "other@example.com");
      assert.ok(other);
    }
    assert.throws(() => start("UC-43h"), /email-claim-unavailable/);
    using next = start("UC-27c");
    assert.ok(next);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a lock left by an interrupted email run stays in place and the report explains why", () => {
  const dir = mkdtempSync(join(tmpdir(), "scenario-"));
  const start = (id: string) => claimSelection([CASES.find(s => s.id === id)!], [id], "buyer@example.com", "0.0016", "0.0054", dir);
  try {
    start("UC-43h");
    const before = readdirSync(dir);
    for (let n = 0; n < 2; n++) assert.throws(() => start("UC-27c"), error => {
      assert.match(emailFailure(error), /lock.*interrupted/i);
      return true;
    });
    assert.deepEqual(readdirSync(dir), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a missing report fee cannot free a reservation and a failed receipt cannot settle one", () => {
  const hash = "0x01";
  const from = SEPOLIA.mana;
  const receipt = { from, transactionHash: hash, status: "success", gasUsed: 2n, effectiveGasPrice: 3n };
  assert.equal(receiptCost(receipt, hash, from, 6n), 6n);
  assert.throws(() => receiptCost(receipt, hash, from, 5n));
  for (const change of [{ status: "reverted" }, { from: "" }, { transactionHash: "" }, { gasUsed: 0n }])
    assert.throws(() => receiptCost({ ...receipt, ...change }, hash, from, 6n));
});

test("the other wallet of an email case is released only where it trades in a paid run", () => {
  const released = CASES.filter(s => s.email && !heldBesideEmail(s.id, true)).map(s => s.id);
  assert.deepEqual(released.sort(), ["UC-25j", "UC-27d", "UC-29f"]);
  for (const s of CASES.filter(s => s.email)) {
    assert.equal(heldBesideEmail(s.id, false), true);
    const { bound, sent } = sellsToEmail(s.id);
    assert.equal(bound + sent > 0, released.includes(s.id));
    if (released.includes(s.id)) assert.ok(payableEmail(s.id) && s.roles.b);
  }
});

test("a paid case sends its calls in order, once each, and only its permission may be missing", () => {
  const sell = ["setApprovalForAll", "accept"], rent = ["approve", "acceptListing"];
  for (const [id, [allows, pays]] of [["UC-27d", sell], ["UC-29f", rent], ["UC-25j", ["approve", "accept"]]] as const) {
    assert.ok(nextCall(id, [], allows!) && nextCall(id, [], pays!) && nextCall(id, [allows!], pays!));
    for (const [sent, next] of [[[allows], allows], [[pays], pays], [[pays], allows], [[allows, pays], pays], [[allows, pays], allows]] as [string[], string][])
      assert.equal(nextCall(id, sent, next), false, `${id}: ${next} after ${sent}`);
    for (const other of ["transferFrom", "cancelSignature", "claim", ...(id === "UC-27d" ? rent : id === "UC-29f" ? sell : ["setApprovalForAll", "acceptListing"])]) assert.equal(nextCall(id, [], other), false);
  }
  assert.ok(nextCall("UC-31c", [], "safeTransferFrom") && nextCall("UC-25j", [], "accept"));
  assert.equal(nextCall("UC-31c", ["transferFrom"], "safeTransferFrom"), false);
  for (const id of ["UC-43h", "UC-27c", "UC-26d", "UC-28d", "UC-01a"]) for (const call of [...sell, ...rent]) assert.equal(nextCall(id, [], call), false);
});

test("a payment may ask for more gas than the Shop's estimate of what runs have used", () => {
  for (const [pays, used] of [["accept", 647_917n], ["acceptListing", 1_083_951n]] as const) assert.ok(paymentGas(pays) * 10n >= used * 13n, pays);
});

test("only a permission has to leave its payment in the budget", () => {
  for (const [id, allows, pays] of [["UC-27d", "setApprovalForAll", "accept"], ["UC-29f", "approve", "acceptListing"], ["UC-25j", "approve", "accept"]] as const) {
    assert.ok(paymentGas(pays) > 0n);
    assert.equal(leftForPayment(id, allows, 7n), paymentGas(pays) * 7n);
    assert.equal(leftForPayment(id, pays, 7n), 0n);
  }
  for (const [id, call] of [["UC-31c", "transferFrom"], ["UC-43h", "approve"]] as const) assert.equal(leftForPayment(id, call, 7n), 0n);
});
