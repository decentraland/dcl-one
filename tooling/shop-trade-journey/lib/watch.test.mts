import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CASES } from "./cases.mts";
import { onPaper } from "./scenarios.mts";
import { parseEther } from "viem";
import { SEPOLIA_LAND, SEPOLIA_RENTALS } from "./contracts.mts";
import { outcome, type RunRecord } from "./report.mts";
import { SEPOLIA } from "./places.mts";
import { rents } from "./stops.mts";
import { emailRentNotice, rentChoices } from "./land.mts";
import { checkOwner, checkRentPrice, observe, watchAndReload, type OwnerView } from "./watch.mts";

const listed: OwnerView = { view: "token", ready: true, price: "1.5", actions: ["Edit price", "Remove from sale"] };
const off = { ...listed, price: "", actions: ["Transfer", "Resell item"] };
const sample = async (at: (second: number) => OwnerView) => {
  let now = 0;
  const notes: string[] = [];
  const shots: number[] = [];
  const run = observe(async () => checkOwner(at(now / 1000), "1.5"), {
    note: (note) => notes.push(note), shot: async () => { shots.push(now); },
  }, "owner", true, { now: () => now, pause: async (ms) => { now += ms; } });
  await run;
  return { notes: notes.join(" "), shots };
};

describe("what the owner sees", () => {
  it("allows 80 seconds for the bell and keeps a minute for pages", async () => {
    for (const limit of [60_000, 80_000]) {
      let now = 0;
      const run = observe(async () => ({ ok: now >= 72_000, shown: "bell" }),
        { note() {}, shot: async () => {} }, "notification", true,
        { now: () => now, pause: async (ms) => { now += ms; } }, limit);
      if (limit === 60_000) await assert.rejects(run, /60s/);
      else {
        await run;
        assert.equal(now, 102_000);
      }
    }
  });
  it("reads LAND's daily price and exact days separately from the total for each choice", () => {
    const terms = [{ days: 1, perDay: "2" }, { days: 7, perDay: "1" }];
    assert.ok(checkRentPrice(terms, "2", "/ day", "(1 or 7 days)").ok);
    assert.ok(checkRentPrice(terms.slice(0, 1), "2", "/ day", "(1 day)").ok);
    assert.ok(!checkRentPrice(terms, "1", "/ day", "(1 or 7 days)").ok);
    assert.ok(!checkRentPrice(terms, "2", "/ day", "(1 or 17 days)").ok);
    assert.ok(!checkRentPrice(terms, "2", "", "(1 or 7 days)").ok);
    assert.ok(rentChoices(terms, ["1 day · 2 MANA", "7 days · 7 MANA"]));
    assert.ok(!rentChoices(terms, ["1 day · 2 MANA", "7 days · 1 MANA / day"]));
    assert.ok(!rentChoices(terms, ["1 day · 2 MANA", "7 days · 1 MANA"]));
  });
  it("separates the exact approval from the rental and watches the renter before other steps", () => {
    for (const id of ["29a", "29b", "29g", "30d", "44h"]) {
      const steps = onPaper(CASES.find((c) => c.id === "UC-" + id)!, true);
      const at = steps.findIndex((s) => s.name.includes("types the total"));
      assert.ok(at >= 0, id);
      assert.ok(!steps[at]!.stops && !steps[at]!.asks);
      assert.ok(steps[at + 1]!.stops);
      assert.equal(steps[at + 1]!.asks, undefined);
      assert.ok(steps[at + 2]!.stops);
      assert.equal(steps[at + 2]!.asks, undefined);
      assert.match(steps[at + 3]!.name, /My items.*without reloading/);
    }
    const held = onPaper(CASES.find((c) => c.id === "UC-29b")!);
    const confirm = held.findIndex((s) => s.name.includes("types the total"));
    assert.ok(confirm > 0);
    assert.ok(!held[confirm + 1]!.stops && !held[confirm + 1]!.asks);
    assert.ok(held[confirm + 2]!.stops);
    const mail = CASES.find((c) => c.id === "UC-29f")!;
    const steps = onPaper(mail);
    assert.ok(mail.email && !mail.localOnly && mail.sends && mail.blocked);
    assert.match(steps.at(-2)!.name, /types the total/);
    assert.ok(!steps.some((s) => s.stops || s.asks));
    assert.ok(steps.at(-1)!.blocked);
    const paid = onPaper(mail, true);
    const pay = paid.findIndex(s => s.name.includes("Continue on Confirm"));
    assert.ok(pay > 0 && paid[pay - 1]!.name.includes("types the total"));
    const asks = paid[pay]!.asks;
    assert.ok(Array.isArray(asks) && asks.length === 2);
    assert.match(paid[pay + 1]!.name, /My items.*without reloading/);
    assert.ok(!paid.some(s => s.blocked || s.actor === "Staged"));
    assert.equal(outcome({ blocked: mail.blocked, endedAt: "done", steps: [{ ok: true }] } as RunRecord), "blocked");
  });
  it("rejects a wrong approval, an early rental and different rental terms", () => {
    const steps = onPaper(CASES.find((c) => c.id === "UC-29a")!, true);
    const check = steps.find((s) => s.name.includes("Continue on Confirm"))!.stops!;
    const total = parseEther("1");
    const approval = (spender: string, value: bigint) => ({
      what: "to approve and pay the gas", contract: SEPOLIA.mana, call: { name: "approve", args: [spender, value] },
    });
    check(approval(SEPOLIA_RENTALS, total));
    assert.throws(() => check(approval(SEPOLIA_LAND, total)));
    assert.throws(() => check(approval(SEPOLIA_RENTALS, total + 1n)));
    assert.throws(() => check(approval(SEPOLIA_RENTALS, total - 1n)));
    const pay = rents({ contract: SEPOLIA_LAND, tokenId: "5" }, "lessor", { days: 1, perDay: "1" }, "operator");
    const rent = (operator: string, days: bigint, price: bigint, tokenId = 5n) => ({
      what: "to rent and pay the gas", contract: SEPOLIA_RENTALS, call: { name: "acceptListing", args: [
        { signer: "lessor", contractAddress: SEPOLIA_LAND, tokenId, pricePerDay: [price] }, operator, 0n, days,
      ] },
    });
    pay(rent("operator", 1n, total));
    assert.throws(() => check(rent("operator", 1n, total)));
    assert.throws(() => pay(approval(SEPOLIA_RENTALS, total)));
    assert.throws(() => pay(rent("someone else", 1n, total)));
    assert.throws(() => pay(rent("operator", 2n, total)));
    assert.throws(() => pay(rent("operator", 1n, total + 1n)));
    assert.throws(() => pay(rent("operator", 1n, total, 6n)));
  });
  it("tells an email account exactly what one press would send", () => {
    const day = { days: 1, perDay: "1" };
    const both = "Type the total to confirm. We’ll approve the MANA and pay the rent.";
    const rent = "Type the total to confirm. We’ll pay the rent.";
    const total = parseEther("1");
    assert.equal(emailRentNotice(both, 0n, day), both);
    assert.equal(emailRentNotice(rent, total, day), rent);
    assert.throws(() => emailRentNotice(rent, total - 1n, day));
    assert.throws(() => emailRentNotice(both, total, day));
  });
  it("fails when the previous buttons stay for a minute", async () => {
    await assert.rejects(sample(() => off), /Transfer.*Resell item/);
  });
  it("records the time before the new price appears", async () => {
    const { notes, shots } = await sample((at) => at < 3 ? off : listed);
    assert.deepEqual(shots, [3000, 33000]);
    assert.match(notes, /3s/);
  });
  it("records a temporary change and watches through the end", async () => {
    const { notes, shots } = await sample((at) => at >= 15 && at < 19 ? off : listed);
    assert.match(notes, /Transfer.*4s/);
    assert.deepEqual(shots, [0, 30000]);
  });
  it("allows a last-second change one minute to clear", async () => {
    const { shots } = await sample((at) => at >= 29 && at < 70 ? off : listed);
    assert.deepEqual(shots, [0, 70000]);
    await assert.rejects(sample((at) => at >= 29 ? off : listed), /Transfer/);
  });
  it("checks the reload independently and retains the first failure", async () => {
    let now = 0;
    let reloads = 0;
    const shots: string[] = [];
    const failed = await watchAndReload({ reload: async () => { reloads++; } },
      async () => checkOwner(reloads ? listed : off, "1.5"),
      { note() {}, shot: async (name) => { shots.push(name); } }, "item",
      { now: () => now, pause: async (ms) => { now += ms; } });
    assert.equal(reloads, 1);
    assert.equal(failed.length, 1);
    assert.match(failed[0]!, /without reloading.*Transfer/);
    assert.match(shots.at(-1)!, /after reloading/);
  });
  it("accepts the exact buyer notice only for a purchase on the matching token without a price or Buy", () => {
    const notice = "You bought this. It can take a few minutes before you can sell or transfer it.";
    for (const view of ["land", "token"] as const) {
      const row = { ...off, view, actions: [], notice };
      const result = checkOwner(row, "off", false, true);
      assert.ok(result.ok);
      assert.ok(result.shown.includes(notice));
      assert.ok(!checkOwner(row, "off").ok);
      assert.ok(!checkOwner(row, "sold").ok);
      for (const changed of [{ price: "1" }, { buy: true }, { ready: false }, { notice: "You bought this." }, { actions: ["Remove from sale"] }])
        assert.ok(!checkOwner({ ...row, ...changed }, "off", false, true).ok);
    }
    assert.ok(checkOwner(off, "off", false, true).ok);
    assert.ok(!checkOwner({ ...off, buy: true }, "off", false, true).ok);
  });
  it("checks prices, actions and a loaded page after selling", () => {
    assert.equal(checkOwner(off, "off").ok, true);
    assert.equal(checkOwner({ ...listed, price: "1.50" }, "1.5").ok, true);
    assert.equal(checkOwner({ ...listed, price: "1.51" }, "1.5").ok, false);
    assert.equal(checkOwner({ ...listed, actions: [...listed.actions, "Transfer"] }, "1.5").ok, false);
    assert.equal(checkOwner({ ...off, actions: [], ready: false }, "sold").ok, false);
    assert.equal(checkOwner({ ...off, actions: [] }, "sold").ok, true);
    assert.equal(checkOwner({ ...listed, view: "manage", actions: ["Selling", "Edit listing", "Transfer"] }, "1.5").ok, true);
    const manage = { ...listed, view: "manage" as const, actions: ["TRANSFER", "Selling", "EDIT LISTING"] };
    assert.ok(checkOwner(manage, "1.5").ok);
    assert.ok(!checkOwner({ ...manage, actions: [...manage.actions, "LIST FOR SALE"] }, "1.5").ok);
    assert.ok(checkOwner({ ...manage, price: "", actions: ["SELL", "LIST FOR SALE"] }, "off").ok);
    assert.equal(checkOwner({ ...listed, view: "land", actions: ["Manage"] }, "1.5").ok, true);
  });
  it("rejects a remaining transfer action or Manage link for the sender", () => {
    assert.equal(checkOwner(off, "sold").ok, false);
    assert.equal(checkOwner({ ...off, view: "land", actions: ["Manage"] }, "sold").ok, false);
    assert.equal(checkOwner({ ...off, view: "land", actions: [] }, "sold").ok, true);
  });
  it("follows each completed action and keeps going on failure", () => {
    for (const [id, count] of Object.entries({
      "01a": 1, "01c": 1, "01f": 1, "02a": 1, "02b": 1, "11a": 1, "25a": 1,
      "20a": 1, "20d": 1, "20e": 1, "20g": 1, "31a": 1, "33c": 1, "43e": 1, "44e": 2,
      "05f": 1, "22a": 1, "22b": 1, "22e": 1, "22f": 2, "24a": 1, "24b": 2, "34b": 1,
      "13a": 1, "13b": 1, "13e": 2, "13f": 1, "14a": 2, "14b": 2, "14c": 1,
      "15a": 2, "15b": 2, "15c": 1, "16a": 1, "16b": 1, "16d": 3, "16h": 1, "17a": 2, "17b": 2, "17c": 1,
      "18a": 2, "18b": 2, "18c": 1, "26a": 1, "26b": 2, "26c": 2,
      "27a": 2, "27b": 2, "28a": 1, "28b": 2, "28c": 2, "30a": 1, "30b": 1, "29a": 1, "29b": 1, "29g": 1, "30d": 2, "44h": 1, "33a": 1, "33e": 3, "43b": 1, "43c": 3, "43d": 2, "44b": 2, "44c": 2, "44d": 2,
    })) {
      const row = CASES.find((c) => c.id === "UC-" + id)!;
      const steps = onPaper(row, !!row.sends).filter((s) => s.name.includes("without reloading"));
      assert.equal(steps.length, count, id);
      assert.ok(steps.every((s) => s.onFailure === "goes on"), id);
    }
  });
});
