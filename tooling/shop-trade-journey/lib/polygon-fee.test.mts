import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES } from "./cases.mts";
import { tierOf } from "./levels.mts";
import { onPaper } from "./scenarios.mts";
import { checkFee, checkGuide, choiceIds } from "./polygon-fee.mts";
import { relayAnswer, relayScript } from "./polygon-relay.mts";

test("the guide includes the new-tab hint and is checked without opening it", async () => {
  const guide = "https://docs.decentraland.org/blockchain-integration/blockchain-integration/transactions-in-polygon";
  const panel = (href: string, target: string) => ({
    getByRole(role: string, options: unknown) {
      assert.equal(role, "link");
      assert.deepEqual(options, { name: "Learn more (opens in a new tab)", exact: true });
      return { isVisible: async () => true, getAttribute: async (name: string) => name === "href" ? href : target };
    },
  }) as unknown as import("playwright-core").Locator;
  await checkGuide(panel(guide, "_blank"));
  await assert.rejects(checkGuide(panel(guide, "_self")), /Polygon transaction guide/);
  await assert.rejects(checkGuide(panel("/transactions-in-polygon", "_blank")), /Polygon transaction guide/);
});

test("the Amoy fee and available balance are for this call and carry no USD quote", () => {
  const valid = "Network fee: about 0.002 POL · you\u00a0have 2";
  checkFee(valid, false, false);
  checkFee("About 0.002 POL · you have 0", true, false);
  checkFee("We couldn't work out the network fee", false, true);
  for (const invalid of [valid + " ($0.01)", valid + " USD", valid.replace("0.002", "0.001"), valid.replace("have 2", "have 20"), "checking"])
    assert.throws(() => checkFee(invalid, false, false));
});

test("fee choices stay in the right flows and never enter a paid selection", () => {
  assert.equal(choiceIds.length, 18);
  for (const id of choiceIds) {
    const scenario = CASES.find(s => s.id === "UC-" + id)!;
    assert.ok(scenario?.polygonFirst && scenario.unfilmed && !scenario.sends, id);
    assert.equal(tierOf(scenario), "critical");
    assert.ok(onPaper(scenario).every(s => !s.blocked));
    assert.equal(onPaper(scenario).some(s => !!s.stops), ["11k", "11l", "15f", "17d", "17e", "18f", "18i"].includes(id), id);
    const low = ["11l", "11n"].includes(id);
    assert.equal(relayScript(id).length, low ? 0 : 1);
    if (!low) assert.equal(relayAnswer(relayScript(id)[0]!)?.json?.not_sent, true, id);
    if (id.startsWith("11") || ["15e", "17d", "18g", "23d"].includes(id)) assert.ok(scenario.localOnly, id);
  }
  assert.equal(relayAnswer("limited")?.status, 429);
  assert.equal(relayAnswer("cap")?.json?.code, "relay_call_too_large");
  assert.equal(relayAnswer("minimum")?.json?.code, "sale_price_too_low");
});
