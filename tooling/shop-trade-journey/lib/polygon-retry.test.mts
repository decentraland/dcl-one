import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES } from "./cases.mts";
import { onPaper } from "./scenarios.mts";
import { relayScript } from "./polygon-relay.mts";
import { accountOf, tierOf, flowsOf } from "./levels.mts";
import { transferAlert } from "./cases-polygon.mts";

const row = (id: string) => CASES.find(s => s.id === "UC-" + id)!;
test("issuing stays free on a successful run and offers no paid route on a simulated refusal", () => {
  const issue = row("22e");
  assert.ok(issue.creator && issue.unfilmed);
  assert.deepEqual(relayScript("22e"), ["high"]);
  const dry = onPaper(issue);
  assert.ok(dry.some(s => s.asks && !s.stops && /simulat/i.test(s.name)));
  assert.match(dry.at(-1)!.name, /no paid choice/);
  assert.ok(onPaper(issue, true).some(s => s.name === "B owns them"));
});

test("a previous wallet attempt requires a warning, Close and a fresh choice before a single retry", () => {
  for (const id of ["11q", "13h", "15h", "15i", "15j", "16l", "17g", "20v", "20w"]) {
    const scenario = row(id);
    assert.ok(scenario?.polygonFirst && !scenario.sends && scenario.unfilmed, id);
    assert.equal(tierOf(scenario), "critical");
    assert.ok(flowsOf(scenario).length);
    const email = id === "20w";
    assert.equal(!!scenario.email, email);
    assert.equal(!!scenario.localOnly, ["11q", "15i", "15j"].includes(id));
    const steps = onPaper(scenario);
    const close = steps.findIndex(s => s.name.includes("Close"));
    assert.ok(close > 0 && steps.slice(0, close + 1).every(s => !s.asks && !s.stops));
    assert.deepEqual(relayScript(id), email ? [] : ["high"]);
    assert.equal(steps.filter(s => s.asks || s.stops).length, email ? 0 : 1);
    if (!email) assert.match(steps.at(-1)!.name, /twice/);
  }
});

test("a transfer can change sign-ins during the reply or before a retry signature", () => {
  for (const id of ["20y", "20z"]) {
    const scenario = row(id);
    assert.ok(scenario?.polygonFirst && !scenario.sends && scenario.unfilmed);
    assert.equal(accountOf(scenario), "wallet");
    assert.equal(tierOf(scenario), "critical");
    assert.ok(flowsOf(scenario).includes("transfer"));
    const steps = onPaper(scenario);
    assert.match(steps.at(-1)!.name, id === "20y" ? /Finishing the last request/ : /Try again.*signature/);
    assert.deepEqual(relayScript(id), id === "20y" ? ["timeout"] : []);
    assert.equal(steps.filter(s => s.asks || s.stops).length, id === "20y" ? 1 : 0);
  }
});

test("B sees only the busy notice and its own ownership check, even for a missing answer", async () => {
  const { otherTransfer } = await import("./polygon-retry.mts");
  const pending = "Finishing the last request…";
  const blocked = "You don't own Jacket, so you can't transfer it.";
  assert.doesNotThrow(() => otherTransfer(pending, true));
  assert.doesNotThrow(() => otherTransfer(blocked, false));
  for (const wrong of ["Check your items", "We couldn't tell whether the transfer went out", "Transfer complete!",
    "Check your wallet", "Try again", "View transaction", "Nothing was sent", "Still confirming"]) {
    assert.throws(() => otherTransfer(pending + " " + wrong, true));
    assert.throws(() => otherTransfer(blocked + " " + wrong, false));
  }
  assert.throws(() => otherTransfer(blocked, true));
  assert.throws(() => otherTransfer(pending, false));
});

test("storage and locks are checked before signing, including a full store that still reads", () => {
  for (const id of ["20t", "20u", "20x"] as const) {
    assert.ok(onPaper(row(id)).every(s => !s.asks && !s.stops));
    assert.deepEqual(relayScript(id), []);
    assert.ok(transferAlert[id].startsWith("We can't check if an earlier request is still in progress, so nothing was sent."));
  }
  assert.equal(transferAlert["20x"], transferAlert["20t"]);
});

test("the staged attempt is scoped to the signer, chain, contract, subject and exact call", async () => {
  const { walletAttempt } = await import("./polygon-retry.mts");
  const { AMOY, SEPOLIA } = await import("./places.mts");
  const { keccak256, stringToHex } = await import("viem");
  const from = SEPOLIA.mana;
  const prior = { to: AMOY.mana, data: "0x12" as const, subject: "approve:" + AMOY.marketplace, operation: "approve" };
  const entry = walletAttempt(from, prior, 1000);
  const scope = [AMOY.chain.id, AMOY.mana.toLowerCase(), from.toLowerCase(), prior.subject].join(":");
  assert.equal(entry.prefix, "dcl-shop-attempt:v1:" + keccak256(stringToHex(scope)).slice(2) + ":");
  assert.deepEqual(JSON.parse(entry.value), { route: "wallet", call: "approve", exact: keccak256(prior.data), at: 1000 });
  assert.notEqual(walletAttempt(AMOY.marketplace, prior, 1000).prefix, entry.prefix);
  assert.notEqual(walletAttempt(from, { ...prior, subject: "transfer:1" }, 1000).prefix, entry.prefix);
  assert.notEqual(walletAttempt(from, { ...prior, data: "0x34" }, 1000).value, entry.value);
});

test("only a wallet submission directs the sender to wallet activity", async () => {
  const { transferOutcome } = await import("./polygon-retry.mts");
  const lead = "We couldn't tell whether the transfer of Hat went out. Check ";
  const relay = lead + "whether it's still in My items before you try again.";
  const direct = lead + "your wallet's activity, and whether it's still in My items, before you try again.";
  transferOutcome("Check your items", relay, false);
  transferOutcome("Check your wallet", direct, true);
  assert.throws(() => transferOutcome("Check your items", direct, false));
  assert.throws(() => transferOutcome("Check your wallet", relay, false));
  assert.throws(() => transferOutcome("Check your wallet", relay, true));
});

test("warnings distinguish an item, a permission, and removing a new or old listing", async () => {
  const { warning, earlierOrder, doubleFee } = await import("./polygon-retry.mts");
  assert.match(warning("20v"), /check My items.*pending in your wallet/);
  assert.equal(warning("17g"), warning("20v"));
  assert.match(warning("20w"), /check My items/);
  assert.doesNotMatch(warning("20w"), /wallet/i);
  for (const id of ["11q", "13h", "16l"] as const) assert.match(warning(id), /wait a few minutes.*pending in your wallet/);
  assert.match(warning("15h"), /remove this listing/);
  assert.doesNotMatch(warning("15h"), /newer listing/);
  assert.match(warning("15i"), /could remove a newer listing/);
  assert.match(warning("15j"), /another listing.*remove this one too/);
  assert.match(doubleFee, /you may pay the network fee twice\./);
  assert.equal(earlierOrder("Hat"), "Your last try to buy Hat may still go through, so you can't buy it again yet. Look in My items, or check again later. Other listings aren't affected.");
});
