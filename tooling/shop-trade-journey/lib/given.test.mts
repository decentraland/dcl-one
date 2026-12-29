import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Person } from "./scenarios.mts";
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
