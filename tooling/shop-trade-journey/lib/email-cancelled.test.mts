import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionResult, encodeFunctionData, encodeFunctionResult, toHex, type Hex } from "viem";
import { polygonAmoy } from "viem/chains";
import { CASES } from "./cases.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { flowsOf, tierOf } from "./levels.mts";
import type { Route } from "playwright-core";
import { onPaper, type Context } from "./scenarios.mts";
import { aggregate, cancelledCall, cancellation, guardEmailCancellation, emailRead, emailResult, ended } from "./email-cancelled.mts";

test("UC-02i is held only on the deployed site and explains both staged reads", async () => {
  const rows = CASES.filter(s => s.id === "UC-02i");
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.ok(row.email && !row.sends && row.unfilmed);
  assert.deepEqual([flowsOf(row), tierOf(row)], [["buy", "credits"], "critical"]);
  const plan = onPaper(row);
  assert.ok(plan.every(s => !s.asks && !s.stops));
  assert.match(plan.map(s => s.name).join(" "), /100 Credits.*only this window.*real listing stays open/i);
  const who = { gas: false, a: AMOY.mana, b: SEPOLIA.mana, third: AMOY.marketplace };
  assert.ok(await row.pending!("https://127.0.0.1:8123", who));
  assert.ok(await row.pending!("https://shop.example", { ...who, gas: true }));
});

test("changes one cancellation answer for the chosen listing, preserving all other real reads", () => {
  const key = toHex(1, { size: 32 });
  const call = (id: Hex, target: string = AMOY.marketplace) => ({ target: target as Hex, callData: cancelledCall(id) });
  const request = (calls: ReturnType<typeof call>[]) => ({ method: "eth_call", params: [{ to: polygonAmoy.contracts.multicall3.address,
    data: encodeFunctionData({ abi: aggregate, functionName: "tryAggregate", args: [false, calls] }) }, "latest"] });
  const req = request([call(toHex(2, { size: 32 })), call(key)]);
  assert.equal(cancellation(req, key), 1);
  assert.equal(cancellation(request([call(key, AMOY.mana)]), key), -1);
  assert.equal(cancellation(request([call(key), call(key)]), key), -1);
  assert.equal(cancellation({ ...req, method: "eth_sendRawTransaction" }, key), -1);
  assert.equal(cancellation({ ...req, params: [{ ...req.params[0] as object, to: AMOY.mana }] }, key), -1);
  const result = (v: number) => ({ success: true, returnData: toHex(v, { size: 32 }) });
  const encode = (v: number) => encodeFunctionResult({ abi: aggregate, functionName: "tryAggregate", result: [result(4), result(v)] });
  assert.deepEqual(decodeFunctionResult({ abi: aggregate, functionName: "tryAggregate", data: ended(encode(0), 1) }), [result(4), result(1)]);
  assert.throws(() => ended(encode(1), 1));
  assert.throws(() => ended(encode(0), 2));
});

const peer = "https://peer.decentraland.zone/content/entities/active";

test("UC-02i accepts only bounded pointer lookups at the exact peer URL", () => {
  const valid = { pointers: ["urn:example:item"] };
  const may = (url: string, body: unknown = valid, method = "POST") => emailRead(new URL(url), "https://shop.example", method, body);
  assert.ok(may(peer));
  assert.ok(may(peer, { pointers: Array(100).fill("a") }));
  assert.ok(may("https://shop.example/content/entities/active"));
  for (const other of [peer.replace("peer.", "other."), peer.replace("https:", "http:"), peer.replace(".zone", ".zone:8443"),
    peer + "?", peer + "?next=read", peer + "#extra", peer + "/", peer.replace("active", "deploy")])
    assert.equal(may(other), false);
  for (const method of ["GET", "HEAD", "PUT", "DELETE", "PATCH"]) assert.equal(may(peer, valid, method), false);
  for (const body of [null, [], [valid], {}, { ...valid, extra: true }, { ...valid, method: "eth_sendRawTransaction" },
    { pointers: "item" }, { pointers: [] }, { pointers: ["item", 1] }, { pointers: [""] },
    { pointers: Array(101).fill("a") }, { pointers: ["a".repeat(513)] }])
    assert.equal(may(peer, body), false);
});

test("only reads may leave, including in an RPC batch", () => {
  const site = "https://shop.example";
  const may = (path: string, body: unknown = {}, method = "POST") => emailRead(new URL(path, site), site, method, body);
  const rpc = (method: string) => ({ id: 2, method, jsonrpc: "2.0", params: [] });
  assert.ok(may("/rpc/amoy", rpc("eth_call")));
  assert.ok(may("/shop-api/v1/purchase-offers", { lines: [] }));
  for (const path of ["/internal/thirdweb-sign", "/shop-api/v1/transactions", "/shop-api/v1/trades",
    "/shop-api/v1/credit-authorizations/batch", "/credits/credits/authorize", "https://other.example/shop-api/v1/purchase-offers"])
    assert.equal(may(path, { lines: [] }), false);
  for (const verb of ["eth_sendRawTransaction", "eth_sendTransaction", "eth_signTypedData_v4", "personal_sign"])
    assert.equal(may("/rpc/amoy", [rpc("eth_call"), rpc(verb)]), false);
});

test("the context aborts holds, signing and payment without ever forwarding them", async () => {
  const sites = "https://shop.example";
  let handler!: (route: Route) => Promise<void>;
  const frame = {};
  const context = { routeWebSocket() {}, route(_: string, run: typeof handler) { handler = run; } };
  const page = { url: () => sites + "/shop", mainFrame: () => frame };
  const cut: string[] = [];
  const c = { sites, a: { address: AMOY.mana, page, context, cut, wallet: { holds: true, wanted: [], sent: [] }, relayed: [] } } as unknown as Context;
  const key = toHex(4, { size: 32 });
  const first: string[] = [], second: string[] = [];
  const { state, check } = await guardEmailCancellation(c, key, text => first.push(text));
  let forwarded = 0, aborted = 0;
  let received: unknown;
  const call = (path: string, method: string, body: unknown, answer?: unknown) => handler({
    request: () => ({ method: () => method, frame: () => frame, resourceType: () => "fetch", url: () => new URL(path, sites).href, postDataJSON: () => body }),
    abort: async () => { aborted++; }, fallback: () => { forwarded++; },
    fetch: ({ maxRedirects }: { maxRedirects: number }) => {
      assert.equal(maxRedirects, 0);
      forwarded++;
      return { status: () => 200, ok: () => true, json: () => structuredClone(answer) };
    },
    fulfill: ({ json }: { json: unknown }) => { received = json; },
  } as unknown as Route);
  await call("/shop-api/v1/users/" + AMOY.mana + "/credits", "GET", null, { usd: { balanceCents: 0 } });
  assert.deepEqual(received, { usd: { balanceCents: 1000 } });
  const data = encodeFunctionData({ abi: aggregate, functionName: "tryAggregate", args: [false, [{ target: AMOY.marketplace, callData: cancelledCall(key) }]] });
  const read = { method: "eth_call", params: [{ to: polygonAmoy.contracts.multicall3.address, data }, "latest"], jsonrpc: "2.0", id: 8 };
  const answer = { id: 8, result: encodeFunctionResult({ abi: aggregate, functionName: "tryAggregate",
    result: [{ success: true, returnData: toHex(0, { size: 32 }) }] }) };
  await call("/rpc/amoy", "POST", read, answer);
  assert.equal(state.staged, 0);
  state.pressed = true;
  await call("/rpc/amoy", "POST", read, answer);
  assert.deepEqual(received, { id: 8, result: ended(answer.result, 0) });
  assert.equal(state.staged, 1);
  check();
  await call(peer, "POST", { pointers: ["urn:example:item"] });
  assert.equal(forwarded, 4);
  await call(peer, "OPTIONS", null);
  const reads = ["/lambdas/collections/contents/" + "a".repeat(64) + "/thumbnail", "/lambdas/profiles/" + AMOY.mana, "/lambdas/collections"];
  for (const path of reads) for (const method of ["GET", "HEAD"]) await call(new URL(path, peer).href, method, null);
  const allowed = 5 + reads.length * 2;
  assert.equal(forwarded, allowed);
  assert.deepEqual(first, []);
  check();
  await call(peer + "?private-query", "POST", { pointers: ["private-body"] });
  assert.deepEqual(first, ["Refused POST peer.decentraland.zone/content/entities/active"]);
  state.note = text => second.push(text);
  await call("/shop-api/v1/users/" + AMOY.mana + "/credits?private-query", "PUT", { secret: "private-body" });
  await call("https://other.example/profile/someone%40example.com?private-query", "POST", {});
  assert.equal(first.length, 1);
  assert.match(second[0]!, /^Refused PUT shop\.example\/shop-api\/v1\/users\/.+\/credits$/);
  assert.match(second[1]!, /^Refused POST other\.example\/profile\//);
  assert.ok(!second.join(" ").includes(AMOY.mana));
  assert.doesNotMatch(second.join(" "), /private|someone|\?/);
  const refused = ["/internal/thirdweb-sign", "/shop-api/v1/transactions", "/shop-api/v1/credit-authorizations/batch",
    "/credits/credits/authorize", "/rpc/amoy", "/shop-api/v1/trades", "/enclave-wallet/sign-transaction"];
  for (const path of refused) await call(path, "POST", { ...read, method: "eth_sendRawTransaction" });
  const invalid = [
    ...["GET", "HEAD"].flatMap(method => ["/internal/thirdweb-sign", "/transactions-api/v1/transactions",
      "/enclave-wallet/sign-transaction", "/shop-api/v1/credit-authorizations/batch"].map(path => ({ method, path }))),
    ...["POST", "PUT", "DELETE"].map(method => ({ method, path: "/lambdas/collections" })),
  ];
  for (const { method, path } of invalid) await call(new URL(path, peer).href, method, { pointers: ["item"] });
  assert.equal(forwarded, allowed);
  assert.equal(aborted, refused.length + 3 + invalid.length);
  assert.equal(cut.length, aborted);
  assert.deepEqual(second.slice(2), [...refused.map(path => "Refused POST shop.example" + path),
    ...invalid.map(({ method, path }) => "Refused " + method + " peer.decentraland.zone" + path)]);
  assert.throws(check);
});

test("requires the full explanation after the staged read and reports even a brief wallet prompt", () => {
  const reason = "This item is no longer available, so nothing was bought.";
  emailResult([reason], 1);
  assert.throws(() => emailResult(["This item is no longer available."], 1));
  assert.throws(() => emailResult([reason], 0));
  assert.throws(() => emailResult(["Confirm in your wallet", reason], 1), /Confirm in your wallet/);
});
