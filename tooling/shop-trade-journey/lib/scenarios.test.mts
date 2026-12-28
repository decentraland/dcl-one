import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CASES } from "./cases.mts";
import { onPaper, SCENARIOS, startsBlocked, useCaseOf } from "./scenarios.mts";

for (const [name, list] of [["the journeys", SCENARIOS], ["the use cases", CASES]] as const) describe(`${name}, on paper`, () => {
  it("have a number each", () => assert.equal(new Set(list.map((s) => s.uc)).size, list.length));
  it("say what happens, before they run", () => {
    for (const s of list) assert.deepEqual(useCaseOf(s).planned.some((p) => p.part === "when" || p.part === "then") ? [] : ["nothing happens"], [], s.id);
  });
  it("have no two steps of the same name", () => {
    for (const s of list) assert.equal(new Set(useCaseOf(s).planned.map((p) => p.name)).size, useCaseOf(s).planned.length, s.id);
  });
});

describe("the use cases in a run that sends", () => {
  const sending = CASES.filter((s) => s.sends);
  it("have every step, and no two of the same name", () => {
    for (const s of sending) {
      const real = onPaper(s, true);
      assert.deepEqual(real.filter((x) => x.blocked).map((x) => x.name), [], s.id);
      assert.equal(new Set(real.map((x) => x.name)).size, real.length, s.id);
    }
  });
  it("start, whatever they wait for in one that doesn't", () => {
    const waiting = sending.filter((s) => startsBlocked(s));
    assert.deepEqual(waiting.map((s) => s.id), ["UC-01b", "UC-11e", "UC-12f", "UC-18b", "UC-19c", "UC-21c"]);
    assert.ok(waiting.every((s) => !startsBlocked(s, true)));
  });
  it("stage no listing and no offer", () => {
    for (const s of sending) assert.deepEqual(onPaper(s, true).filter((x) => x.actor === "Staged").map((x) => x.name), [], s.id);
  });
  it("are all the ones with something to send, except an offer on someone else's item and a wallet with no ETH", () => {
    assert.deepEqual(CASES.filter((s) => !s.sends && onPaper(s).some((x) => x.stops)).map((s) => s.id), ["UC-16c", "UC-25f"]);
  });
  it("end with what must be so after it", () => {
    for (const s of sending) assert.ok(onPaper(s, true).some((x) => x.part === "then") || s.id === "UC-21a", s.id);
  });
});

describe("the use cases that wait for something", () => {
  it("say what, and only they have steps that can't run", () => {
    for (const s of CASES) assert.equal(onPaper(s).some((x) => x.blocked), s.blocked !== undefined, s.id);
  });
  it("have a window for each person who acts before the block", () => {
    for (const s of CASES.filter((c) => !startsBlocked(c))) assert.ok(s.roles.a ?? s.roles.b, s.id);
  });
});
