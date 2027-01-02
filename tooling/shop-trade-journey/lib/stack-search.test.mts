import { test } from "node:test";
import assert from "node:assert/strict";
import { LISTED } from "./cases-browse.mts";
import { listedOnly, noActions } from "./stack-browser.mts";
import { tradePath } from "./stack-intent.mts";
import { relayPath } from "./stack-send.mts";

const sites = "https://127.0.0.1:8008";

test("a search stops on any wallet request or write, and passes only when it saw neither", () => {
  const stopped: string[] = [];
  const guard = () => noActions(sites, error => stopped.push(error.message));
  const clean = guard();
  for (const path of ["/shop/overview", "/shop-api/v3/catalog/suggest?q=Store"]) assert.ok(clean.reads("GET", new URL(sites + path)));
  assert.ok(clean.reads("POST", new URL(sites + "/rpc/amoy")));
  clean.finish();
  assert.deepEqual(stopped, []);
  for (const path of [relayPath, tradePath, "/rpc/polygon", "/shop-api/v1/new-route"]) {
    const writes = guard();
    assert.equal(writes.reads("POST", new URL(sites + path)), false);
    assert.throws(() => writes.finish(), /asked for an action/);
  }
  const asks = guard();
  assert.throws(() => asks.wallet(), /Wallet request/);
  assert.throws(() => asks.finish(), /asked for an action/);
  assert.equal(stopped.length, 5);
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
