import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEther } from "viem";
import { emailRentalPhase, claimWait } from "./email-cases.mts";
import { deployedCards } from "./new-cards.mts";
import { CASES, localPaidCases } from "./cases.mts";
import { rpcNodes } from "./funding.mts";
import { capAmoy, MAX_GWEI } from "./fees.mts";
import { forecastText, leavesOut, readNow, RELAY_CALLS_A_DAY, tell, type Asked } from "./forecast.mts";
import { whyStop } from "./mode.mts";
import { SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_RENTALS } from "./contracts.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { PREPARE_HATS } from "./creator.mts";
import { costBy, costOf, measured, planOf, relayCalls, SENDS, shortOf, WITH_ESTATES, type Price, type Start, type Wallet } from "./plan.mts";
import type { Scenario } from "./scenarios.mts";

it("plans the one changed Store charge and three bids with cancellation on the local chains", async t => {
  const local = "https://127.0.0.1:4422";
  const nodes = rpcNodes({ E2E_RPC_AMOY: "http://localhost:8545", E2E_RPC_SEPOLIA: "http://localhost:8546" });
  for (const { chain } of Object.values(nodes)) t.mock.method(chain, "request", async ({ method }: { method: string }) =>
    method === "eth_chainId" ? chain.chain.id : "anvil/v1");
  const paid = await localPaidCases(nodes, true, local, local);
  const [acceptance] = planOf(paid.filter(s => s.id === "UC-18n"), both(), TARGET, { Amoy: NOW, Sepolia: NOW });
  assert.equal(acceptance!.sends.length, 1);
  assert.equal(acceptance!.sends[0]!.paidBy, "the relay");
  assert.equal(acceptance!.moves.reduce((n, m) => n + m.mana, 0), 1);
  const rows = paid.filter(s => ["UC-08g", "UC-16c", "UC-43a", "UC-44a"].includes(s.id));
  const [cart, ...offers] = planOf(rows, both(), TARGET, { Amoy: NOW, Sepolia: NOW });
  assert.equal(cart!.moves.reduce((n, m) => n + m.mana, 0), 3);
  assert.equal(cart!.sends.filter(s => s.gas === "relayed: buy two new").length, 1);
  for (const offer of offers.slice(0, 3)) {
    assert.equal(offer.signs.filter(s => /offer of/.test(s.what)).length, 1);
    assert.equal(offer.sends.filter(s => s.gas.includes("cancel")).length, 1);
    assert.equal(offer.moves.length, 0);
  }
});

const wallet = (more: Partial<Wallet> = {}): Wallet => ({ gas: 0.15, mana: 20, tokens: 3, estates: 1, ended: 1, allows: {}, ...more });
const both = (a: Partial<Wallet> = {}, b: Partial<Wallet> = {}): Start => ({ Amoy: { A: wallet(a), B: wallet(b), "the creator": wallet() }, Sepolia: { A: wallet(a), B: wallet(b) } });
const TARGET = { Amoy: { gas: parseEther("0.15"), mana: parseEther("3") }, Sepolia: { gas: parseEther("0.05"), mana: parseEther("3") } };
const casesOf = (ids: string) => ids.split(" ").map((id) => CASES.find((s) => s.id === id)!);
it("plans only missing My store actions and keeps both listings and the permission", () => {
  for (const [enabled, own, discount] of [[false,false,false], [true,false,true], [true,true,false], [true,true,true]] as const) {
    const state = { enabled, own, discount };
    const [setup] = planOf([PREPARE_HATS], both(), TARGET, { Amoy: NOW, Sepolia: NOW }, state);
    assert.deepEqual(setup!.sends.map(s => s.gas), enabled ? [] : ["relayed: open sales"]);
    assert.equal(setup!.signs.filter(s => JSON.stringify(s).includes("A listing")).length, Number(!own) + Number(!discount));
    assert.deepEqual(setup!.cancels, []);
    assert.match(setup!.stays.join(" "), /E2E Hats.*1 Credit.*10 Credits/);
    const cases = casesOf("UC-22b UC-22e UC-24a UC-24b");
    const calls = planOf(cases, both(), TARGET, { Amoy: NOW, Sepolia: NOW }, state).flatMap(r => r.sends);
    assert.deepEqual(calls.filter(s => s.gas === "relayed: cancel" || s.gas === "cancel").map(s => [s.paidBy, !!s.spare]),
      [["the relay", false], ["the creator", true]]);
    assert.equal(calls.filter(s => s.gas === "relayed: open sales" || s.gas === "close sales").length, 0);
    assert.equal(calls.filter(s => s.gas === "cancel").length, 1);
  }
});
it("shows world caps and relay calls without a treasury transfer or permission cleanup", () => {
  for (const id of ["IW-02", "IW-03", "IW-21", "IW-22"]) for (const worldLocal of [false, true]) {
    const mana = id.startsWith("IW-0");
    const rows = planOf([{ ...casesOf(id)[0]!, worldLocal }], both({ gas: 0, mana: 1 }), TARGET, { Amoy: NOW, Sepolia: NOW });
    const calls = rows.flatMap(r => r.sends);
    assert.equal(calls.length, mana && worldLocal ? 2 : 1);
    assert.ok(calls.every(c => c.paidBy === "the relay"));
    assert.match(calls.at(-1)!.does, mana ? /1 MANA/ : /3 Credits/);
    if (!mana) assert.match(rows[0]!.stays.join(" "), /CreditUsed index/);
  }
});
it("plans both NAME transfers, both cancellations and the exact marketplace permission", () => {
  for (const enabled of [false, true]) {
    const rows = plan("UC-33c UC-33e", both({ allows: { sellsNames: enabled } }));
    assert.deepEqual(rows[0]!.sends.map(s => [s.by, s.gas]), [["A", "transfer"], ["B", "transfer"]]);
    assert.deepEqual(rows.slice(1).flatMap(r => r.sends.map(s => s.gas)), enabled ?
      ["cancel", "cancel"] : ["allow items", "cancel", "cancel", "disallow"]);
    assert.deepEqual(rows[1]!.signs.map(s => s.what), ["A public NAME listing at 9000 MANA", "A public NAME listing at 9500 MANA"]);
    assert.match(rows[1]!.stays.join(" "), /A could lose the NAME/);
  }
});
it("prices a public V3 listing, its possible cancellation and the buyer's own payment", () => {
  for (const id of ["UC-33a", "UC-43b", "UC-33f"]) {
    const login = id === "UC-33f";
    const line = plan(id)[0]!;
    const owner = login ? "B" : "A";
    assert.equal(line.signs.length, 1);
    assert.match(line.signs[0]!.what, login ? /9000 MANA/ : /1 MANA/);
    assert.match(line.stays.join(" "), /public.*anyone/i);
    assert.ok(line.sends.some(t => t.by === owner && t.part === "cleanup" && t.gas === "cancel"));
    assert.deepEqual(line.sends.filter(t => t.part === "use case").map(t => [t.by, t.gas]), login ? [] :
      [["B", "allow MANA"], ["B", "take a listing or an offer"]]);
  }
});

it("plans just the three mask actions, including the fee and the final permission, without treasury funding", () => {
  const ids = "UC-43c UC-43d UC-43e";
  assert.deepEqual(casesOf("UC-43b " + ids).map(s => s.sends), ["both", "alone", "both", "alone"]);
  const entries = plan(ids, both({ gas: 0.003, tokens: 0 }, { gas: 0.003, mana: 1 }));
  assert.deepEqual(entries.map(e => e.sends.map(t => [t.by, t.gas])), [
    [["A", "allow items"], ["A", "cancel"], ["A", "cancel"], ["A", "disallow"]],
    [["B", "allow MANA"], ["A", "allow items"], ["A", "take a listing or an offer"], ["A", "disallow"]],
    [["A", "transfer"]],
  ]);
  assert.deepEqual(entries[1]!.moves.map(m => [m.from, m.to, m.mana]), [["B", "A", 0.975], ["B", "the marketplace's fee", 0.025]]);
  assert.deepEqual(entries[0]!.signs.map(s => s.what), ["A listing at 1 MANA", "A listing at 1.5 MANA"]);
  assert.match(entries[1]!.signs[0]!.lets, /30 days from now/);
  assert.ok(entries.slice(1, 3).every(e => e.stays.some(line => line.includes("B keeps"))));
  const approved = plan(ids, both({ allows: { masks: true } }));
  assert.deepEqual(approved.map(e => e.sends.filter(x => x.gas === "disallow").map(x => x.part)), [["setup"], ["setup"], []]);
  assert.match(plan(ids, both({ masks: 1 }))[2]!.cant ?? "", /no free mask/);
  assert.ok(plan(ids, both({}, { allows: { market: "partly" } })).every(e => e.cant && !e.sends.length));
});

const NOW: Price = { gwei: 100, how: "usual" };
const MOST: Price = { gwei: 200, how: "high" };
it("estimates a relayed Credits purchase of two items without marking it as measured", () => {
  const call = "relayed: pay for two with Credits";
  assert.equal(measured(call), false);
  assert.equal(costOf(call, { gwei: 70, how: "usual" }), 0.06251);
  assert.equal(costOf(call, { gwei: 70, how: "high" }), 0.07);
});
const plan = (ids: string, start = both(), price = NOW) => planOf(casesOf(ids), start, TARGET, { Amoy: price, Sepolia: { gwei: 0, how: "usual" } });
const sent = (ids: string, start?: Start) => plan(ids, start).flatMap((e) => e.sends.map((t) => `${e.id} ${t.part}: ${t.by}, ${t.gas}${t.spare ? " (spare)" : ""}`));

describe("the plan", () => {
  it("explains why the two owner actions cannot run on Sepolia", async () => {
    for (const s of casesOf("UC-43g UC-43i"))
      assert.match(await leavesOut(s, {} as Asked) ?? "", /only allows wearable collections on mainnet/);
  });
  it("plans the one-day rentals separately from the later claim", async () => {
    const rental = casesOf("UC-30c")[0]!;
    const start = plan("UC-30c")[0]!;
    assert.equal(start.moves.filter(m => m.from === "B").reduce((n, m) => n + m.mana, 0), 1);
    assert.ok(start.stays.some(line => line.includes("24 hours")));
    const claim = emailRentalPhase(rental, "claim");
    const end = planOf([claim], both({ gas: 0 }, { gas: 0 }), TARGET, { Amoy: NOW, Sepolia: NOW })[0]!;
    assert.deepEqual(end.sends.map(s => [s.by, s.gas]), [["email account", "claim"]]);
    assert.deepEqual(end.moves, []);
    assert.deepEqual(end.signs, []);
    assert.ok(!claim.roles.b);
    for (const phase of [undefined, "", "other"]) assert.ok(emailRentalPhase(rental, phase).pending);
    assert.ok(claimWait(100n, 99n));
    assert.ok(claimWait(100n, 100n));
    assert.equal(claimWait(100n, 101n), null);
    const pay = plan("UC-29f")[0]!;
    assert.deepEqual(pay.sends.filter(x => x.by === "email account").map(s => s.gas), ["allow MANA", "rent"]);
    assert.equal(pay.moves.find(m => m.from === "email account")?.mana, 1);
    assert.match(pay.stays.join(" "), /takes down its rental listing if the LAND wasn't rented.*keeps B's permission/);
    const partly = plan("UC-27d", both({}, { allows: { market: "partly" } }))[0]!;
    assert.ok(/only partly lets the marketplace/.test(partly.cant!) && !partly.sends.length);
    assert.match(plan("UC-27d")[0]!.stays.join(" "), /cancels its offer if it wasn't accepted.*keeps B's permission to spend any amount/);
  });
  it("counts one purchase and the exact permission left after restoring an offer", () => {
    for (const id of ["UC-27e", "UC-25j"]) {
      const entry = plan(id)[0]!;
      assert.equal(entry.moves.filter(m => m.from === "email account").reduce((n, m) => n + m.mana, 0), 1);
      assert.equal(entry.sends.filter(t => t.gas === "take a LAND's listing or offer").length, 1);
      assert.ok(entry.stays.some(line => line.includes(id === "UC-27e" ? "1 MANA" : "0 MANA")));
    }
  });
  it("says what a paid LAND purchase by email needs and leaves behind", () => {
    const [entry, ...rest] = plan("UC-25j", both());
    assert.deepEqual(rest, []);
    assert.deepEqual(entry!.sends.map(t => [t.by, t.gas]), [["B", "allow items"], ["email account", "allow MANA"], ["email account", "take a LAND's listing or offer"]]);
    assert.match(entry!.stays.join(" "), /B cancels its listing if the LAND wasn't bought.*keeps B's permission/);
  });
  it("gives a passive recipient with zero gas no funds or calls in UC-31c", () => {
    const rows = plan("UC-31c", both({}, { gas: 0, mana: 0, tokens: 0 }));
    assert.deepEqual(rows.flatMap(r => r.sends.map(t => [t.by, t.gas])), [["email account", "transfer a LAND"]]);
  });
  it("keeps the email account separate from the funded wallets", () => {
    const trips = plan("UC-43h UC-27c", both({ gas: 0, mana: 0, tokens: 0 }, { gas: 0, mana: 0, tokens: 0 }));
    for (const row of trips) {
      assert.deepEqual(row.sends.map(t => [t.by, t.gas]), [["email account", "allow MANA"], ["email account", "cancel"]]);
      assert.equal(row.signs[0]?.by, "email account");
      assert.equal(row.moves.length, 0);
    }
  });
  it("knows what each use case with something to send does, and no other", () => {
    assert.deepEqual(Object.keys(SENDS).sort(), CASES.filter((s) => s.sends).map((s) => s.id).sort());
    for (const id of Object.keys(SENDS)) assert.ok(plan(id)[0]!.sends.length || plan(id)[0]!.notCounted, id);
  });
  it("sets a permission only when it isn't so, and puts it back at the end", () => {
    assert.deepEqual(sent("UC-01c UC-01d"), ["UC-01c setup: A, allow MANA", "UC-01c use case: A, relayed: buy new", "UC-01d use case: A, buy new", "end, Amoy cleanup: A, disallow"]);
    assert.deepEqual(sent("UC-01c", both({ allows: { store: true } })), ["UC-01c use case: A, relayed: buy new"]);
    // One that uses up what it allowed leaves nothing to put back.
    assert.deepEqual(sent("UC-29a", both({ allows: { holds: true } })), ["UC-29a use case: B, allow MANA", "UC-29a use case: B, rent"]);
    // A day after a batch that put it back, renting the LAND out again needs it once more.
    assert.deepEqual([sent("UC-30b"), sent("UC-30b", both({ allows: { holds: true } }))], [["UC-30b setup: A, allow items", "UC-30b cleanup: A, take a rental down", "end, Sepolia cleanup: A, disallow"], ["UC-30b cleanup: A, take a rental down"]]);
  });
  it("doesn't turn off again what a use case turned off", () => {
    assert.deepEqual(sent("UC-21g", both()), ["UC-21g setup: A, allow MANA", "UC-21g use case: A, disallow"]);
    assert.deepEqual(sent("UC-21g", both({ allows: { market: true } })), ["UC-21g use case: A, disallow", "end, Sepolia cleanup: A, allow MANA"]);
  });
  it("counts what MANA allowed up to an amount takes to set, and to put back", () => {
    const market = (allows: "partly" | boolean) => sent("UC-27a", both({}, { allows: { market: allows } })).filter((t) => t.includes(": B, ") && /allow/.test(t));
    // Sepolia's MANA takes another amount only from none.
    assert.deepEqual(market(false), ["UC-27a setup: B, allow MANA", "end, Sepolia cleanup: B, disallow"]);
    assert.deepEqual(market("partly"), ["UC-27a setup: B, disallow", "UC-27a setup: B, allow MANA", "end, Sepolia cleanup: B, disallow", "end, Sepolia cleanup: B, allow MANA"]);
    assert.deepEqual(market(true), []);
    assert.deepEqual(sent("UC-18a", both({ allows: { items: true } }, { allows: { market: "partly" } })).filter((t) => /: B, (dis)?allow/.test(t)), ["UC-18a setup: B, allow MANA", "end, Amoy cleanup: B, allow MANA"]);
  });
  it("cancels what nobody took, and not what somebody did", () => {
    const start = both({ allows: { items: true } }, { allows: { market: true } });
    assert.deepEqual(plan("UC-13b UC-11b UC-15a UC-19a", start).map((e) => e.cancels), [["A cancels its listing"], [], [], ["B cancels its offer", "A cancels its listing"]]);
  });
  it("gives a wallet with no token one of the other's, and tops up what it lacks", () => {
    assert.deepEqual(sent("UC-20a", both({ tokens: 0 })), ["UC-20a setup: B, transfer", "UC-20a use case: A, relayed: transfer"]);
    assert.deepEqual(sent("UC-20a", both({ gas: 0.07, mana: 1 })), ["UC-20a top-up: the treasury, send POL", "UC-20a top-up: the treasury, send MANA", "UC-20a use case: A, relayed: transfer"]);
  });
  it("tops up to what the use case says that it needs", () => {
    const [sale] = casesOf("UC-20a");
    const [entry] = planOf([{ ...sale!, needs: () => ({ a: parseEther("25"), b: 0n }) }], both(), { ...TARGET, Amoy: { gas: TARGET.Amoy.gas, mana: parseEther("30") } }, { Amoy: NOW, Sepolia: NOW });
    assert.deepEqual(entry!.moves, [{ from: "the treasury", to: "A", mana: 10 }]);
  });
  it("counts what a wallet got, bought or paid before", () => {
    const allows = { store: true };
    assert.deepEqual(sent("UC-01c UC-01d UC-01e", both({ gas: 0.1, mana: 2, allows })).filter((t) => t.includes("top-up")), ["UC-01d top-up: the treasury, send MANA", "UC-01e top-up: the treasury, send POL"]);
    assert.deepEqual(sent("UC-01c UC-20a", both({ tokens: 0, allows })), ["UC-01c use case: A, relayed: buy new", "UC-20a use case: A, relayed: transfer"]);
  });
  it("follows the MANA, with the marketplace's fee", () => {
    const [entry] = plan("UC-18a", both({ allows: { items: true } }, { allows: { market: true } }));
    assert.deepEqual(entry!.sends.filter(s => s.part === "use case").map(s => s.paidBy), ["the relay"]);
    assert.deepEqual(entry!.moves, [{ from: "B", to: "A", mana: 0.975 }, { from: "B", to: "the marketplace's fee and the creator's", mana: 0.025 }]);
  });
  it("leaves the wallets it was given as they were", () => {
    const start = both();
    plan("UC-01a UC-11b UC-20a", start);
    assert.deepEqual(start, both());
  });
  it("adds each payer's gas, and counts what may not be needed only at most", () => {
    const entries = plan("UC-01a UC-01b");
    const [by, most] = [costBy(entries, NOW), costBy(entries, MOST)];
    assert.deepEqual([by.get("the relay")!.transactions, by.get("B")!.transactions, relayCalls(entries, "B"), relayCalls(entries, "A")], [4, 2, 4, 0]);
    // B turns the permission off before the second, and at the end the run does.
    assert.equal(by.get("B")!.cost.toFixed(4), "0.0060");
    assert.equal(most.get("B")!.cost.toFixed(4), "0.1040");
    assert.deepEqual([by.get("B")!.transactions, most.get("B")!.transactions], [2, 3]);
  });
  it("says what can't be done, instead of planning it", () => {
    const [entry] = plan("UC-20a", both({ tokens: 0 }, { tokens: 0 }));
    assert.match(entry!.cant!, /A needs a token, and neither wallet has one/);
    assert.deepEqual(entry!.sends, []);
  });
  it("touches no permission when there is no token to use it with", () => {
    const none = both({ tokens: 0 }, { tokens: 0 });
    for (const id of ["UC-11a", "UC-12a", "UC-13a", "UC-26a"]) assert.deepEqual([sent(id, none), !!plan(id, none)[0]!.cant], [[], true], id);
    // The one that the other wallet gives comes before the permission too.
    assert.deepEqual(sent("UC-13b", both({ tokens: 0 })).slice(0, 2), ["UC-13b setup: B, transfer", "UC-13b setup: A, allow items"]);
  });
  it("claims a rented LAND back once, and rents out again only one that is left", () => {
    const cant = (ended: number) => plan("UC-30a UC-30b", both({ ended })).slice(0, 2).map((e) => !!e.cant);
    assert.deepEqual([cant(0), cant(1), cant(2)], [[true, true], [false, true], [false, false]]);
    assert.deepEqual(sent("UC-30a UC-30b"), ["UC-30a use case: A, claim"]);
    // The one that was claimed can be used again.
    assert.deepEqual(sent("UC-30a UC-31a", both({ tokens: 0 }, { tokens: 0 })), ["UC-30a use case: A, claim", "UC-31a use case: A, transfer a LAND"]);
  });
  it("counts the Estate that the other wallet has to give, and starts nothing when neither has one", () => {
    const estates = (a: number, b: number) => both({ estates: a }, { estates: b });
    for (const id of ["UC-44b", "UC-44c", "UC-44d", "UC-44e", "UC-44h"]) {
      const own = sent(id, estates(1, 0));
      assert.deepEqual(sent(id, estates(0, 1)), [`${id} setup: B, transfer a LAND`, ...own], id);
      assert.deepEqual([sent(id, estates(0, 0)), !!plan(id, estates(0, 0))[0]!.cant], [[], true], id);
    }
    // It comes back in UC-44e, and is B's after UC-25b.
    assert.equal(sent("UC-44e UC-44d", estates(1, 0)).filter((t) => t.includes("setup")).length, 0);
    assert.equal(sent("UC-25b UC-44d", estates(1, 0)).filter((t) => t.includes("setup")).length, 1);
  });
  it("counts the 100 MANA of a new NAME, and the permission for exactly that", () => {
    assert.deepEqual(sent("UC-32h", both()), ["UC-32h use case: A, allow MANA", "UC-32h use case: A, register a NAME"]);
    assert.deepEqual(plan("UC-32h", both())[0]!.moves, plan("UC-32a", both())[0]!.moves);
    assert.deepEqual(sent("UC-32a", both()), ["UC-32a use case: A, allow MANA", "UC-32a use case: A, register a NAME"]);
    assert.deepEqual(plan("UC-32a", both())[0]!.moves.map((m) => [m.from, m.mana]), [["A", 100]]);
  });
  it("budgets a new rental and claim of the same parcel, leaving earlier expired rentals alone", () => {
    const start = both({ tokens: 1, ended: 0 }, { tokens: 0 });
    const [claim, transfer] = plan("UC-30d UC-31a", start);
    assert.deepEqual(claim!.sends.filter((s) => s.part === "use case").map((s) => [s.by, s.gas]), [
      ["B", "allow MANA"], ["B", "rent"], ["A", "claim"],
    ]);
    assert.deepEqual(claim!.stays, []);
    assert.deepEqual(claim!.moves.map((m) => [m.from, m.mana]), [["B", 1]]);
    assert.equal(transfer!.cant, undefined);
    assert.ok(plan("UC-30d", both({ tokens: 0, ended: 1 }, { tokens: 0 }))[0]!.cant);
  });
  it("takes down what is left of a LAND that was on sale and for rent", () => {
    const left = (id: string) => plan(id, both({ ended: 1 }))[0]!.sends.filter((t) => t.part === "cleanup").map((t) => t.does);
    assert.deepEqual([left("UC-29g"), left("UC-29h"), left("UC-30d")], [["Cancels its listing"], ["Cancels its rental listing"], ["Cancels its listing"]]);
  });
  it("counts what the third wallet pays to send the token back", () => {
    const [e] = plan("UC-19e", both());
    assert.deepEqual(e!.sends.filter((t) => t.by === "C").map((t) => [t.paidBy, t.gas]), [["C", "transfer"]]);
  });
  it("reads who has an Estate for all that starts from one, and for nothing else", () => {
    const unread = both({ estates: undefined }, { estates: undefined });
    for (const { id } of CASES.filter((s) => s.sends)) assert.equal(/an Estate/.test(plan(id, unread)[0]!.cant ?? ""), WITH_ESTATES.includes(id), id);
  });
  it("turns the Rentals contract off for Estates first, and leaves it as it was, whatever it is for LANDs", () => {
    const does = (allows: Wallet["allows"]) => plan("UC-44d", both({ allows })).flatMap((e) => e.sends.map((t) => `${e.id.split(",")[0]} ${t.part}: ${t.does}`));
    const own = ["UC-44d use case: Lets the Rentals contract hold its Estates", "UC-44d use case: Takes its rental listing down"];
    for (const holds of [true, false]) {
      assert.deepEqual(does({ holds, holdsEstates: true }), ["UC-44d setup: Stops letting the Rentals contract hold its Estates", ...own]);
      assert.deepEqual(does({ holds }), [...own, "end cleanup: Stops letting the Rentals contract hold its Estates, as before"]);
    }
    assert.ok(sent("UC-28a", both({ allows: { holdsEstates: true } })).every((t) => !t.includes("setup")));
    assert.match(plan("UC-44d")[0]!.signs[0]!.lets, /that Estate .*30 days/);
  });
  it("starts nothing, and tops nobody up, for what waits for a LAND that no other frees", () => {
    const poor = both({ gas: 0, mana: 0, tokens: 0, ended: 0 }, { gas: 0, mana: 0, tokens: 0 });
    for (const id of ["UC-31a", "UC-30b"]) assert.deepEqual([sent(id, poor), !!plan(id, poor)[0]!.cant, plan(id, poor)[0]!.moves], [[], true, []], id);
    // The next one still needs all of it.
    const rented = both({ gas: 0, mana: 0, tokens: 0 }, { gas: 0, mana: 0, tokens: 0 });
    const [alone, after] = [plan("UC-30b", rented)[0]!, plan("UC-31a UC-30b", rented)[1]!];
    assert.deepEqual([after.sends, after.moves], [alone.sends, alone.moves]);
    assert.deepEqual(["A", "B"].map((x) => alone.sends.some((t) => t.gives?.to === x)), [true, true]);
  });
  it("leaves out what waits, but not for what one before it may free", async () => {
    const none = { origin: "https://shop.example", wallets: { A: "0xa", B: "0xb" } } as unknown as Asked;
    const [freed] = casesOf("UC-31a") as [Scenario];
    const asks = (more: Partial<Scenario>) => leavesOut({ ...freed, pending: async (_, { gas }) => (gas ? "a LAND" : null), ...more }, none);
    assert.deepEqual([await asks({}), await asks({ mayBeFreed: undefined })], [null, "a LAND"]);
    assert.deepEqual([await asks({ sends: undefined, blocked: "an Estate" }), await asks({ sends: undefined }), await asks({ mayBeFreed: undefined, pending: undefined })], ["it waits for an Estate", "it sends nothing", null]);
  });
  it("counts an emote of another collection as nothing to sell later", () =>
    assert.deepEqual(sent("UC-01l UC-20a", both({ tokens: 0, allows: { store: true } })).at(-2), "UC-20a setup: B, transfer"));
  it("turns off a permission before a smaller one, on Sepolia", () => {
    const market = (on: boolean) => sent("UC-25c", both({ allows: { items: true } }, { allows: { market: on } })).filter((t) => t.includes("B, disallow")).length;
    assert.deepEqual([market(true), market(false)], [2, 1]);
  });
  it("turns off every other permission, and puts them back", () => {
    const allows = { store: true, market: true, items: true };
    assert.deepEqual(sent("UC-21a", both({ allows, others: 2 })).filter((t) => /A, (dis)?allow/.test(t)).length, 2 + 2 + 3);
    assert.deepEqual(sent("UC-21a", both({ allows })).filter((t) => /A, (dis)?allow/.test(t)).length, 3);
  });
});

describe("who runs short", () => {
  const holds = (gas: number, mana = 100) => ({ gas, mana, keeps: 0.1 });
  const entries = plan("UC-01c UC-01e UC-20a", both({ mana: 1, gas: 0.02, allows: { store: true } }));
  it("is nobody while they all hold enough", () => assert.deepEqual(shortOf(entries, NOW, { "the relay": holds(1), "the treasury": holds(1), A: holds(0.02) }), []));
  it("is the first one that goes under what it must keep, with what it lacks for all of it", () => {
    const [first, second, ...more] = shortOf(entries, NOW, { "the relay": holds(0.15), "the treasury": holds(1, 1) });
    // The relay pays 0.038 twice, and the transfer on top: 0.094 in all, with 0.05 to spend.
    assert.deepEqual([second!.who, second!.at, second!.gas.toFixed(3), more.length], ["the relay", "UC-01e", "0.044", 0]);
    assert.deepEqual([first!.who, first!.at, first!.gas, first!.mana], ["the treasury", "UC-01c", 0, 3]);
  });
  it("counts what the treasury gives as spent", () => {
    // It brings A from 0.02 to 0.15, and keeps 0.1.
    const [treasury] = shortOf(entries, NOW, { "the treasury": holds(0.2) });
    assert.deepEqual([treasury!.who, treasury!.at, treasury!.gas > 0.03 && treasury!.gas < 0.05], ["the treasury", "UC-01c", true]);
  });
});

describe("what a plan says", () => {
  const read = { gwei: 110, maxGwei: 90, maxGas: 0.07, maxBatchGas: 0.05, target: TARGET.Amoy, holds: { "the relay": { gas: 2, mana: 0, keeps: 0.1 }, "the treasury": null } };
  const { entries, block } = tell(casesOf("UC-01a UC-01c UC-20a"), both(), AMOY, read);
  it("plans the creator's actual top-ups and gas separately from the usual A", () => {
    const start = both();
    start.Amoy["the creator"] = wallet({ gas: 0.02, mana: 1 });
    const cases = casesOf("UC-22a UC-22b UC-20a");
    const { entries, block } = tell(cases, start, AMOY, { ...read, gwei: 50, holds: {
      ...read.holds, "the treasury": { gas: 1, mana: 4, keeps: 0.05 }, "the creator": { gas: 0.02, mana: 1, keeps: 0 },
    } });
    const payments = entries.flatMap(e => e.sends.filter(t => t.part === "top-up"));
    assert.deepEqual(payments.map(t => t.gives), [{ to: "the creator", gas: 0.13 }, { to: "the creator", mana: 2 }]);
    assert.deepEqual(payments.map(t => t.now), [0.00105, 0.00243]);
    assert.ok(payments.every(t => t.paidBy === "the treasury"));
    assert.equal(block.payers["the treasury"]!.transactions, 2);
    assert.equal(block.short.now.length, 0);
    const at = { Amoy: { maxGas: 5, maxBatchGas: 5 } } as Parameters<typeof forecastText>[1]["at"];
    const text = forecastText({ at: "", site: "", entries, blocks: [block], skipped: [] }, { at });
    assert.match(text, /top-up.*the treasury.*the creator.*0.13 POL.*0.00105 POL/);
    assert.match(text, /top-up.*the treasury.*the creator.*2 test MANA.*0.00243 POL/);
    assert.doesNotMatch(text, /gives A and B/);
    const poorA = both({ gas: 0, mana: 0 });
    const mixed = plan("UC-22a UC-20a", poorA);
    assert.ok(!mixed[0]!.sends.some(t => t.gives));
    assert.deepEqual(mixed[1]!.sends.filter(t => t.gives).map(t => t.gives!.to), ["A", "A"]);
  });
  it("announces top-ups that only become necessary at higher gas prices", () => {
    const start = both();
    start.Amoy["the creator"] = wallet({ gas: 0.08 });
    const { entries, block } = tell(casesOf("UC-05f UC-22f"), start, AMOY, { ...read, gwei: 50 });
    assert.ok(!entries.some(e => e.sends.some(t => t.gives)));
    const at = { Amoy: { maxGas: 5, maxBatchGas: 5 } } as Parameters<typeof forecastText>[1]["at"];
    const text = forecastText({ at: "", site: "", entries, blocks: [block], skipped: [] }, { at });
    assert.match(text, /top-ups at 90 gwei.*the treasury.*the creator 0.07648 POL.*0.00189 POL/);
    assert.match(text, /top-ups at most.*the creator 0.079 POL.*0.00189 POL/);
  });
  it("charges creator cleanup before deciding the next top-up and counts B only once", () => {
    const start = both({}, { gas: 0, mana: 0 });
    start.Amoy["the creator"] = wallet({ gas: 0.076 });
    const [first, second] = plan("UC-22a UC-22f", start, { gwei: 50, how: "usual" });
    assert.deepEqual(first!.sends.filter(t => t.gives).map(t => t.gives!.to), ["B", "B"]);
    assert.deepEqual(second!.sends.filter(t => t.gives).map(t => t.gives!.to), ["the creator"]);
    assert.ok(!planOf([PREPARE_HATS], start, TARGET, { Amoy: NOW, Sepolia: NOW },
      { enabled: true, own: true, discount: true })[0]!.sends.length);
  });
  it("budgets the six purchases together before any of them sends", () => {
    const ids = "UC-01p UC-07o IW-02 IW-03 IW-21 IW-22";
    const cases = deployedCards(casesOf(ids), ids.split(" "));
    const { entries, block } = tell([...cases], both({ mana: 3.95 }), AMOY, read);
    assert.equal(entries.length, 6);
    assert.ok(entries.every(e => e.sends.length === 1 && e.sends[0]!.paidBy === "the relay"));
    assert.deepEqual(entries.flatMap(e => e.moves.map(m => m.mana)), [1, 2, 1, 1]);
    const at = { Amoy: { maxGas: 5, maxBatchGas: 5 } } as Parameters<typeof forecastText>[1]["at"];
    const text = forecastText({ at: "", site: "", entries, blocks: [block], skipped: [] }, { at });
    assert.match(text, /A needs 5 MANA and holds 3.95 MANA.*short by 1.05 MANA/);
    assert.equal(tell([...cases], both({ mana: 5 }), AMOY, read).block.purchase?.short, 0);
  });
  it("adds up the same for its cases and for who pays", () => {
    for (const key of ["now", "atLimit", "most"] as const) {
      const [cases, payers] = [entries, Object.values(block.payers)].map((l) => l.reduce((n, x) => n + x[key], 0));
      assert.deepEqual([cases!.toFixed(9), payers!.toFixed(9)], [block.total[key].toFixed(9), block.total[key].toFixed(9)], key);
    }
    assert.ok(block.total.atLimit < block.total.now && block.total.atLimit < block.total.most);
    assert.equal(entries.flatMap((e) => e.sends).reduce((n, t) => n + (t.spare ? 0 : t.now), 0).toFixed(9), block.total.now.toFixed(9));
  });
  it("says where it would stop, and why it wouldn't start", () => {
    // At the limit the first spends 0.042 and the second 0.034. At 110 gwei, and at most, the first alone goes over 0.05.
    assert.deepEqual(block.stopsBefore, { now: "UC-01c", atLimit: "UC-20a", most: "UC-01c" });
    assert.deepEqual(block.overOwn, ["UC-01a"]);
    assert.match(block.wontStart!, /110\.0 gwei, over the limit of 90 gwei/);
    assert.deepEqual([block.relayCalls, block.short, block.payers["the relay"]!.holds], [{ A: 2, B: 2 }, { now: [], atLimit: [], most: [] }, { gas: 2, mana: 0 }]);
  });
  it("goes on at exactly the limit, as a run does", () => {
    const [first] = entries;
    const stops = (maxBatchGas: number) => tell(casesOf("UC-01a UC-01c UC-20a"), both(), AMOY, { ...read, maxBatchGas }).block.stopsBefore.atLimit;
    assert.deepEqual([stops(first!.atLimit), stops(first!.atLimit * 0.999)], ["UC-20a", "UC-01c"]);
    const whole = (limit: number) => whyStop(first!.atLimit, limit, null, "POL");
    assert.deepEqual([whole(first!.atLimit), typeof whole(first!.atLimit * 0.999)], [null, "string"]);
  });
  it("names the case where the relay would take no more calls from a wallet", () => {
    assert.deepEqual(block.relayStops, { A: null, B: null });
    // UC-20a makes one of A's calls each time, so the 31st is the first one refused.
    const times = (n: number) => tell(Array.from({ length: n }, () => casesOf("UC-20a")).flat(), both(), AMOY, read).block;
    assert.deepEqual([times(RELAY_CALLS_A_DAY), times(RELAY_CALLS_A_DAY + 1)].map((b) => [b.relayCalls!.A, b.relayStops!.A]), [[30, null], [31, "UC-20a"]]);
  });
  it("starts nothing on Amoy with too little in the relay, even if it pays for none of these", () => {
    const wont = (gas: number | null, gwei = 80) => tell(casesOf("UC-16b UC-20d"), both({}, { allows: { market: true } }), AMOY, { ...read, gwei, holds: { "the relay": gas === null ? null : { gas, mana: 0, keeps: 0.1 } } }).block;
    assert.deepEqual([wont(0.05).payers["the relay"], wont(0.05).short.now], [undefined, []]);
    assert.match(wont(0.05).wontStart!, /the relay has 0\.050 POL left/);
    assert.deepEqual([wont(0.1).wontStart, wont(null).wontStart], [null, null]);
    assert.match(wont(0.05, 110).wontStart!, /over the limit of 90 gwei/);
  });
  it("prints who pays gas to allow, buy and cancel a public V3 listing", () => {
    const at = { Sepolia: { maxGas: 5, maxBatchGas: 5 } } as Parameters<typeof forecastText>[1]["at"];
    for (const id of ["UC-33a", "UC-43b", "UC-33f"]) {
      const told = tell(casesOf(id), both(), SEPOLIA, { ...read, gwei: 1, holds: {} });
      const words = forecastText({ at: "", site: "", entries: told.entries, blocks: [told.block], skipped: [] }, { at });
      assert.match(words, /public.*[Aa]nyone/);
      assert.match(words, /Cancels the .* listing if still open .*gas .* ETH now/);
      assert.match(words, /V3 .*listing.*no gas/i);
      if (id !== "UC-33f") assert.match(words, /B: Buys A's .* for 1 MANA .*gas .* ETH now/);
    }
  });
  it("says what it doesn't count, in its case and in the total", () => {
    const at = { Sepolia: { maxGas: 5, maxBatchGas: 5 } } as Parameters<typeof forecastText>[1]["at"];
    const told = tell(casesOf("UC-25b UC-31a"), both(), SEPOLIA, { ...read, gwei: 1, holds: {} });
    const words = forecastText({ at: "", site: "", entries: told.entries, blocks: [told.block], skipped: [] }, { at });
    assert.match(words, /NOT COUNTED: B buys an Estate/);
    assert.match(words, /In all, without UC-25b, with gas at/);
    assert.doesNotMatch(words, /would stop there/);
  });
  it("names who runs short at today's price only when it would start at it", () => {
    const at = { Amoy: { maxGas: 5, maxBatchGas: 5 } } as Parameters<typeof forecastText>[1]["at"];
    // Enough for 90 gwei and not for 110, with what the relay must keep.
    const relay = { gas: 0.1 + block.payers["the relay"]!.atLimit + 0.001, mana: 0, keeps: 0.1 };
    const says = (maxGwei: number) => {
      const told = tell(casesOf("UC-01a UC-01c UC-20a"), both(), AMOY, { ...read, maxGwei, holds: { "the relay": relay } });
      return /(\S+(?: \d+ gwei| most)?), runs short first: the relay/.exec(forecastText({ at: "", site: "", entries: told.entries, blocks: [told.block], skipped: [] }, { at }))?.[1];
    };
    assert.deepEqual([says(120), says(90)], ["Now", "At most"]);
  });
});

it("a plan goes by each testnet's own limit", async (t) => {
  // One rental that is over, and one that isn't.
  const results = [1, 30].map((rentedDays) => ({ contractAddress: SEPOLIA_LAND, tokenId: "7", rentedDays, startedAt: Date.now() - 2 * 86_400_000 }));
  t.mock.method(globalThis, "fetch", async (url: string | URL) => Response.json({ data: String(url).includes("rentals-listings") ? { results } : [] }));
  t.after(() => capAmoy(MAX_GWEI));
  capAmoy(130);
  const chain = (id: number) => ({ chain: { id }, getBalance: async () => 0n, readContract: async () => 0n, getBlock: async () => ({ baseFeePerGas: 0n }), estimateMaxPriorityFeePerGas: async () => 0n }) as never;
  const at = (id: number, target: (typeof TARGET)["Amoy"]) => ({ chain: chain(id), target, maxGas: 1, maxBatchGas: 1 });
  const [who, contract] = [`0x${"aa".repeat(20)}`, `0x${"bb".repeat(20)}`] as const;
  const asked: Asked = { origin: "https://testnet.example.com", item: { contract, itemId: "0" } as Asked["item"], wallets: { A: who, B: who, "the treasury": who, "the relay": null }, at: { Amoy: at(80002, TARGET.Amoy), Sepolia: at(11155111, TARGET.Sepolia) } };
  const maker = AMOY.marketplace;
  const low = parseEther("0.075") - 1n;
  const live = { ...chain(AMOY.chain.id) as object, getBalance: async ({ address }: { address: string }) =>
    address === maker ? low : parseEther("1") };
  const creatorRun = { ...asked, third: maker, at: { ...asked.at, Amoy: { ...asked.at.Amoy, chain: live as never } } };
  const cases = casesOf("UC-22a");
  const { start, read } = await readNow(creatorRun, AMOY, cases);
  assert.ok(read.holds["the creator"]);
  const told = tell(cases, start, AMOY, read);
  assert.match(told.entries[0]!.sends[0]!.does, /the creator.*0.075000000000000001 POL/);
  assert.doesNotThrow(() => JSON.stringify(told));
  assert.deepEqual([(await readNow(asked, AMOY, [])).read.maxGwei, (await readNow(asked, SEPOLIA, [])).read.maxGwei], [130, 10]);
  assert.deepEqual([(await readNow(asked, SEPOLIA, [])).start.Sepolia.A.ended, (await readNow(asked, AMOY, [])).start.Amoy.A.ended], [1, 0]);
});

it("a plan asks the Shop for Estates only when a use case starts from one", async (t) => {
  let estates = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL) => {
    if (!String(url).toLowerCase().includes(SEPOLIA_ESTATES)) return Response.json({ data: String(url).includes("rentals-listings") ? { results: [] } : [] });
    estates++;
    return new Response(null, { status: 503 });
  });
  // The Rentals contract may hold the Estates, and not the LANDs.
  const readContract = async ({ address, functionName, args }: { address: string; functionName: string; args: string[] }) => (functionName === "isApprovedForAll" ? address === SEPOLIA_ESTATES && args[1] === SEPOLIA_RENTALS : 0n);
  const chain = { chain: { id: 11155111 }, getBalance: async () => 0n, readContract, getBlock: async () => ({ baseFeePerGas: 0n }), estimateMaxPriorityFeePerGas: async () => 0n } as never;
  const who = `0x${"aa".repeat(20)}` as const;
  const asked = { origin: "https://testnet.example.com", item: { contract: who, itemId: "0" }, wallets: { A: who, B: who, "the treasury": who, "the relay": null }, at: { Sepolia: { chain, target: TARGET.Sepolia, maxGas: 1, maxBatchGas: 1 } } } as unknown as Asked;
  const { A } = (await readNow(asked, SEPOLIA, casesOf("UC-31a"))).start.Sepolia;
  assert.deepEqual([estates, "estates" in A, A.allows.holds, A.allows.holdsEstates, A.others], [0, false, false, true, 0]);
  await assert.rejects(readNow(asked, SEPOLIA, casesOf("UC-31a UC-44e")), /the Shop doesn't say/);
  assert.ok(estates > 0);
});
