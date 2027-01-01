import { test } from "node:test";
import assert from "node:assert/strict";
import { forkSource, localEndpoint } from "./stack-source.mts";
import { pins } from "./stack-cache.mts";

test("the fork source accepts only its exact loopback endpoint", () => {
  const local = "http://127.0.0.1:4123";
  assert.equal(localEndpoint(local, 4123), local);
  for (const host of ["localhost", "0.0.0.0", "127.1", "2130706433", "0177.0.0.1", "[::1]", "[::ffff:127.0.0.1]",
    "127.0.0.1@192.0.2.1", "192.0.2.1@127.0.0.1", "10.0.0.1", "192.0.2.1", "remote"]) {
    assert.throws(() => localEndpoint("http://" + host + ":4123", 4123));
  }
  for (const tail of ["/", "/other", "?path", "#hash", "@localhost"]) assert.throws(() => localEndpoint(local + tail, 4123));
  assert.throws(() => localEndpoint(local, 4124));
});

test("a missing storage read prints its public coordinates and no other fields", async t => {
  const log = t.mock.method(console, "error", () => {});
  const source = await forkSource("amoy", () => { throw Error("private provider error"); });
  t.after(source.close);
  const target = "0x" + "1".repeat(40);
  const reply = await fetch(source.url, { method: "POST", body: JSON.stringify({
    jsonrpc: "2.0", id: 2, method: "eth_getStorageAt", params: [target, "0x4", "latest"], extra: "private",
  }) });
  await reply.body?.cancel();
  assert.equal(reply.status, 403);
  assert.deepEqual(log.mock.calls[0].arguments, ["amoy", "cache miss", "eth_getStorageAt", target + " slot 0x4"]);
  assert.throws(source.check);
});

test("the fork listener stops serving reads after a cache miss", async t => {
  for (const net of ["amoy", "sepolia"] as const) {
    const calls: string[] = [];
    const source = await forkSource(net, (method, params) => {
      calls.push(method);
      if (method !== "eth_chainId" || params.length) throw Error("missing");
      return pins[net].chain;
    });
    t.after(() => source.close());
    const send = async (method: string, extra = "") => {
      const result = await fetch(source.url + extra, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method, params: [] }),
      });
      return [result.status, await result.text()];
    };
    assert.match(source.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.deepEqual(await send("eth_chainId"), [200, JSON.stringify({ jsonrpc: "2.0", id: 5, result: pins[net].chain })]);
    const noParams = await fetch(source.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "eth_chainId" }) });
    assert.equal(noParams.status, 200);
    await noParams.body?.cancel();
    const probe = await fetch(source.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "anvil_nodeInfo", params: null }) });
    assert.equal((await probe.json() as { error: { code: number } }).error.code, -32601);
    const unsupported = await fetch(source.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 10,
      method: "eth_getAccountInfo", params: ["0x" + "0".repeat(40), "latest"] }) });
    assert.equal((await unsupported.json() as { error: { code: number } }).error.code, -32601);
    assert.equal((await send("eth_chainId", "/wrong"))[0], 403);
    source.check();
    assert.equal((await send("eth_getCode"))[0], 403);
    assert.throws(source.check, /unavailable/);
    assert.equal((await send("eth_chainId"))[0], 403);
    assert.deepEqual(calls, ["eth_chainId", "eth_chainId", "eth_getCode"]);
  }
});
