import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES, localPaidCases } from "./cases.mts";
import { rpcNodes } from "./funding.mts";
import { onPaper } from "./scenarios.mts";
import { worldRun } from "./cases-world.mts";
import { batchMana } from "./world-limits.mts";
import { deployedCards, releaseLine, shelfState, storeSelection, watchShelf } from "./new-cards.mts";

test("two copies of the same item are distinct token cards, including after reload", () => {
  const a = { path: "a", bought: true }, b = { path: "b", bought: true };
  const expected = ["a", "b"];
  assert.ok(shelfState([a, { ...b, bought: false }], expected, undefined));
  assert.throws(() => shelfState([a, a, b], expected, undefined));
  assert.throws(() => shelfState([a, b], ["a"], undefined));
  assert.ok(shelfState([a, b], expected, true));
  assert.ok(shelfState([b, a], expected, true));
  assert.ok(!shelfState([a], expected, true));
  assert.ok(!shelfState([a, b], expected, false));
  assert.ok(shelfState([a, b].map(row => ({ ...row, bought: false })), expected, false));
  assert.throws(() => shelfState([a, a], expected, true));
  assert.throws(() => shelfState([a, b, { path: "other", bought: true }], expected, true));
  assert.throws(() => shelfState([a, b], ["a", "a"], true));
});

test("each fresh snapshot case requires an explicit local selection and releases after the last reload", async t => {
  const site = "https://127.0.0.1:4123";
  const nodes = rpcNodes({ E2E_RPC_AMOY: "http://127.0.0.1:8545", E2E_RPC_SEPOLIA: "http://127.0.0.1:8546" });
  for (const { chain } of Object.values(nodes)) t.mock.method(chain, "request", async ({ method }: { method: string }) =>
    method === "eth_chainId" ? chain.chain.id : "anvil/v1.0");
  for (const id of ["UC-01p", "UC-07o", "UC-01q"]) {
    assert.equal(releaseLine(id), "E2E_RELEASE_AMOY " + id);
    for (const cases of [CASES, await localPaidCases(nodes, true, site, site), await localPaidCases(nodes, false, site, site, id)]) {
      const row = cases.find(s => s.id === id)!;
      assert.ok(row.localOnly && row.pending && !row.sends);
    }
    const rows = await localPaidCases(nodes, true, site, site, id);
    const paid = rows.find(s => s.id === id)!;
    assert.equal(paid.sends, "alone");
    const steps = onPaper(paid, true);
    const count = id === "UC-01q" ? 2 : 1;
    assert.equal(steps.filter(s => s.asks).length, count);
    assert.equal(steps.filter(s => /reloads/.test(s.name)).length, count);
    assert.match(steps.at(-1)!.name, /server/);
  }
  assert.throws(() => releaseLine("UC-01a"));
});

test("a redraw or a returning badge can recover within the minute, with a timed note for each", () => {
  const notes: string[] = [];
  const a = { path: "a", bought: false }, b = { path: "b", bought: false };
  const sample = watchShelf(["a", "b"], note => notes.push(note));
  sample([a, b], 0);
  sample([{ ...b, bought: true }], 1000);
  sample([a, { ...b, bought: true }], 3000);
  sample([a, b], 4500);
  sample([a, b], 60000, true);
  assert.ok(notes.some(note => /missing.*1000 ms.*2000 ms/.test(note)));
  assert.ok(notes.some(note => /Just bought.*1000 ms.*3500 ms/.test(note)));
  for (const rows of [[a], [a, { ...b, bought: true }]]) {
    const read = watchShelf(["a", "b"], () => {});
    read(rows, 59000);
    assert.throws(() => read(rows, 60000, true), /still/);
  }
  assert.throws(() => sample([a, a], 2000), /two cards/);
  assert.throws(() => sample([a, { path: "other", bought: true }], 2000), /different token/);
});

test("only the named paid purchases can share a deployed batch", () => {
  const ids = ["UC-01p", "UC-07o", "IW-02", "IW-03", "IW-21", "IW-22"];
  assert.equal(batchMana(ids), 5);
  for (const other of ["UC-01q", "all", "IW-11", "UC-01p", "UC-01c"]) assert.equal(batchMana([...ids, other]), undefined);
  const selected = deployedCards(CASES, ids).filter(s => ids.includes(s.id)).sort((a,b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  worldRun(selected, ids, false, false);
  assert.throws(() => worldRun(selected, ids, true, false, true));
  assert.throws(() => worldRun(selected, ids, false, true));
  for (const row of selected.slice(0, 2)) {
    assert.ok(row.sends && !row.pending && !row.localOnly);
    const steps = onPaper(row, true);
    assert.equal(steps.filter(s => s.asks).length, 1);
    assert.equal(steps.filter(s => /reloads/.test(s.name)).length, 2);
    assert.match(steps.at(-2)!.name, /minute/);
  }
  assert.equal(deployedCards(CASES, ["UC-01q"]), CASES);
});

test("prefer fresh Store items and allow another copy identified by the mint", () => {
  assert.deepEqual(storeSelection(["0","0","1","2"], ["0"], 2), ["1","2"]);
  assert.deepEqual(storeSelection(["0","1"], ["0","1"], 2), ["0","1"]);
  assert.throws(() => storeSelection(["0","0"], [], 2));
});
