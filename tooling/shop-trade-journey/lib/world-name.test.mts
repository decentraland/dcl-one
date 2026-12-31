import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES } from "./cases.mts";
import { worldRun } from "./cases-world.mts";
import { SEPOLIA } from "./places.mts";
import { flowsOf, tierOf } from "./levels.mts";
import { onPaper } from "./scenarios.mts";

test("IW-16 pictures the NAME offer without opening checkout", () => {
  const row = CASES.find(s => s.id === "IW-16")!;
  assert.ok(row.inWorld && row.unfilmed && !row.sends && row.on === SEPOLIA);
  assert.deepEqual([flowsOf(row), tierOf(row)], [["world"], "happy"]);
  assert.throws(() => worldRun([row], [row.id], false, false));
  const steps = onPaper(row);
  assert.ok(steps.every(s => !s.asks && !s.stops));
  assert.match(steps.at(-1)!.name, /without pressing/);
});
