import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { encodeFunctionData, erc20Abi, type Hex } from "viem";
import { AMOY_MANA } from "./contracts.mts";
import { add, readsAnswers, type Facts } from "./create.mts";
import { manaAnswer } from "./stage.mts";

describe("what the site says of a collection", () => {
  const none = (): Facts => ({ items: new Map() });
  it("takes its contract, and the number of each item that has one", () => {
    const facts = none();
    add(facts, { data: { contract_address: "0xABCDEF0000000000000000000000000000000001" } });
    add(facts, { data: { results: [{ name: "Hat", blockchain_item_id: "0" }, { name: "Cap", blockchain_item_id: null }] } }, "items");
    assert.equal(facts.contract, "0xabcdef0000000000000000000000000000000001");
    assert.deepEqual([...facts.items], [["Hat", "0"]]);
  });
  it("reads a bare list too", () => {
    const facts = none();
    add(facts, { data: [{ name: "Hat", blockchain_item_id: "3" }] }, "items");
    assert.equal(facts.items.get("Hat"), "3");
  });
  it("keeps what it had when an answer says nothing", () => {
    const facts: Facts = { contract: "0x1", items: new Map([["Hat", "0"]]) };
    for (const body of [null, {}, { data: null }, { data: { contract_address: null } }]) for (const part of ["items", "curation", undefined] as const) add(facts, body, part);
    assert.deepEqual([facts.contract, facts.items.size, facts.review], ["0x1", 1, undefined]);
  });
});

describe("readsAnswers", () => {
  const [ONE, OTHER] = ["1", "2"].map((n) => `${n.repeat(8)}-0000-4000-8000-000000000000`) as [string, string];
  /** A page that gets `answers`, and what they say of each collection. */
  const after = async (...answers: { path: string; data?: unknown; method?: string; ok?: boolean }[]) => {
    let hears!: (r: unknown) => void;
    const of = readsAnswers({ on: (_: string, heard: typeof hears) => void (hears = heard) } as unknown as Page);
    for (const { path, data, method = "GET", ok = true } of answers) hears({ url: () => `https://testnet.example.com/builder-api/v1${path}`, ok: () => ok, request: () => ({ method: () => method }), json: async () => ({ data }) });
    await new Promise((done) => setImmediate(done));
    return of;
  };
  it("keeps each collection's own items, which the list asks for too", async () => {
    const of = await after({ path: `/collections/${ONE}/items`, data: [{ name: "Hat", blockchain_item_id: "0" }] }, { path: `/collections/${OTHER}/items?page=1&limit=4`, data: [{ name: "Cap", blockchain_item_id: "0" }] });
    assert.deepEqual([[...of(ONE).items.keys()], [...of(OTHER).items.keys()]], [["Hat"], ["Cap"]]);
  });
  it("tells that a review was asked for, and that the terms were taken, only once they were", async () => {
    const path = `/collections/${ONE}`;
    const before = (await after({ path: `${path}/curation`, data: null }, { path: `${path}/tos`, method: "POST", ok: false }))(ONE);
    assert.deepEqual([before.review, before.terms], [undefined, undefined]);
    assert.equal((await after({ path: `${path}/tos` }))(ONE).terms, undefined, "asking about them isn't taking them");
    const now = (await after({ path: `${path}/curation`, data: { status: "pending" }, method: "POST" }, { path: `${path}/tos`, method: "POST" }))(ONE);
    assert.deepEqual([now.review, now.terms, now.contract], ["pending", true, undefined]);
  });
});

describe("manaAnswer", () => {
  const [ME, OTHER] = ["0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000002"] as [Hex, Hex];
  const call = (to: string, who: Hex, functionName: "balanceOf" = "balanceOf") => ({ id: 7, method: "eth_call", params: [{ to, data: encodeFunctionData({ abi: erc20Abi, functionName, args: [who] }) }] as [{ to: string; data: string }] });
  it("answers what that wallet holds, and nothing else", () => {
    assert.deepEqual(manaAnswer(call(AMOY_MANA, ME), ME, 5n), { jsonrpc: "2.0", id: 7, result: `0x${"5".padStart(64, "0")}` });
    for (const other of [call(AMOY_MANA, OTHER), call(OTHER, ME), { ...call(AMOY_MANA, ME), method: "eth_getBalance" }, null, {}]) assert.equal(manaAnswer(other, ME, 5n), null);
  });
});
