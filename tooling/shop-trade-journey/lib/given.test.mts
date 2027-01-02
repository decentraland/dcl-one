import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { maxUint256 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { polygonAmoy, sepolia } from "viem/chains";
import { startsWith } from "./case.mts";
import { CASES } from "./cases.mts";
import { SEPOLIA_ESTATES, SEPOLIA_LAND } from "./contracts.mts";
import type { Context, Person } from "./scenarios.mts";
import { COPIES, holds, noGas, offered, onSale } from "./given.mts";
import { AMOY, SEPOLIA } from "./places.mts";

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
    assert.deepEqual(actors(true), [["Chain", "given"], ["A", "given"], ["Chain", "given"], ["B", "given"], ["B", "then"]]);
  });
});

describe("an offer that only the run's windows see", () => {
  const key = generatePrivateKey();
  const windows = () => ["A", "B"].map((name) => ({ name, key, address: privateKeyToAccount(key).address, wallet: { holds: true, reads: [] as unknown[] }, page: { route: async () => {}, unroute: async () => {} } }));
  it("comes with its maker's permission for the MANA on Sepolia, and with the real one on Amoy", async () => {
    const reads = async (at: typeof SEPOLIA, of?: string) => {
      const [a, b] = windows();
      const c = { gas: false, a, b, chain: { chain: at.chain, readContract: async () => 0n } } as unknown as Context;
      await offered(c, c.b, c.a, () => ({ contract: SEPOLIA_LAND, tokenId: "1" }), "1", { pages: { ...COPIES, at, ...(of ? { of } : {}) } })[0]!.run({} as never);
      return [a!.wallet.reads.length, b!.wallet.reads.length];
    };
    assert.deepEqual([await reads(SEPOLIA, SEPOLIA_LAND), await reads(AMOY)], [[1, 1], [0, 0]]);
  });
});

describe("a token that someone holds, in a run that sends nothing", () => {
  const [A, B] = [`0x${"a".repeat(40)}`, `0x${"b".repeat(40)}`];
  const collection = `0x${"1".repeat(40)}`;
  /** `free`: what the Shop shows each to hold. `has`: how many the chain says that A holds. */
  const given = async (t: TestContext, free: Record<string, string>, has: bigint) => {
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const owner = new URL(url).searchParams.get("owner")!;
      return Response.json({ data: free[owner] ? [{ nft: { contractAddress: collection, tokenId: free[owner], owner }, order: null }] : [] });
    });
    const window = (name: string, address: string) => ({ name, address, wallet: { holds: true, reads: [] }, page: { route: async () => {} } });
    const chain = { chain: polygonAmoy, readContract: async ({ functionName, args }: { functionName: string; args: [bigint] }) => (functionName === "balanceOf" ? has : free[A] === String(args[0]) ? A : B) };
    const c = { gas: false, sites: "https://testnet.example.com", item: { contract: collection }, a: window("A", A), b: window("B", B), chain } as unknown as Context;
    let got: unknown;
    const said = await holds(c, c.a, (token) => (got = token)).run({} as never);
    return [said, (got as { tokenId: string }).tokenId];
  };
  it("is its own where it holds one", async (t) => assert.match((await given(t, { [A]: "7", [B]: "8" }, 1n)).join(), /^It is .*,7$/));
  it("is one of the other's where the chain says that it holds none, and the step tells", async (t) => {
    assert.match((await given(t, { [B]: "8" }, 0n)).join(), /^A holds none, so this run's windows see it hold .* which is B's,8$/);
  });
  it("isn't made up for a rental by email while B has no LAND, since A's account may really own the one shown", async () => {
    const asked: unknown[] = [];
    const chain = { chain: sepolia, readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => (asked.push(functionName, ...args), 0n) };
    const step = CASES.find((s) => s.id === "UC-29f")!.steps({ gas: false, a: { address: A }, b: { address: B }, chain } as unknown as Context)[0]!;
    await assert.rejects(step.run({} as never), /B needs a LAND of its own/);
    assert.deepEqual(asked, ["balanceOf", B]);
  });
  it("isn't made up where the Shop hides those it holds", async (t) => {
    await assert.rejects(given(t, { [B]: "8" }, 2n), /the chain says that A holds 2, and the Shop shows none that is free/);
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

describe("an Estate that A holds, in a run that sends", () => {
  const [A, B] = [`0x${"a".repeat(40)}`, `0x${"b".repeat(40)}`];
  /** `has`: each one's Estates, with how many parcels. It gives the one that the use case starts from, and what was sent. */
  const starts = async (t: TestContext, has: Record<string, [string, number][]>) => {
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url.includes("/bids")) return Response.json({ data: { results: [] } });
      const owner = new URL(url).searchParams.get("owner")!;
      return Response.json({ data: (has[owner] ?? []).map(([tokenId, size]) => ({ nft: { tokenId, owner, data: { estate: { size } } }, order: null })) });
    });
    const sent: object[] = [];
    const window = (name: string, address: string) => ({ name, address, wallet: { sent: [], sendOwn: async (tx: object) => void sent.push(tx) } });
    const c = { gas: true, sites: "https://testnet.example.com", item: { contract: "" }, a: window("A", A), b: window("B", B), chain: { chain: sepolia, readContract: async () => A } } as unknown as Context;
    let got: { tokenId: string } | undefined;
    await holds(c, c.a, (token) => (got = token), { contract: SEPOLIA_ESTATES, called: "an Estate" }).run({ note: () => {} } as never);
    return [got?.tokenId, sent];
  };
  it("is its own first one, even with no parcels: nothing is moved before the use case sees that it has none", async (t) => {
    assert.deepEqual(await starts(t, { [A]: [["1", 0]], [B]: [["2", 3]] }), ["1", []]);
    assert.deepEqual(await starts(t, { [A]: [["1", 0], ["3", 2]] }), ["1", []]);
  });
});
