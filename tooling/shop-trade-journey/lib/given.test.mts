import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { maxUint256 } from "viem";
import { polygonAmoy } from "viem/chains";
import { startsWith } from "./case.mts";
import type { Context, Person } from "./scenarios.mts";
import { noGas, offered, onSale } from "./given.mts";

const person = (name: string) => ({ name, wallet: { sent: [] as string[] } });
const context = (gas: boolean) => ({ gas, a: person("A"), b: person("B"), item: {} }) as never;
const token = () => {
  throw new Error("read before there is a token");
};

describe("noGas", () => {
  it("tells of what the wallet sent since then, and not of what came before", async () => {
    const x = person("A");
    const gas = noGas(x as unknown as Person);
    x.wallet.sent.push("0x1");
    gas.from();
    await gas.step.run({} as never);
    x.wallet.sent.push("0x2");
    await assert.rejects(async () => gas.step.run({} as never), /A's wallet sent 1 transactions of its own/);
  });
});

describe("what a case starts from", () => {
  const actors = (gas: boolean) => {
    const c = context(gas) as unknown as Parameters<typeof onSale>[0];
    return [...onSale(c, c.a, token, "1"), ...offered(c, c.b, c.a, token, "1")].map((s) => [s.actor, s.part]);
  };
  it("is staged in a run that sends nothing", () => assert.deepEqual(actors(false), [["Staged", "given"], ["Staged", "given"]]));
  it("is made by its owner in one that sends, after the permission it takes", () => {
    assert.deepEqual(actors(true), [["Chain", "given"], ["A", "given"], ["Chain", "given"], ["B", "given"]]);
  });
});

describe("startsWith, in a run that sends nothing", () => {
  const c = (allowed: bigint) => ({ gas: false, item: {}, chain: { chain: polygonAmoy, readContract: async () => allowed } }) as unknown as Context;
  const starts = (allowed: bigint, on: boolean) => startsWith(c(allowed), person("A") as unknown as Person, { what: "MANA", for: `0x${"1".repeat(40)}` }, on);
  it("goes on where the permission is as the case says, and nowhere else", async () => {
    assert.deepEqual([await starts(maxUint256, true), await starts(0n, false)], ["The permission is on", "The permission is off"]);
    for (const some of [0n, 5n]) await assert.rejects(starts(some, true), /the permission isn't fully on/);
    for (const some of [maxUint256, 5n]) await assert.rejects(starts(some, false), /the permission isn't fully off/);
  });
});
