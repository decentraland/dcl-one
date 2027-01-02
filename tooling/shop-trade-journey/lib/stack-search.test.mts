import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LISTED } from "./cases-browse.mts";
import { askLocally, leftOut, listedOnly, localNodes, noActions, onlyReads, publicEthereum } from "./stack-browser.mts";
import { tradePath } from "./stack-intent.mts";
import { relayPath } from "./stack-send.mts";

const sites = "https://127.0.0.1:8008";
const asked = (method: string, body?: unknown) => ({ method: () => method, postData: () => body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body) });
const rpc = (method: unknown) => ({ jsonrpc: "2.0", id: 1, method, params: [] });

test("a search stops on any wallet request or write, and passes only when it saw neither", () => {
  const stopped: string[] = [];
  const guard = () => noActions(sites, error => stopped.push(error.message));
  const clean = guard();
  for (const path of ["/shop/overview", "/shop-api/v3/catalog/suggest?q=Store"]) assert.ok(clean.reads(asked("GET"), new URL(sites + path)));
  for (const path of ["/rpc/amoy", "/rpc/sepolia"]) for (const body of [rpc("eth_call"), [rpc("eth_call"), rpc("eth_getCode")]])
    assert.ok(clean.reads(asked("POST", body), new URL(sites + path)));
  clean.finish();
  assert.deepEqual(stopped, []);
  for (const path of [relayPath, tradePath, "/rpc/polygon", "/shop-api/v1/new-route"]) {
    const writes = guard();
    assert.equal(writes.reads(asked("POST", "{}"), new URL(sites + path)), false);
    assert.throws(() => writes.finish(), /asked for an action/);
  }
  // A raw write on a fork's own route, alone or hidden in a batch of reads.
  for (const path of ["/rpc/amoy", "/rpc/sepolia"]) for (const body of [rpc("eth_sendRawTransaction"), [rpc("eth_call"), rpc("eth_sendRawTransaction")], "{"]) {
    const raw = guard();
    assert.equal(raw.reads(asked("POST", body), new URL(sites + path)), false);
    assert.throws(() => raw.finish(), /asked for an action/);
  }
  const asks = guard();
  assert.throws(() => asks.wallet(), /Wallet request/);
  assert.throws(() => asks.finish(), /asked for an action/);
  assert.equal(stopped.length, 11);
});

test("outside the browser a search reads only the items on sale", async t => {
  const sent: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (...args: unknown[]) => { sent.push(args); return new Response("{}"); });
  const read = listedOnly(sites), url = sites + "/shop-api/v1/items?" + LISTED;
  await read(url, { headers: {} });
  assert.deepEqual(sent, [[url, { headers: {}, redirect: "error" }]]);
  for (const [bad, init] of [[url + "&x"], [sites + "/shop-api/v1/items"], [url.replace("8008", "8009")], [new URL(url)],
    [url, { method: "POST" }], [url, { body: "{}" }]] as [string | URL, RequestInit?][])
    await assert.rejects(read(bad, init), /Unexpected read/);
  assert.equal(sent.length, 1);
});

test("a search passes only when it shows its item and leaves the other one out", () => {
  const collection = "0x" + "1".repeat(40);
  const rows = [{ contractAddress: collection, itemId: "0", name: "Store 1" }, { contractAddress: collection, itemId: "1", name: "Cap" }];
  const [one, two] = rows.map(r => collection + "/" + r.itemId);
  leftOut(collection, rows, ["Store 1"], [one]);
  leftOut(collection, rows.toReversed(), ["Store 1"], [one]);
  for (const [listed, suggested, shown] of [
    [rows, ["Store 1"], []], [rows, ["Store 1"], [one, two]], [rows, ["Store 1"], [two]], [rows, ["Store 1"], [one, one]],
    [rows, [], [one]], [rows, ["Store 1", "Cap"], [one]], [rows, ["Cap"], [one]],
    // With one item, or another collection's, the search would have nothing to leave out.
    [rows.slice(0, 1), ["Store 1"], [one]], [[rows[0], { ...rows[1], contractAddress: "0x" + "2".repeat(40) }], ["Store 1"], [one]],
    [[...rows, rows[1]], ["Store 1"], [one]],
  ] as [typeof rows, string[], string[]][]) assert.throws(() => leftOut(collection, listed, suggested, shown));
});

test("the node that the market pages read on each testnet is answered locally", () => {
  const source = readFileSync(new URL("../../../apps/sites/src/features/shop/market/lib/rpc.ts", import.meta.url), "utf8");
  for (const [chain, local] of [["AMOY", "/rpc/amoy"], ["SEPOLIA", "/rpc/sepolia"]]) {
    const url = new RegExp("\\[CHAIN\\." + chain + "\\]: \"(https:[^\"]+)\"").exec(source)?.[1];
    assert.deepEqual(localNodes.filter(([from]) => from === url), [[url, local]]);
  }
  assert.equal(localNodes.length, 4);
});

test("only a POST to the exact address goes to the local fork, and the report counts it", t => {
  const sent: string[] = [];
  let counted = 0;
  const page = { fetch: (input: RequestInfo | URL) => void sent.push(String(input)), __e2eEthereum: async () => { counted++; } };
  Object.assign(globalThis, { window: page });
  t.after(() => { Reflect.deleteProperty(globalThis, "window"); });
  askLocally({ nodes: localNodes, counted: publicEthereum });
  const ask = page.fetch as unknown as typeof fetch, post = { method: "POST", body: "{}" };
  void ask(publicEthereum, post);
  assert.deepEqual([sent.pop(), counted], ["/rpc/sepolia", 1]);
  const others = [publicEthereum + "/", publicEthereum + "/x", publicEthereum + "?x", publicEthereum + ".example.com", publicEthereum.replace("https://", "https://x."), publicEthereum.replace("https:", "http:"), publicEthereum + ":8443", publicEthereum.replace("sepolia", "holesky"),
    "https://ethereum-rpc.publicnode.com", "https://polygon-bor-rpc.publicnode.com"];
  for (const url of others) void ask(url, post);
  void ask(publicEthereum);
  assert.deepEqual(sent.splice(0), [...others, publicEthereum]);
  // Decentraland's own nodes were answered locally before, and aren't part of this count.
  for (const [url] of localNodes) if (url !== publicEthereum) void ask(url, post);
  assert.deepEqual([sent, counted], [["/rpc/amoy", "/rpc/sepolia", "/rpc/polygon"], 1]);
});

test("a page may only read from the local forks, with the methods of the other nodes", () => {
  const asks = (body: unknown, method = "POST") => onlyReads(asked(method, body)), call = rpc;
  for (const method of ["eth_getCode", "eth_call", "eth_chainId"]) assert.ok(asks(call(method)));
  assert.ok(asks([call("eth_getCode"), call("eth_call")]));
  for (const method of ["eth_sendRawTransaction", "eth_sendTransaction", "eth_sign", "eth_signTypedData_v4", "personal_sign", "wallet_sendCalls",
    "anvil_setBalance", "evm_mine", "debug_traceCall", "", undefined, ["eth_call"]]) {
    assert.equal(asks(call(method)), false);
    assert.equal(asks([call("eth_call"), call(method)]), false);
  }
  for (const body of [[], "", "{", "null"]) assert.equal(asks(body), false);
  assert.equal(asks(call("eth_call"), "GET"), false);
});
