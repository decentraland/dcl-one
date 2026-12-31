import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeEventTopics, erc721Abi } from "viem";
import { SEPOLIA_LAND, SEPOLIA_ESTATES } from "./contracts.mts";
import { freshBuyer, purchaseReceipt, sampleLoads, visitorPage } from "./fresh-visitor.mts";
import { measureMoments, type Clock } from "./moments.mts";
import { visitorTable } from "./report.mts";

test("only the two measured purchases can start the visitor at the right transfer", () => {
  for (const id of ["UC-11b", "UC-25a"]) {
    assert.ok(freshBuyer(id, "buy"));
    assert.ok(!freshBuyer(id, "sell"));
  }
  assert.ok(!freshBuyer("UC-11c", "buy"));
  const token = { contract: SEPOLIA_LAND, tokenId: "7" };
  const log = { address: token.contract, data: "0x", topics: encodeEventTopics({ abi: erc721Abi, eventName: "Transfer",
    args: { from: SEPOLIA_LAND, to: SEPOLIA_ESTATES, tokenId: 7n } }) };
  const r = { status: "0x1", logs: [log] };
  assert.ok(purchaseReceipt(r, token, SEPOLIA_ESTATES));
  assert.ok(!purchaseReceipt(r, token, SEPOLIA_LAND));
  assert.ok(!purchaseReceipt({ ...r, status: "0x0" }, token, SEPOLIA_ESTATES));
  assert.ok(!purchaseReceipt({ ...r, logs: [] }, token, SEPOLIA_ESTATES));
  assert.ok(!purchaseReceipt(r, { ...token, tokenId: "8" }, SEPOLIA_ESTATES));
});

test("signed out means the buyer's owner link and no Buy on a settled page", () => {
  assert.equal(visitorPage(true, true, true).right, false);
  assert.equal(visitorPage(false, false, true).right, false);
  assert.equal(visitorPage(null, false, false).right, false);
  assert.ok(visitorPage(true, false, true).right);
});

test("fresh loads are serial, include page time and preserve the last wrong reading", async () => {
  let now = 1200, active = 0;
  const starts: number[] = [];
  const clock: Clock = { now: () => now, pause: async ms => { now += ms; } };
  const result = await sampleLoads(1000, async () => {
    assert.equal(active++, 0);
    starts.push(now);
    await clock.pause(240);
    active--;
    return { right: starts.length === 3, text: "load " + starts.length };
  }, clock);
  assert.deepEqual(starts, [1200, 6000, 11000]);
  assert.equal(result.fromReceiptMs, 10240);
  assert.equal(result.loads, 3);
  assert.equal(result.lastWrong, "load 2");
  assert.match(visitorTable(result), /about 5 seconds/);
});

test("a slow load is distinct from a settled page showing the previous owner", async () => {
  let now = 0;
  const clock: Clock = { now: () => now, pause: async ms => { now += ms; } };
  const result = await sampleLoads(0, async () => {
    if (!now) throw Object.assign(new Error(), { name: "TimeoutError" });
    return visitorPage(true, false, true);
  }, clock);
  assert.match(result.lastWrong!, /did not finish loading/);
  assert.match(visitorPage(false, true, true).text, /another owner, Buy offered/);
});

test("six minutes without the right answer is only an observation", async () => {
  let now = 0;
  const clock: Clock = { now: () => now, pause: async ms => { now += ms; } };
  const result = await sampleLoads(0, async () => { throw new Error("failed navigation"); }, clock);
  assert.equal(result.loads, 72);
  assert.equal(now, 360000);
  assert.equal(result.fromReceiptMs, null);
  assert.match(visitorTable(result), /not seen in 6 minutes/);
});

test("a change under one second is a live measurement, not a reload", async () => {
  let now = 0;
  const clock: Clock = { now: () => now, pause: async ms => { now += ms; } };
  const [moment] = await measureMoments([{ name: "token", how: "buyer", read: async () => now >= 200 }], () => now > 1500, clock);
  assert.equal(moment!.at, 400);
  assert.equal(moment!.reloaded, false);
});
