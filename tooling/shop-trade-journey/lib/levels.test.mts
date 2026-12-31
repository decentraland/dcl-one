import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CASES } from "./cases.mts";
import { ACCOUNTS, accountOf, FLOWS, flowsOf, named, networkOf, pickedBy, picksIn, tierOf, TIERS } from "./levels.mts";

const picked = (line: string) => CASES.filter(pickedBy(picksIn(line.split(" ")).picks)).map((s) => s.id);

describe("the levels and the flows", () => {
  it("have every use case in a flow, and name only ones that exist", () => {
    assert.deepEqual(CASES.filter((s) => !flowsOf(s).length).map((s) => s.id), []);
    const known = new Set(CASES.flatMap((s) => [s.id, s.id.replace(/[a-z]$/, "")]));
    assert.deepEqual([...named.flows, ...named.tiers].filter((id) => !known.has(id)), []);
    assert.deepEqual(named.tiers.filter((id, n) => named.tiers.indexOf(id) !== n), []);
  });
  it("go through the main path of every flow", () => {
    for (const flow of Object.keys(FLOWS)) assert.ok(picked(`--flow ${flow} --tier happy`).length, flow);
  });
  it("have what sends something in the critical one, except what another one there sends the same way", () => {
    assert.deepEqual(CASES.filter((s) => s.sends && tierOf(s) === "full").map((s) => s.id), ["UC-01l", "UC-07c", "UC-19f", "UC-22b", "UC-22f", "UC-28e", "UC-32h"]);
  });
  it("each have the ones before", () => {
    const [smoke, happy, critical, full] = TIERS.map((t) => picked(`--tier ${t}`));
    assert.ok(smoke!.length < 10 && smoke!.every((id) => happy!.includes(id)) && happy!.every((id) => critical!.includes(id)));
    assert.equal(full!.length, CASES.length);
  });
});

describe("a selection", () => {
  it("takes what each option says, and all of them together", () => {
    assert.deepEqual(picked("--flow sell --tier happy --network amoy"), ["UC-13a", "UC-13f", "UC-14a", "UC-14c", "UC-15a", "UC-15c"]);
    assert.deepEqual(picked("--flow=sell --tier=happy --network=amoy --account=email"), ["UC-13f", "UC-14c", "UC-15c"]);
    assert.deepEqual(picked("--flow transfer,rent --account email"), ["UC-20e", "UC-20w", "UC-28d", "UC-28e", "UC-29f", "UC-30c", "UC-31c", "UC-33d", "UC-43i", "UC-44g"]);
    assert.deepEqual(picked("--flow buy --account signed-out"), ["UC-01h", "UC-11d", "UC-25i"]);
  });
  it("leaves the ids and the other options", () => assert.deepEqual(picksIn(["--spend-gas", "--flow", "sell", "UC-01"]), { picks: { flow: ["sell"] }, rest: ["--spend-gas", "UC-01"] }));
  it("refuses what it doesn't know, instead of running more than was asked", () => {
    for (const wrong of ["--flow sells", "--tier", "--tier=", "--network polygon", "--account A", "--flow sell,", "--flow sell --flow buy"]) assert.throws(() => picksIn(wrong.split(" ")), /takes|comes once/, wrong);
  });
  it("tells whose it is, and where", () => {
    const by = new Map(CASES.map((s) => [s.id, `${accountOf(s)} ${networkOf(s)}`]));
    assert.deepEqual(["UC-01a", "UC-01k", "UC-07g", "UC-25j", "UC-29d"].map((id) => by.get(id)), ["wallet amoy", "social amoy", "signed-out amoy", "email sepolia", "signed-out sepolia"]);
    assert.deepEqual(ACCOUNTS.filter((a) => !CASES.some((s) => accountOf(s) === a)), []);
  });
});
