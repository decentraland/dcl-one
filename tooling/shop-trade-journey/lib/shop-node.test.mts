import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { polygonAmoy, sepolia } from "viem/chains";
import { startsWith } from "./case.mts";
import { SEPOLIA_MASKS } from "./contracts.mts";
import { SEPOLIA } from "./places.mts";
import type { Context, Person } from "./scenarios.mts";
import { seenByShop } from "./shop-node.mts";

type Chain = Context["chain"];
const at = (chain: unknown, url = "https://rpc.example.org/sepolia") => ({ chain, transport: { url } }) as unknown as Chain;
const quick = { node: at(sepolia), everyMs: 1, limitMs: 60 };
/** Answers in turn, and the last one from then on. */
const answers = (...list: (boolean | Error)[]) => {
  let n = 0;
  const read = async () => {
    const said = list[Math.min(n++, list.length - 1)]!;
    if (said instanceof Error) throw said;
    return said;
  };
  return { read, asked: () => n };
};

describe("what the page's own node shows of a setup", () => {
  it("waits for a node that is behind", async () => {
    const node = answers(false, false, true);
    await seenByShop(at(sepolia), "it", node.read, quick);
    assert.equal(node.asked(), 7);
  });
  it("starts again when a node that is behind, or a failed read, comes in between", async () => {
    const node = answers(true, true, false, true, new Error("busy"), true);
    // Long enough for a busy computer: it ends as soon as the node agrees.
    await seenByShop(at(sepolia), "it", node.read, { ...quick, limitMs: 5_000 });
    assert.equal(node.asked(), 10);
  });
  it("stops the case when the node never shows it", async () => {
    await assert.rejects(seenByShop(at(sepolia), "A's permission", answers(false).read, quick), /the Shop's own node for Sepolia doesn't show A's permission yet/);
  });
  it("asks no public node for Amoy, nor for a chain on this computer", async () => {
    const node = answers(false);
    await seenByShop(at(polygonAmoy), "it", node.read, quick);
    await seenByShop(at(sepolia, "http://127.0.0.1:8545"), "it", node.read);
    assert.equal(node.asked(), 0);
  });
  it("isn't asked about a permission that was already as the case needs it", async () => {
    const chain = { ...at(sepolia), readContract: async () => true } as unknown as Chain;
    const said = await startsWith({ gas: true, chain } as Context, { name: "A" } as Person, { what: "items", for: SEPOLIA.marketplace, of: SEPOLIA_MASKS }, true);
    assert.equal(said, "The permission is on");
  });
});
