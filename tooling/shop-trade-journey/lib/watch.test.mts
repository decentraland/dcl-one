import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CASES } from "./cases.mts";
import { onPaper } from "./scenarios.mts";
import { parseEther } from "viem";
import { SEPOLIA_LAND, SEPOLIA_NAMES, SEPOLIA_RENTALS } from "./contracts.mts";
import { outcome, type RunRecord } from "./report.mts";
import { SEPOLIA } from "./places.mts";
import { rents } from "./stops.mts";
import { emailRentNotice, rentChoices } from "./land.mts";
import { confirmedAt } from "./shop.mts";
import { bidderPage, checkOwner, checkRentPrice, checkRentTerms, justListedForRent, landOffSale, landSalePrice, afterSending, atRentPrice, observe, optionsCome, REMOVAL_MS, rentalPage, renterPage, sighting, soldAgain, watchAndReload, type OwnerView } from "./watch.mts";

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

describe("what the bidder sees after cancelling", () => {
  const token = { contract: SEPOLIA_LAND, tokenId: "5" }, path = "/shop/token/" + SEPOLIA_LAND.toLowerCase() + "/5";
  /** `stays`: which view still has its Cancel until `goneAt`. */
  async function visit(stays: "Cancel bid" | "Cancel", goneAt: number) {
    let now = 0;
    const there = (what: string) => stays === what && now < goneAt;
    const at = (o: { shown?: () => boolean; count?: () => number; button?: () => number; texts?: () => string[] } = {}): Record<string, unknown> => {
      const shown = o.shown ?? (() => !!o.count?.());
      return {
        first() { return this; }, nth() { return at({ texts: o.texts }); }, filter() { return this; }, click: async () => {}, waitFor: async () => {},
        locator: () => at({ texts: o.texts }), getByText: () => at({ shown: () => false }), getAttribute: async () => "true",
        isVisible: async () => shown(), count: async () => o.count?.() ?? Number(shown()), allInnerTexts: async () => o.texts?.() ?? [],
        getByRole: (role: string) => role === "cell" ? at({ texts: () => ["1 MANA"] }) : pressed(role === "button" ? o.button ?? (() => 0) : () => 0),
      };
    };
    const pressed = (count: () => number): Record<string, unknown> => ({ first() { return this; }, or() { return this; }, locator() { return this; }, count: async () => count(), isVisible: async () => count() > 0, click: async () => {} });
    const bid = at({ count: () => Number(there("Cancel bid")), button: () => Number(there("Cancel bid")) });
    const offer = at({ count: () => Number(there("Cancel")), button: () => Number(there("Cancel")), texts: () => ["1 MANA"] });
    const activity = { getByRole: () => at({ shown: () => true }), getByText: () => at({ shown: () => true }), locator: () => offer };
    const page = {
      url: () => "https://shop.example" + path, locator: () => at(), reload: async () => {}, goBack: async () => {},
      getByRole: () => at({ shown: () => true }),
      getByTestId: (id: string) => id === "shop-bid-row" ? bid : id === "shop-empty" ? at({ shown: () => true }) : activity,
    };
    confirmedAt.set(page as never, 0);
    return bidderPage({ name: "B", address: "0x" + "b".repeat(40), page } as never, () => token, null, { now: () => now, pause: async (ms: number) => { now += ms; } })
      .run({ note: () => {}, shot: async () => {} } as never);
  }
  it("takes a Cancel that stays as late in either view, and fails one that never goes away", async () => {
    for (const view of ["Cancel bid", "Cancel"] as const) {
      assert.match(String(await visit(view, 120_000)), /^Late: the page took 1\d\ds to show it$/, view);
      await assert.rejects(visit(view, Infinity), view);
    }
  });
});

describe("what the renter sees", () => {
  const notice = "You are renting this parcel until December 31, 2026.";
  const manage = "MANAGE IN CREATOR HUB";
  const B = "0x" + "b".repeat(40);
  /** `goneAt`: when the leftover control goes away. `price`, `ids`: what the page offers, and the newest listing at each read.
   * `tenants`: who rents it at each read, null before the server knows and undefined when it doesn't answer. */
  async function visit(actions: string[], shown = notice, offered = "", { goneAt = Infinity, price = "1 MANA", ids = ["1"], tenants = [B] as (string | null | undefined)[], notes = [] as string[] } = {}) {
    let now = 0, reads = 0;
    const real = globalThis.fetch;
    globalThis.fetch = async () => {
      const read = reads++, tenant = tenants[Math.min(read, tenants.length - 1)];
      if (tenant === undefined) throw new Error("no answer");
      return Response.json({ data: { results: [{ id: ids[Math.min(read, ids.length - 1)], tenant }] } });
    };
    const token = { contract: SEPOLIA_LAND, tokenId: "5" };
    const link = { first() { return this; }, click: async () => {} };
    const card = {
      filter() { return this; }, first() { return this; }, locator() { return this; },
      count: async () => 1, isVisible: async () => true, getAttribute: async () => null,
      allInnerTexts: async () => ["Rented until Dec 31, 2026 · 1 day · 1 MANA"],
    };
    const box = {
      locator: (selector: string) => ({
        allInnerTexts: async () => selector.startsWith(".shop-landtoken__upper") ? [shown] : actions,
        count: async () => Number(now < goneAt && selector.includes(`[data-testid="${offered}"]`)),
      }),
    };
    const page = {
      url: () => "https://shop.example/shop/token/" + token.contract + "/5",
      evaluate: async () => ["December 31, 2026", "Dec 31, 2026"],
      getByTestId: (id: string) => id === "rented-land" ? card : id === "land-sale-box" ? box : { isVisible: async () => false, locator: () => ({ allInnerTexts: async () => [price] }) },
      locator: () => link, getByRole: () => ({ getByText: () => link }),
      waitForURL: async () => {}, reload: async () => {}, goBack: async () => {},
    };
    const time = { now: () => now, pause: async (ms: number) => { now += ms; } };
    try {
      return await renterPage({ name: "B", address: B, page } as never, () => token, { days: 1, perDay: "1" }, async () => 0, time)
        .run({ note: (text: string) => void notes.push(text), shot: async () => {} } as never);
    } finally {
      globalThis.fetch = real;
    }
  }

  it("recognizes the Creator Hub action in capitals before and after reload", async () => {
    await visit([manage, "MAKE AN OFFER"]);
    await visit(["Manage in Creator Hub"]);
  });
  it("requires the whole Creator Hub action even when another action is present", async () => {
    await assert.rejects(visit(["MAKE AN OFFER"]), /the rented parcel without reloading.*MAKE AN OFFER.*after reloading/);
    await assert.rejects(visit([manage + " NOW"]), /the rented parcel/);
  });
  it("still requires the exact rental date and no Buy, Rent or price", async () => {
    await assert.rejects(visit([manage], notice.replace("31", "30")), /December 30/);
    for (const id of ["land-buy", "land-rent", "land-price", "land-rent-price"]) {
      await assert.rejects(visit([manage], notice, id), /still offered/);
    }
  });
  it("takes a leftover Rent as late, and always tells it", async () => {
    const notes: string[] = [];
    // My items is watched for 30 seconds before the LAND's page opens.
    assert.match(await visit([manage], notice, "land-rent", { goneAt: 120_000, notes }) ?? "", /^Late: the page took 120s/);
    assert.match(notes.join("\n"), /offered “Rent” 3\ds after the confirmation/);
    assert.match(notes.join("\n"), /no longer offered “Rent” \d+s after it was first seen/);
    await assert.rejects(visit([manage], notice, "land-rent"), /still offered/);
  });
  it("fails when the Rent it shows is of another listing, or at another price", async () => {
    await assert.rejects(visit([manage], notice, "land-rent", { goneAt: 40_000, ids: ["1", "2"] }), /another rental listing/);
    await assert.rejects(visit([manage], notice, "land-rent", { goneAt: 40_000, price: "2 MANA" }), /another rental, at “2 MANA”/);
    await assert.rejects(visit([manage], notice, "land-rent", { goneAt: 40_000, price: "11 MANA" }), /another rental, at “11 MANA”/);
  });
  it("waits for a server that doesn't say yet who rents it, and fails when it is somebody else", async () => {
    for (const first of [null, undefined]) {
      assert.match(await visit([manage], notice, "land-rent", { goneAt: 45_000, tenants: [first, B] }) ?? "", /^The page showed it 45s/);
      assert.match(await visit([manage], notice, "land-rent", { goneAt: 120_000, tenants: [first, first, first, B] }) ?? "", /^Late: the page took 120s/);
    }
    await assert.rejects(visit([manage], notice, "land-rent", { tenants: [null] }), /still offered/);
    await assert.rejects(visit([manage], notice, "land-rent", { goneAt: 45_000, tenants: [null, "0x" + "c".repeat(40)] }), /somebody else rents it/);
  });
  it("doesn't take a tenth of the price for the price", () => {
    for (const [shown, right] of [["1 MANA / day", true], ["◈1 MANA", true], ["0.1 MANA", false], ["0,1 MANA", false], ["21 MANA", false], ["1.5 MANA", false]] as const) assert.equal(atRentPrice(shown, "1"), right, shown);
    assert.equal(atRentPrice("0.5 MANA", "0.5"), true);
  });
  it("gives a Buy five seconds to go", async () => {
    await visit([manage], notice, "land-buy", { goneAt: 33_000 });
    await assert.rejects(visit([manage], notice, "land-buy", { goneAt: 60_000 }), /still offers “Buy” 5s after it was first seen/);
  });
});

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
  it("reads the owner's sale price and rental terms from the LAND's notice, each apart from the other", () => {
    const terms = [{ days: 1, perDay: "2" }, { days: 7, perDay: "1" }];
    const rent = "Anyone can rent it for 2 MANA a day until Mar 31, 2027. It can be rented for 1 or 7 days.";
    const both = "Listed for sale and for rent Anyone can buy it for 4,000 MANA until Mar 31, 2027, or rent it for 2 MANA a day until Mar 31, 2027. It can be rented for 1 or 7 days.";
    assert.deepEqual([landSalePrice(both), landSalePrice(rent), landSalePrice("")], ["4,000", "", ""]);
    for (const shown of [rent, both]) assert.ok(checkRentTerms(terms, shown).ok);
    assert.ok(checkRentTerms(terms.slice(0, 1), "Anyone can rent it for 2 MANA a day until Mar 31, 2027. It can be rented for 1 day.").ok);
    assert.ok(!checkRentTerms(terms, rent.replace("2 MANA", "1 MANA")).ok);
    assert.ok(!checkRentTerms(terms, rent.replace("1 or 7", "1 or 30")).ok);
    assert.equal(checkRentTerms(terms, "").shown, "no rent price");
  });
  it("takes the word of a LAND just listed only with its listing's button", () => {
    const said = "Fake Parcel is listed for rent.";
    for (const button of ["EDIT RENT LISTING", "Remove rent listing"]) assert.ok(justListedForRent([said], button).ok);
    for (const button of ["RENT", "List for rent again", ""]) assert.ok(!justListedForRent([said], button).ok);
    assert.ok(!justListedForRent([], "EDIT RENT LISTING").ok);
    assert.ok(!justListedForRent(["The rental listing was removed."], "EDIT RENT LISTING").ok);
  });
  it("has a LAND off sale once Sell is back, not while another notice hides its price", () => {
    const onSale = "Listed for sale Anyone can buy it for 4,000 MANA until Mar 31, 2027.";
    assert.ok(landOffSale("", ["TRANSFER", "SELL", "RENT"]));
    for (const old of ["EDIT SALE LISTING", "REMOVE SALE LISTING"]) assert.ok(!landOffSale("", ["TRANSFER", old, "RENT"]));
    assert.ok(!landOffSale(onSale, ["TRANSFER", "SELL", "RENT"]));
    assert.ok(!landOffSale("", []));
  });
  it("has a rental removed or claimed once Rent is back, not while “was sent” hides a listing that is still open", async () => {
    const token = { contract: SEPOLIA_LAND, tokenId: "5" };
    const visit = async (label: string, expected: "claimed" | null) => {
      let now = 0;
      const none = { isVisible: async () => false, allInnerTexts: async () => [] as string[], first() { return this; } };
      const part = (id: string) => ({
        isVisible: async () => id === "land-owner-actions" || id === "land-rent-out",
        innerText: async () => label, getByTestId: () => none, getByText: () => none,
      });
      const page = {
        url: () => "https://shop.example/shop/token/" + token.contract + "/5",
        // The notice says “Your listing's removal was sent…”, so none carries the terms.
        locator: () => none, getByTestId: part, reload: async () => {},
      };
      const time = { now: () => now, pause: async (ms: number) => { now += ms; } };
      await rentalPage({ name: "A", page } as never, () => token, expected, time).run({ note() {}, shot: async () => {} } as never);
    };
    for (const expected of [null, "claimed"] as const) {
      await visit("RENT", expected);
      for (const old of ["REMOVE RENT LISTING", "EDIT RENT LISTING", "LIST FOR RENT AGAIN"]) await assert.rejects(visit(old, expected), new RegExp(old));
    }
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
    const land = { ...listed, view: "land" as const, actions: ["TRANSFER", "EDIT SALE LISTING", "RENT"] };
    assert.ok(checkOwner(land, "1.5").ok);
    assert.ok(!checkOwner({ ...land, price: "2" }, "1.5").ok);
    assert.ok(!checkOwner({ ...land, actions: ["TRANSFER", "SELL", "RENT"] }, "1.5").ok);
    assert.ok(checkOwner({ ...land, price: "", actions: ["TRANSFER", "SELL", "RENT"] }, "off").ok);
    assert.ok(!checkOwner({ ...land, price: "" }, "off").ok);
    const mail = { ...land, actions: ["REMOVE SALE LISTING", "RENT"] };
    assert.ok(checkOwner(mail, "1.5", true).ok);
    assert.ok(!checkOwner(mail, "1.5").ok);
    assert.ok(!checkOwner(land, "1.5", true).ok);
  });
  it("rejects a remaining owner action for the sender", () => {
    assert.equal(checkOwner(off, "sold").ok, false);
    assert.equal(checkOwner({ ...off, view: "land", actions: ["Transfer"] }, "sold").ok, false);
    assert.equal(checkOwner({ ...off, view: "land", actions: [] }, "sold").ok, true);
  });
  it("follows each completed action and keeps going on failure", () => {
    for (const [id, count] of Object.entries({
      "01a": 1, "01c": 1, "01f": 1, "02a": 1, "02b": 1, "11a": 1, "25a": 1,
      "20a": 1, "20d": 1, "20e": 1, "20g": 1, "31a": 1, "33c": 1, "43e": 1, "44e": 2,
      "05f": 1, "22a": 1, "22b": 2, "22e": 1, "22f": 2, "24a": 1, "24b": 2, "34b": 1,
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

describe("A's NAME after a transfer", () => {
  it("checks A's My items before B's and before returning the NAME, only for a real transfer", () => {
    const row = CASES.find(s => s.id === "UC-33c")!;
    const paid = onPaper(row, true);
    const sender = paid.findIndex(step => step.actor === "A" && step.name.includes("My items"));
    assert.equal(paid[sender - 1]?.stops instanceof Function, true);
    assert.equal(paid[sender]?.onFailure, "goes on");
    assert.ok(paid.findIndex(step => step.name === "B sees it in My items") > sender);
    assert.ok(paid.at(-1)?.always);
    assert.ok(!onPaper(row).some(step => step.actor === "A" && step.name.includes("My items")));
  });

  for (const test of ["empty", "another NAME", "still there", "loading", "briefly back", "stays back", "returns later", "gone at 9s", "gone at 11s"]) {
    it("checks the first view and watches the reload — " + test, async () => {
      const { runInNewContext } = await import("node:vm");
      const { sentName, watchName } = await import("./watch.mts");
      const token = { contract: SEPOLIA_NAMES, tokenId: "7" };
      const path = "/shop/token/" + token.contract + "/7";
      const shelf = "/shop/my-items?section=names";
      const origin = "https://shop.example";
      let url = origin + path + "/transfer", now = 0, reload = -1;
      const visits: string[] = [], notes: string[] = [];
      let mutation!: () => void;
      class Link {
        origin = origin;
        pathname: string;
        constructor(pathname: string) { this.pathname = pathname; }
        querySelectorAll() { return []; }
        getClientRects() { return [1]; }
      }
      const disappears = test === "gone at 9s" ? 9000 : test === "gone at 11s" ? 11_000 : 0;
      const show = () => reload < 0 ? test === "still there" : now - reload < disappears ||
        test === "stays back" || (test === "briefly back" && now - reload < 2000);
      let flash = false;
      const page = {
        url: () => url,
        getByTestId: (id: string) => {
          assert.equal(id, "shop-transfer-done");
          return { getByRole: (_: string, opts: { name: string }) => ({ click: async () => {
            assert.equal(opts.name, "Go to my items");
            visits.push("Names");
            url = origin + shelf;
            mutation();
          } }) };
        },
        evaluateHandle: async (start: typeof watchName, target: string) => {
          const state = runInNewContext("(" + start.toString() + ")", {
            get location() { return new URL(url); },
            HTMLAnchorElement: Link, performance: { now: () => now },
            MutationObserver: class { constructor(f: () => void) { mutation = f; } observe() {} disconnect() {} },
            document: { querySelectorAll(selector: string) {
              if (selector.includes("shop-asset-tile")) {
                if (flash || show()) return [new Link(path.toUpperCase())];
                if (test === "another NAME") return [new Link(path + "0")];
              }
              if (selector.includes("owned-empty") && test !== "loading")
                return [{ innerText: "No NAMEs yet", getClientRects: () => [1] }];
              return [];
            } },
          })(target);
          return { evaluate: async (fn: (value: unknown) => unknown) => fn(state), dispose: async () => {} };
        },
        evaluate: async (fn: () => void, args?: unknown) => {
          if (args) return { ...off, actions: [] };
          runInNewContext("(" + fn.toString() + ")()", { history: { go(n: number) {
            assert.equal(Math.abs(n), 2);
            visits.push(n < 0 ? "token" : "Names");
            url = origin + (n < 0 ? path : shelf);
          } } });
        },
        waitForURL: async (u: string | ((url: URL) => boolean)) => assert.ok(typeof u === "string" ? u === url : u(new URL(url))),
        reload: async () => { reload = now; visits.push("reload Names"); },
        goto: async (next: string) => { url = next; visits.push("fresh token"); },
      };
      const time = { now: () => now, pause: async (ms: number) => { now += ms; } };
      const run = sentName({ page } as never, () => token, time).run({
        note: (note: string) => notes.push(note), shot: async () => {},
        wait: async (label: string, probe: () => Promise<unknown>, limit: number) => {
          const end = now + limit;
          while (now < end) {
            if (await probe()) return;
            if (disappears && reload >= 0 && now - reload === 7000) {
              now = reload + disappears;
              mutation();
              now = reload + 12_000;
            } else now += 1000;
            if (test === "returns later" && reload >= 0 && now - reload === 15_000) {
              flash = true; mutation(); flash = false; mutation();
            }
          }
          throw new Error("Timed out waiting for " + label);
        },
      } as never);
      if (test === "still there") await assert.rejects(run, /still showed/);
      else if (test === "loading") await assert.rejects(run, /Timed out/);
      else if (test === "stays back" || test === "gone at 11s") await assert.rejects(run, /ten seconds/);
      else if (test === "returns later") await assert.rejects(run, /again/);
      else {
        await run;
        assert.ok(now - reload >= 30_000);
        if (test === "gone at 9s") assert.ok(notes.some(n => n.includes("disappeared after 9s")));
        if (test === "briefly back") assert.ok(notes.some(n => n.includes("disappeared after 2s")));
      }
      assert.deepEqual(visits, ["Names", "token", "Names", "reload Names", "fresh token"]);
    });
  }
});

describe("returning to My store after Manage", () => {
  for (const fails of [false, true]) it("changes visibility once each way when Manage " + (fails ? "fails" : "finishes"), async () => {
    const { runInNewContext } = await import("node:vm");
    const { visitTab } = await import("./browser.mts");
    const events: string[] = [], notes: string[] = [];
    const document = Object.create({ hidden: false, visibilityState: "visible" });
    document.dispatchEvent = (e: Event) => {
      assert.equal(e.type, "visibilitychange");
      assert.ok(e.bubbles);
      events.push(document.visibilityState + " " + document.hidden);
    };
    const store = {
      evaluateHandle: async (start: () => unknown) => {
        const handle = runInNewContext("(" + start + ")()", { document, Event });
        return { evaluate: async (fn: (value: unknown) => unknown) => fn(handle), dispose: async () => {} };
      },
      bringToFront: async () => { events.push("front"); },
    };
    const tab = { close: async () => { events.push("closed"); } };
    const work = visitTab(store as never, tab as never, { note: message => notes.push(message) }, async () => {
      assert.equal(document.hidden, true);
      events.push("Manage");
      if (fails) throw new Error("Manage failed");
    });
    if (fails) await assert.rejects(work, /Manage failed/);
    else await work;
    assert.deepEqual(events, ["hidden true", "Manage", "closed", "front", "visible false"]);
    assert.ok(!Object.hasOwn(document, "hidden") && !Object.hasOwn(document, "visibilityState"));
    assert.match(notes.join(" "), /simulat/i);
  });

  it("judges the original store tab by the sale status and records whether the page read again", async () => {
    const { EventEmitter } = await import("node:events");
    const { storeReads } = await import("./creator.mts");
    const origin = "https://shop.invalid";
    const contract = "collection";
    const request = (path = "items", collection = contract, host = origin) => ({
      method: () => "GET", existingResponse: () => ({ ok: () => true }),
      url: () => host + "/shop-api/v3/catalog/" + path + "?contractAddress=" + collection + "&first=1000&listingType=primary",
    });
    for (const again of [false, true]) for (const offSale of [false, true]) {
      let now = 0;
      const page = new EventEmitter();
      const notes: string[] = [];
      const s = { note: (message: string) => notes.push(message), shot: async () => {} };
      const reads = storeReads(page as never, origin, contract, "Hat", () => now);
      page.emit("requestfinished", request());
      now = 1500;
      page.emit("requestfinished", request("shop"));
      const previous = request();
      page.emit("request", previous);
      now = 10_000;
      page.emit("requestfinished", request("items", "different"));
      const at = now = again ? 41_500 : 12_500;
      reads.returned();
      page.emit("requestfinished", previous);
      for (const req of [request("items", "another"), request("items", contract, "https://other.invalid")])
        page.emit("request", req);
      if (again) {
        page.emit("request", request("shop"));
        page.emit("request", request());
      }
      const clock = { now: () => now, pause: async (ms: number) => { now += ms; } };
      const check = reads.check(s, () => observe(async () =>
        ({ ok: offSale, shown: offSale ? "Put on sale" : "On sale for 2 Credits" }), s, "Hat off sale", true, clock));
      const timing = again ? /41[.]5s.*new items read after.*40[.]0s.*new shop read after/ :
        /12[.]5s.*under 30s.*no new items read.*11[.]0s.*no new shop read/;
      if (offSale) await check;
      else await assert.rejects(check, error => {
        assert.match(String(error), /On sale for 2 Credits/);
        assert.match(String(error), timing);
        return true;
      });
      assert.equal(now, at + (offSale ? 30_000 : 60_000));
      assert.match(notes.join(" "), timing);
      assert.equal(page.listenerCount("request") + page.listenerCount("requestfinished"), 0);
    }
  });

  it("says what the server answered after the return, and what one reload shows", async () => {
    const { EventEmitter } = await import("node:events");
    const { storeReads } = await import("./creator.mts");
    let now = 0;
    const page = new EventEmitter(), notes: string[] = [];
    const reads = storeReads(page as never, "https://shop.invalid", "collection", "Hat", () => now);
    const answers = (path: string, data: object[], at: number) => {
      const request = { method: () => "GET", url: () => "https://shop.invalid/shop-api/v3/catalog/" + path + "?contractAddress=collection&listingType=primary",
        existingResponse: () => ({ ok: () => true, status: () => 200, json: async () => ({ data }) }) };
      page.emit("request", request);
      now = at;
      page.emit("requestfinished", request);
    };
    answers("items", [{ name: "Hat", isOnSale: true }], 0);
    now = 1000;
    reads.returned();
    const failure = reads.check({ note: message => void notes.push(message) }, async () => {
      answers("items", [{ name: "Other", isOnSale: false }, { name: "Hat", isOnSale: true }], 1300);
      answers("shop", [{ name: "Hat" }], 1400);
      throw new Error("still on sale");
    }, async () => {
      answers("items", [{ name: "Hat", isOnSale: false }], 62_000);
      answers("shop", [{ name: "Other" }], 62_100);
    });
    await assert.rejects(failure, /still on sale\..*After one reload it is off sale/);
    assert.match(notes.at(-1)!, /items HTTP 200 at 0[.]3s, on sale[.] shop HTTP 200 at 0[.]4s, on sale[.] items HTTP 200 at 61[.]0s, off sale[.] shop HTTP 200 at 61[.]1s, off sale$/);
    assert.equal(notes.join(" ").includes("0.0s, on sale"), false);
  });
});

describe("a listing taken down on Ethereum", () => {
  const token = { contract: SEPOLIA_NAMES, tokenId: "1" };
  const watch = async (goneAt: number, down = (_: number) => false) => {
    let now = 0, reloads = 0, loadedAt = 0;
    const notes: string[] = [];
    const page = { reload: async () => { reloads++; if (down(reloads)) throw new Error("net::ERR_TIMED_OUT"); loadedAt = now; } };
    // The page keeps what it read when it was opened.
    const read = async () => reloads === 0 || loadedAt >= goneAt ? { ok: true, shown: "no sale price" } : { ok: false, shown: "2 MANA" };
    const failures = await watchAndReload(page, read, { note: n => void notes.push(n), shot: async () => {} }, "token", { now: () => now, pause: async ms => void (now += ms) }, afterSending({} as never, token, true, { now: () => now, pause: async () => {} }).options);
    return { failures, notes, reloads };
  };
  it("is given five minutes, and the report says how long it took", async () => {
    const { failures, notes, reloads } = await watch(150_000);
    assert.deepEqual(failures, []);
    assert.ok(reloads > 2);
    assert.ok(notes.some(n => /token after reloading was late: it took 1[2-5]\d/.test(n)), notes.join());
  });
  it("goes on after one of its reloads fails", async () => {
    const { failures, notes } = await watch(100_000, n => n === 3);
    assert.deepEqual(failures, []);
    assert.ok(notes.some(n => /couldn't be opened again/.test(n)));
  });
  it("goes on after the first of them fails, and trusts nothing until one works", async () => {
    const { failures, notes, reloads } = await watch(1_000, n => n === 1);
    assert.deepEqual(failures, []);
    assert.equal(reloads, 2);
    assert.ok(notes.some(n => /token after reloading .*couldn't be opened again for 30/.test(n)), notes.join());
  });
  it("fails when none of them works", async () => {
    const { failures } = await watch(1_000, () => true);
    assert.equal(failures.length, 1);
    assert.match(failures[0]!, /after reloading.*couldn't be opened again/);
  });
  it("fails when it is still there after that", async () => {
    const { failures } = await watch(REMOVAL_MS * 2);
    assert.equal(failures.length, 1);
    assert.match(failures[0]!, /2 MANA/);
  });
  it("doesn't change any other watch", () => {
    assert.deepEqual(afterSending({} as never, token, false).options, {});
    assert.deepEqual(afterSending({} as never, { contract: "0x" + "a".repeat(40), tokenId: "1" }, true).options, {});
  });
});

describe("what the owner can do after a purchase on Ethereum", () => {
  const run = async (states: (at: number) => { buy: boolean; options: boolean; shown: string }, from = 0) => {
    let at = from, reloads = 0;
    const notes: string[] = [];
    const time = { now: () => at, pause: async (ms: number) => { at += ms; } };
    const page = { reload: async () => { reloads++; } };
    let said = "";
    const error = await optionsCome(page, async () => states(at), { note: (n: string) => { notes.push(n); }, shot: async () => undefined } as never, 0, time as never).then((s) => { said = s; return ""; }, (e: Error) => e.message);
    return { error, said, notes, reloads };
  };
  const bought = { buy: false, options: false, shown: "You bought this" }, options = { buy: false, options: true, shown: "Transfer, Resell item" };
  it("waits through the message, opens the page again now and then, and says how late it was", async () => {
    const { error, said, reloads } = await run((at) => (at < 205_000 ? bought : options));
    assert.equal(error, "");
    assert.match(said, /^Late: the page took 205s/);
    assert.equal(reloads, 7);
  });
  it("isn't late within a minute", async () => {
    assert.match((await run((at) => (at < 20_000 ? bought : options))).said, /^The page showed .* in 20s$/);
  });
  it("doesn't call late what was there before the test came to look", async () => {
    assert.match((await run(() => options, 65_000)).said, /^The page already showed .* when the test came to look, 65s after/);
    assert.match((await run((at) => (at < 90_000 ? bought : options), 65_000)).said, /^Late: the page took 90s/);
  });
  it("ends when the page dies while it shows Buy", { timeout: 20_000 }, async () => {
    const { error } = await run((at) => { if (at) throw new Error("the page was closed"); return { ...bought, buy: true, shown: "Buy" }; });
    assert.match(error, /didn't come in 300s/);
  });
  it("fails when they don't come in 5 minutes", async () => {
    assert.match((await run(() => bought)).error, /didn't come in 300s — You bought this/);
  });
  it("lets go of a Buy that is there for an instant as the page loads, and tells it", async () => {
    const { error, notes } = await run((at) => (at < 3_000 ? { ...bought, buy: true } : options));
    assert.equal(error, "");
    assert.match(notes.join("\n"), /no longer offered “Buy” 3s after it was first seen/);
  });
  it("fails when the page would sell the same token again", async () => {
    const { error } = await run((at) => (at < 10_000 ? bought : { ...bought, buy: true, shown: "Buy" }));
    assert.match(error, /still offers “Buy” 5s after it was first seen/);
  });
});

describe("what a purchase's first watch and My items say", () => {
  const shelf = async (section: "names" | "land" | undefined, breaks = "") => {
    const { visitShelf } = await import("./buying-tab.mts");
    let url = new URL("https://shop.example/shop/token/1");
    const pressed: string[] = [], visit = { measure: false, settles: true } as { measure: boolean; settles: boolean; first?: number; unseen?: string };
    const click = (to: string, name: string) => async (options?: { trial?: boolean }) => {
      if (options?.trial) return;
      if (name === breaks) throw new Error(`${name}: Timeout 6000ms exceeded.\nCall log: more`);
      pressed.push(name);
      url = new URL(to, url);
    };
    const link = { first() { return this; }, isVisible: async () => true, click: click("/shop/my-items", "My items") };
    const page = {
      locator: () => link,
      getByRole: (_: string, { name }: { name: RegExp }) => {
        const found = ["Wearables", "Names", "Lands"].find((label) => name.test(label))!;
        return { first() { return this; }, click: click("?section=" + (found === "Lands" ? "land" : found.toLowerCase()), found) };
      },
      waitForURL: async (right: (url: URL) => boolean) => { if (!right(url)) throw new Error("the address didn't change"); },
      // Bought first, then the server's: only in its own section.
      getByTestId: () => ({ evaluateAll: async () => url.searchParams.get("section") === (section ?? null) ? [{ matches: true, bought: visit.first === undefined }] : [] }),
      waitForTimeout: async () => {},
    };
    await visitShelf(page as never, "/shop/token/1", section, visit, { note: () => {}, shot: async () => {} } as never);
    return { pressed, visit };
  };
  it("looks for a NAME among the Names, a LAND among the Lands and a wearable where My items opens", async () => {
    for (const [section, pressed] of [["names", ["My items", "Names"]], ["land", ["My items", "Lands"]], [undefined, ["My items"]]] as const) {
      const seen = await shelf(section);
      assert.deepEqual(seen.pressed, pressed);
      assert.ok(seen.visit.first);
      assert.equal(seen.visit.unseen, undefined);
    }
  });
  it("tells a list that it couldn't open from one without the purchase", async () => {
    assert.equal((await shelf("names", "Names")).visit.unseen, "Names: Timeout 6000ms exceeded.");
  });
  it("gives Buy five seconds to go before it says that it was bought", async () => {
    const view = { view: "token", ready: true, price: "", actions: [] } as OwnerView, notice = "You bought this. It can take a few minutes before you can sell or transfer it.";
    const watch = async (goneAt: number, contract: string) => {
      let now = 0;
      await observe(async () => {
        const seen = now < goneAt ? { ...view, price: "2", buy: true } : { ...view, notice };
        return soldAgain(checkOwner(seen, "off", false, true), seen, { contract, tokenId: "1" });
      }, { note: () => {}, shot: async () => {} }, "token in the buying tab", true, { now: () => now, pause: async (ms) => { now += ms; } });
    };
    await watch(3_000, SEPOLIA_NAMES);
    await assert.rejects(watch(40_000, SEPOLIA_NAMES), /still offers “Buy” 5s after it was first seen/);
    // Polygon keeps its minute.
    await watch(40_000, "0x" + "a".repeat(40));
  });
  it("hears what the server answers about a purchase, which has a watch of its own", () => {
    let hear = (_: { url(): string }) => {};
    const page = { on: (_: string, listener: typeof hear) => void (hear = listener) };
    const late = afterSending(page as never, { contract: SEPOLIA_NAMES, tokenId: "77" }, false, { now: () => 1_000, pause: async () => {} });
    assert.deepEqual(late.options, {});
    hear({ url: () => "https://shop.example/shop-api/v1/nfts?tokenId=77" });
    assert.deepEqual(late.answered(), { at: 1_000, what: "nfts" });
  });
});

describe("which buying tabs are followed until the owner can use the item", () => {
  const followed = async (id: string, chain: number, gas = true) => {
    const { measureRun } = await import("./timing.mts"), { buyingTabs } = await import("./buying-tab.mts");
    const page = {};
    measureRun({ gas, chain: { chain: { id: chain } }, a: {}, b: { page } } as never, { scenario: id } as never, false, false);
    return buyingTabs.get(page as never)?.settles;
  };
  it("follows every purchase with gas on Ethereum", async () => {
    for (const id of ["UC-25c", "UC-29h", "UC-33a", "UC-43b"]) assert.equal(await followed(id, SEPOLIA.chain.id), true, id);
  });
  it("leaves alone the timed purchases, Polygon and the runs that send nothing", async () => {
    assert.equal(await followed("UC-25a", SEPOLIA.chain.id), false);
    assert.equal(await followed("UC-01a", 80002), undefined);
    assert.equal(await followed("UC-33a", SEPOLIA.chain.id, false), undefined);
  });
});

describe("a page after a transaction on Ethereum", () => {
  const watch = async (read: (at: number) => { ok: boolean; shown: string; again?: string; leftover?: string }, confirmed = 0, opens = confirmed) => {
    let now = opens;
    const page = { reload: async () => void (now += 1000) };
    const time = { now: () => now, pause: async (ms: number) => void (now += ms) };
    confirmedAt.set(page as never, confirmed);
    const late = afterSending(page as never, { contract: SEPOLIA_LAND, tokenId: "1" }, true, time);
    const failures = await watchAndReload(page, async () => read(now), { note: () => {}, shot: async () => {} }, "land", time, late.options);
    return { failures, said: late.said(), now };
  };
  const from = (ms: number) => (at: number) => at >= ms ? { ok: true, shown: "Sell" } : { ok: false, shown: "1 MANA" };
  it("always says how long it took from the confirmation, and that it was late only after a minute", async () => {
    assert.deepEqual(await watch(from(20_000), 5_000, 10_000).then(({ failures, said }) => ({ failures, said })), { failures: [], said: "The page showed it 15s after the confirmation" });
    assert.deepEqual(await watch(from(227_600)).then(({ failures, said }) => ({ failures, said })), { failures: [], said: "Late: the page took 228s to show it" });
  });
  it("counts the five minutes from the confirmation, not from when it starts looking", async () => {
    assert.deepEqual((await watch(from(299_000), 0, 100_000)).failures, []);
    assert.match((await watch(from(330_000), 0, 100_000)).failures[0] ?? "", /land without reloading after 20\ds/);
  });
  it("counts what only a reload brings to light as late too", async () => {
    let reloaded = false, now = 0;
    const page = { reload: async () => void (reloaded = true) }, time = { now: () => now, pause: async (ms: number) => void (now += ms) };
    confirmedAt.set(page as never, 0);
    const late = afterSending(page as never, { contract: SEPOLIA_LAND, tokenId: "1" }, true, time);
    const failures = await watchAndReload(page, async () => !reloaded || now >= 200_000 ? { ok: true, shown: "Sell" } : { ok: false, shown: "1 MANA" }, { note: () => {}, shot: async () => {} }, "land", time, late.options);
    assert.deepEqual(failures, []);
    assert.equal(late.said(), "Late: the page took 200s to show it");
  });
  it("isn't late because the test came to a second page later", async () => {
    let now = 0;
    const page = { reload: async () => {} }, time = { now: () => now, pause: async (ms: number) => void (now += ms) };
    confirmedAt.set(page as never, 0);
    const late = afterSending(page as never, { contract: SEPOLIA_LAND, tokenId: "1" }, true, time);
    for (const label of ["My items", "land"]) assert.deepEqual(await watchAndReload(page, async () => ({ ok: true, shown: "" }), { note: () => {}, shot: async () => {} }, label, time, late.options), []);
    assert.ok(now >= 60_000);
    assert.equal(late.said(), "The page showed it 0s after the confirmation");
  });
  it("fails once what may not show at all stays, and gives a page that loads again its five seconds", async () => {
    let now = 0;
    const shots: unknown[] = [], notes: string[] = [], at = { first: () => at } as never;
    const time = { now: () => now, pause: async (ms: number) => void (now += ms) };
    const look = (never: boolean, goneAt: number) => observe(async () => now < goneAt ? { ok: false, shown: "Accept", again: "Accept", at, never } : { ok: true, shown: "no sale price" },
      { note: (text) => void notes.push(text), shot: async (_caption, _settle, wrong) => void shots.push(wrong) }, "land", false, time, 60_000, { since: 0 });
    await assert.rejects(look(true, 1_000), /offers “Accept”, which shouldn't be there any more/);
    assert.ok(now >= 500 && now < 1_000, String(now));
    assert.deepEqual(shots, [at]);
    // The view before it, still drawn for a moment, is told and doesn't fail.
    now = 0, shots.length = notes.length = 0;
    await look(true, 300);
    assert.ok(notes.some((text) => /offered “Accept”/.test(text)) && notes.some((text) => /no longer offered “Accept”/.test(text)));
    assert.deepEqual(shots, [undefined]);
    now = 0;
    await look(false, 2_000);
  });
  it("fails when it still offers the same thing five seconds after it is first seen", async () => {
    const offers = { ok: false, shown: "1 MANA, Accept", again: "Accept" };
    const { failures } = await watch((at) => at < 12_000 ? { ok: false, shown: "1 MANA" } : offers);
    assert.match(failures[0]!, /still offers “Accept” 5s after it was first seen/);
    assert.deepEqual((await watch((at) => at < 4_000 ? offers : { ok: true, shown: "Sell" })).failures, []);
  });
  it("judges what is still offered before it opens the page again", async () => {
    // First seen 28s after the page was opened again, and read slowly: its five seconds end after the next time to reload.
    let now = 0, loaded = 0, reloads = 0;
    const page = { reload: async () => void (loaded = now, reloads++) }, time = { now: () => now, pause: async (ms: number) => void (now += ms) };
    const late = afterSending(page as never, { contract: SEPOLIA_LAND, tokenId: "1" }, true, time);
    const read = async () => {
      if (!reloads) return { ok: true, shown: "Sell" };
      now += 2_600;
      return reloads === 1 && now - loaded >= 28_000 ? { ok: false, shown: "1 MANA, Accept", again: "Accept" } : { ok: reloads > 1, shown: "1 MANA" };
    };
    const failures = await watchAndReload(page, read, { note: () => {}, shot: async () => {} }, "land", time, late.options);
    assert.match(failures[0] ?? "", /still offers “Accept” \S+ after it was first seen/);
  });
  it("fails at once when it offers it again after it had gone, and a blink doesn't start the five seconds again", async () => {
    const offers = { ok: false, shown: "1 MANA, Accept", again: "Accept" }, gone = { ok: true, shown: "Sell" };
    const { failures } = await watch((at) => at < 2_000 || (at >= 3_000 && at < 4_000) ? offers : gone);
    assert.match(failures[0]!, /offers “Accept” again, \ds after it had gone/);
  });
  it("takes a leftover Cancel as late, and fails after five minutes", async () => {
    const stays = { ok: false, shown: "1 matching rows, Cancel bid", leftover: "Cancel bid" }, gone = { ok: true, shown: "0 matching rows, no action" };
    assert.deepEqual(await watch((at) => at < 120_000 ? stays : gone).then(({ failures, said }) => ({ failures, said })), { failures: [], said: "Late: the page took 120s to show it" });
    assert.equal((await watch(() => stays)).failures.length, 2);
  });
  it("never counts a view as right while it offers the same thing again", async () => {
    const { failures } = await watch(() => ({ ok: true, shown: "Sell, Accept", again: "Accept" }));
    assert.equal(failures.length, 2);
  });
  it("says when the server last answered about the token, without an address", () => {
    const told: string[] = [], seen = sighting("land", 0, (text) => void told.push(text), () => ({ at: 1_200, what: "nfts" }));
    seen.see("Buy", 1_000);
    seen.see(undefined, 1_300);
    assert.match(told[1]!, /The server last answered about it \(nfts\) .*after that$/);
  });
  it("fails after five minutes, and gives the page a minute after the reload", async () => {
    const { failures, now } = await watch(from(9e9));
    assert.equal(failures.length, 2);
    assert.ok(now < 370_000, String(now));
  });
});
