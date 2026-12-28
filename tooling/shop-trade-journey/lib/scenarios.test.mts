import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CASES } from "./cases.mts";
import { SCENARIOS, startsBlocked, useCaseOf } from "./scenarios.mts";

for (const [name, list] of [["the journeys", SCENARIOS], ["the use cases", CASES]] as const) describe(`${name}, on paper`, () => {
  it("have a number each", () => assert.equal(new Set(list.map((s) => s.uc)).size, list.length));
  it("say what happens, before they run", () => {
    for (const s of list) assert.deepEqual(useCaseOf(s).planned.some((p) => p.part === "when" || p.part === "then") ? [] : ["nothing happens"], [], s.id);
  });
  it("have no two steps of the same name", () => {
    for (const s of list) assert.equal(new Set(useCaseOf(s).planned.map((p) => p.name)).size, useCaseOf(s).planned.length, s.id);
  });
});

describe("the use cases that wait for something", () => {
  it("say what, and only they have steps that can't run", () => {
    for (const s of CASES) assert.equal(s.steps({ a: { name: "A" }, b: { name: "B" }, price: "1", item: {} } as never).some((x) => x.blocked), s.blocked !== undefined, s.id);
  });
  it("have a window for each person who acts before the block", () => {
    for (const s of CASES.filter((c) => !startsBlocked(c))) assert.ok(s.roles.a ?? s.roles.b, s.id);
  });
});
