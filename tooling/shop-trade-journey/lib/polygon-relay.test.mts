import assert from "node:assert/strict";
import { test } from "node:test";
import { localOrigin, localWallet } from "./relay-fixture.mts";
import { reopenTransfer } from "./cases-polygon.mts";
import { CASES } from "./cases.mts";
import { tierOf, flowsOf } from "./levels.mts";
import { relayAnswer, relayRoute, relayScript, type Reply } from "./polygon-relay.mts";
import { onPaper, useCaseOf } from "./scenarios.mts";

test("the transfer route already has the recipient form open after a reload", () => {
  const token = "https://shop.example/shop/token/collection/1";
  assert.equal(reopenTransfer(token, token), true);
  assert.equal(reopenTransfer(token + "/transfer", token), false);
  assert.throws(() => reopenTransfer(token + "0/transfer", token));
  assert.throws(() => reopenTransfer(token.replace("shop.", "other."), token));
});

test("the relay stand-in refuses alternate origins, paths, methods, parameters and extra attempts", () => {
  const site = "https://shop.example";
  const path = "/transactions-api/v1/transactions";
  assert.ok(relayRoute(site, site + path, "POST", 0, 1));
  for (const url of ["https://other.example" + path, site + path + "?other", site + path + "/", site + "/transactions"])
    assert.ok(!relayRoute(site, url, "POST", 0, 1));
  assert.ok(!relayRoute(site, site + path, "GET", 0, 1));
  assert.ok(!relayRoute(site, site + path, "POST", 1, 1));
});


test("every tab and reload shares the same stand-in, including a refused second post", async () => {
  const { isolateRelay, envelope } = await import("./polygon-relay.mts");
  const { RELAY_MS } = await import("./actor.mts");
  const { AMOY, SEPOLIA } = await import("./places.mts");
  const site = "https://shop.example";
  const address = SEPOLIA.mana;
  const signature = ("0x" + "11".repeat(64) + "1b") as `0x${string}`;
  for (const trial of ["reset", "changed", "foreign", "local", "remote real", "free issue", "warned retry", "while switching"]) {
    const cut: string[] = [];
    let invoke!: (route: unknown) => Promise<void>;
    let appeared!: () => void;
    let fetches = 0, aborted = 0;
    const context = {
      exposeBinding: async (_: string, f: () => void) => appeared = f,
      addInitScript: async () => {},
      route: async (_: unknown, handler: typeof invoke) => invoke = handler,
    };
    const wallet = { address, holds: true, chainId: () => SEPOLIA.chain.id } as import("./wallet.mts").TestnetWallet;
    const actor = { context, wallet, address, cut, relay: [], relayed: [] } as unknown as import("./scenarios.mts").Person;
    const origin = trial === "remote real" ? site : localOrigin;
    localWallet(wallet);
    if (trial === "remote real") {
      await assert.rejects(isolateRelay(actor, origin, "18n", () => {}));
      continue;
    }
    const local = trial === "local";
    const frame = { url: () => origin };
    actor.page = { url: () => origin, mainFrame: () => frame, evaluate: async () => {} } as unknown as typeof actor.page;
    const issue = trial === "free issue", retry = trial === "warned retry";
    const state = await isolateRelay(actor, origin, local ? "18n" : issue ? "22e" : retry ? "20v" : trial === "while switching" ? "20y" : "20k", local ? () => {} : undefined);
    assert.equal(state.payAllowed, false);
    wallet.signedMeta!(AMOY.marketplace, "0x12", signature, 0n, !local);
    const data = envelope(address, "0x12", signature, !local);
    const route = {
      request: () => ({
        frame: () => frame, redirectedFrom: () => null,
        method: () => "POST", url: () => (trial === "foreign" ? "https://other.example" : origin) + "/transactions-api/v1/transactions",
        postDataJSON: () => ({ transactionData: { from: address, params: [AMOY.marketplace, trial === "changed" ? data + "00" : data] } }),
      }),
      abort: async () => { aborted++; },
      fulfill: async (body: unknown) => { assert.deepEqual(body, relayAnswer("high")); },
      fetch: async (args: unknown) => {
        fetches++;
        assert.deepEqual(args, { postData: JSON.stringify(route.request().postDataJSON()), maxRedirects: 0, maxRetries: 0, timeout: RELAY_MS });
        return { status: () => 200, ok: () => true, json: async () => ({ ok: true, txHash: "0x" + "12".repeat(32) }) };
      },
    };
    const response = invoke(route);
    if (trial === "while switching") {
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual([state.posts, state.finished, fetches, aborted], [1, 0, 0, 0]);
      state.release();
    }
    await response;
    const valid = local || trial === "reset" || issue || retry || trial === "while switching";
    assert.equal(state.finished, Number(valid));
    assert.deepEqual(await Promise.all(actor.relayed), local ? ["0x" + "12".repeat(32)] : []);
    assert.equal(cut.length, Number(!valid));
    if (issue || retry) {
      assert.equal(state.payAllowed, retry);
      appeared();
      assert.equal(cut.length, Number(issue));
      if (issue) assert.match(cut.join(), /Issuing copies offered payment/);
      await invoke(route);
      assert.equal(aborted, 1);
      assert.equal(fetches, 0);
      assert.equal(state.finished, 1);
      assert.throws(() => wallet.beforeSwitch!(AMOY.chain.id));
      continue;
    }
    await invoke(route);
    assert.ok(cut.length);
    assert.equal(fetches, Number(local));
    assert.equal(aborted, 2);
    assert.throws(() => wallet.beforeSwitch!(AMOY.chain.id));
    appeared();
    assert.match(cut.join(), /Pay the fee yourself/);
  }
});

test("no uncertain reply says the call was never sent", () => {
  for (const reason of ["timeout", "reset", "gateway", "hash", "server", "false", "empty", "garbled", "forwarded", "relay_in_flight", "relay_unknown"] as Reply[]) {
    const response = relayAnswer(reason);
    if (response?.json) assert.notEqual(response.json.not_sent, true, reason);
    if (reason === "hash" || reason === "gateway") {
      assert.equal(response?.status, 504);
      assert.equal(!!response?.json?.txHash, reason === "hash");
    }
    if (reason.startsWith("relay_")) assert.equal(response?.status, 409);
  }
  for (const id of ["20m", "20n", "20o", "20p", "16k"]) {
    assert.deepEqual(relayScript(id), ["timeout", "high"]);
    assert.equal(relayAnswer("high")?.json?.not_sent, true);
  }
});

test("the first press that discovers nonce use and an older review have no signing allowance", () => {
  const planned = (id: string) => onPaper(CASES.find(s => s.id === "UC-" + id)!);
  const nonce = planned("20p");
  const index = nonce.findIndex(s => s.name.includes("discovers"));
  assert.ok(index > 0);
  assert.ok(nonce[index - 1]!.asks && nonce[index + 1]!.asks);
  assert.ok(!nonce[index]!.asks && !nonce[index]!.stops);
  for (const id of ["20t", "20u"]) {
    assert.ok(planned(id).every(s => !s.asks && !s.stops));
    assert.deepEqual(relayScript(id), []);
  }
  assert.equal(planned("20s").filter(s => s.asks).length, 1);
  assert.equal(planned("16k").filter(s => s.asks).length, 2);
});


test("the unknown result must be about the action just requested", async () => {
  const { uncertainText } = await import("./cases-polygon.mts");
  for (const id of ["20p", "20s", "20l"] as const) {
    assert.match("We couldn't tell whether the transfer of this wearable went out.", uncertainText(id));
    assert.doesNotMatch("Check your wallet", uncertainText(id));
    assert.doesNotMatch("The transfer didn't go through.", uncertainText(id));
  }
  assert.doesNotMatch("We couldn't tell whether the authorization went out, so nothing was bought.", uncertainText("11p"));
});

test("an old order rechecks the contract without another wallet or relay request", () => {
  for (const id of ["11o", "11p"]) {
    const order = CASES.find(s => s.id === "UC-" + id)!;
    assert.ok(order.localOnly && !order.sends && order.polygonFirst);
    assert.deepEqual(relayScript(id), ["timeout"]);
    const plan = onPaper(order);
    assert.equal(plan.filter(s => s.asks).length, 1);
    assert.equal(plan.filter(s => s.name.startsWith("Check again") && !s.asks && !s.stops).length, 2);
    assert.ok(plan.some(s => s.name.includes("Only Close and Check again") && !s.asks && !s.stops));
    assert.equal(tierOf(order), "critical");
  }
});

test("each transfer warning has its own text", async () => {
  const { transferAlert } = await import("./cases-polygon.mts");
  for (const id of ["20l", "20s", "20t", "20u"] as const) {
    const message = transferAlert[id];
    assert.match(message, /nothing (new )?was sent/i);
    assert.deepEqual(relayScript(id), ["20t", "20u"].includes(id) ? [] : ["timeout"]);
  }
  assert.equal(new Set(Object.values(transferAlert)).size, 4);
  assert.match(transferAlert["20l"], /another tab/);
  assert.match(transferAlert["20s"], /Review it/);
  assert.match(transferAlert["20t"], /store data/);
  assert.match(transferAlert["20u"], /another browser/);
});

test("wallet prompts, signatures and relay requests are counted separately while the first tab waits", async () => {
  const { requestCounts } = await import("./cases-polygon.mts");
  const pending = { wallet: 1, signatures: 1, relay: 1, finished: 0 };
  assert.match(requestCounts(pending, 1, 0), /1 wallet.*1 relay/);
  assert.throws(() => requestCounts(pending, 1));
  assert.doesNotThrow(() => requestCounts({ ...pending, finished: 1 }, 1));
  for (const field of Object.keys(pending)) assert.throws(() => requestCounts({ ...pending, [field]: 2 }, 1, 0));
});

test("only the separately verified local selection can send the lost acceptance", () => {
  for (const id of ["11o", "15g", "16j", "17f", "18l", "18m", "18n", "20k", "20l", "20m", "20n", "20o", "20p", "20q", "21j", "20r", "20s", "20t", "20u", "16k"]) {
    const scenario = CASES.find(c => c.id === "UC-" + id)!;
    assert.ok(scenario?.polygonFirst && scenario.unfilmed, id);
    assert.ok(!scenario.sends, id);
    assert.equal(tierOf(scenario), "critical");
    assert.ok(flowsOf(scenario).length);
    assert.ok(useCaseOf(scenario).planned.some(p => /simulat/i.test(p.name)), id);
    if (id === "11o" || id === "18n") assert.ok(scenario.localOnly);
  }
});
