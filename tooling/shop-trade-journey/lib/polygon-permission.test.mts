import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES } from "./cases.mts";
import { onPaper } from "./scenarios.mts";
import { outcome } from "./report.mts";

test("the signed resale loses only the unlimited permission, on the isolated Shop", async () => {
  const { relayScript } = await import("./polygon-relay.mts");
  const { flowsOf, tierOf } = await import("./levels.mts");
  const row = CASES.find(s => s.id === "UC-11r")!;
  assert.ok(row?.localOnly && row.unfilmed && row.polygonFirst && !row.sends);
  assert.deepEqual(relayScript("11r"), ["timeout", "high"]);
  assert.equal(tierOf(row), "critical");
  assert.ok(flowsOf(row).includes("buy"));
  const steps = onPaper(row);
  assert.equal(steps.filter(s => s.asks).length, 2);
  assert.match(steps.find(s => s.asks)!.name, /unlimited MANA permission/);
  assert.equal(steps.at(-2)!.onFailure, "goes on");
  assert.match(steps.at(-1)!.name, /same nonce/);
});

test("the resale accepts only A's unlimited approval of the right spender on Amoy", async () => {
  const { unlimitedPermission, purchaseWarning } = await import("./cases-polygon.mts");
  const { AMOY, SEPOLIA } = await import("./places.mts");
  const { toHex, maxUint256 } = await import("viem");
  const from = toHex(8, { size: 20 });
  const approve = { name: "approve", args: [AMOY.marketplace, maxUint256] };
  const ask = { what: "to approve, with a signature", contract: AMOY.mana, call: approve, by: { chain: AMOY.chain.id, from } };
  const check = unlimitedPermission(from);
  assert.doesNotThrow(() => check(ask));
  for (const change of [{ by: { chain: SEPOLIA.chain.id, from } }, { by: { chain: AMOY.chain.id, from: AMOY.marketplace } },
    { contract: SEPOLIA.mana }, { what: "pay the gas" }, { call: { ...approve, name: "accept" } },
    { call: { ...approve, args: [AMOY.marketplace, maxUint256 - 1n] } }, { call: { ...approve, args: [from, maxUint256] } }])
    assert.throws(() => check({ ...ask, ...change }));
  const pending = "Your MANA authorization is still confirming on Polygon Amoy. Press Authorize again in a moment to check it.";
  assert.doesNotThrow(() => purchaseWarning(pending));
  assert.doesNotThrow(() => purchaseWarning("We couldn't confirm whether the transaction went through. It may still complete, so check before trying again."));
  for (const unsafe of ["", "Failed to fetch", "The authorization didn't go through. Try again.", pending + " Nothing was sent."])
    assert.throws(() => purchaseWarning(unsafe));
});

test("the permission warning fails the case even when both simulated requests match", async () => {
  const steps = onPaper(CASES.find(s => s.id === "UC-16k")!);
  const retry = steps.findIndex(s => s.name.includes("three minutes"));
  const warning = steps[retry - 1]!;
  assert.equal(warning.onFailure, "goes on");
  assert.ok(steps[retry - 2]!.asks && steps[retry]!.asks);
  assert.ok(!warning.asks && !warning.stops);
  await assert.rejects(async () => warning.run({} as never), /could still go through/);
  const run = { planned: steps, endedAt: "now", steps: steps.map(s => ({ ok: s !== warning })) };
  assert.equal(outcome(run as never), "failed");
});

test("only the current error or warning is read after Authorize is enabled, past the info box", async () => {
  const { offerMessage } = await import("./cases-polygon.mts");
  const info = { tone: "info", text: "Only what this offer needs" };
  let boxes = [info, { tone: "error", text: "Old message" }];
  let next = { tone: "error", text: "First answer" };
  const dialog = {
    getByRole(role: string, opts: unknown) {
      assert.equal(role, "button");
      assert.deepEqual(opts, { name: "Authorize", exact: true, disabled: false });
      return { waitFor: async () => { boxes = [info, next]; } };
    },
    locator(selector: string) {
      const shown = boxes.filter(box => selector.includes('[data-tone="' + box.tone + '"]'));
      return { filter: ({ hasText }: { hasText: RegExp }) => ({
        innerText: async () => {
          assert.equal(shown.length, 1);
          assert.ok(!hasText.test("  "));
          return shown[0]!.text;
        },
      }) };
    },
  };
  assert.equal(await offerMessage(dialog as never), "First answer");
  next = { tone: "warning", text: "Second answer" };
  assert.equal(await offerMessage(dialog as never), "Second answer");
});

test("a retry warning is captured before a single Try again, with a second safety check", async () => {
  const { retryWarning } = await import("./cases-polygon.mts");
  const events: string[] = [];
  const panel = {
    getByRole: (_role: string, opts?: { name: string }) => ({
      waitFor: async () => {}, count: async () => 2, click: async () => events.push(opts!.name),
    }),
  };
  const safe = () => { events.push("safe"); };
  const shot = async () => { events.push("photo"); };
  await retryWarning(panel as never, "Warning", safe, shot);
  assert.deepEqual(events, ["safe", "photo", "safe", "Try again"]);
  events.length = 0;
  await retryWarning(panel as never, "", safe, shot);
  assert.deepEqual(events, []);
  await assert.rejects(retryWarning(panel as never, "Warning", () => { throw new Error("another request"); }, shot), /another request/);
  assert.deepEqual(events, []);
});

test("the second Authorize reports a warning, no request, or the two approval nonces", async () => {
  const { permissionRetry } = await import("./cases-polygon.mts");
  assert.match(permissionRetry("Check your last try", 0, [8n]), /Check your last try.*no signature/i);
  assert.match(permissionRetry("", 1, [8n]), /no warning.*1 wallet request.*no signature/i);
  assert.match(permissionRetry("", 1, [8n, 8n]), /no warning.*same nonce 8/i);
  assert.throws(() => permissionRetry("", 1, [8n, 9n]), /different nonce.*8.*9/);
});
