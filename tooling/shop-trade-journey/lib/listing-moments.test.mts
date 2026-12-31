import assert from "node:assert/strict";
import { it } from "node:test";
import { encodeFunctionData, erc20Abi, maxUint256, parseEther, type Hex } from "viem";
import { exactApproval, purchaseData, singlePurchase, settleMoment } from "./cancelled-gate.mts";
import { listingCase, signsPurchase } from "./listing-states.mts";
import { AMOY } from "./places.mts";
import { envelope } from "./polygon-relay.mts";

const buyer = ("0x" + "20".repeat(20)) as Hex;
const sig = ("0x" + "11".repeat(64) + "1b") as Hex;
const approval = exactApproval();
it("restricts the approval to the MANA domain, maxUint256 and V3", () => {
  const approve = (to: Hex, amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [to, amount] });
  assert.equal(approval, approve(AMOY.marketplace, maxUint256));
  for (const data of [approve(buyer, maxUint256), approve(AMOY.marketplace, parseEther("1")), approve(AMOY.marketplace, 0n), approve(AMOY.marketplace, parseEther("2"))]) {
    const gate = singlePurchase(buyer, approval, 1n, true);
    assert.throws(() => gate.claim(purchaseData(buyer, data, 1n, true)));
  }
  assert.throws(() => singlePurchase(buyer, "0x", 1n, true));
  const raw = purchaseData(buyer, approval, 1n, true);
  assert.throws(() => singlePurchase(buyer, approval, 1n).claim(raw));
  assert.equal(raw.domain.name, "Decentraland MANA(PoS)");
  assert.equal(raw.domain.version, "1");
  assert.equal(raw.domain.verifyingContract, AMOY.mana);
  assert.deepEqual(raw.message, { nonce: "1", from: buyer, functionSignature: approval });
  assert.deepEqual(raw.types.MetaTransaction.map(f => f.name), ["nonce", "from", "functionSignature"]);
  const gate = singlePurchase(buyer, approval, 1n, true);
  gate.claim(raw);
  gate.signed(sig);
  gate.post({ transactionData: { from: buyer, params: [AMOY.mana, envelope(buyer, approval, sig, true)] } });
  assert.throws(() => gate.claim(raw));
});
it("never forwards the purchase and cancels before giving the page either response", async () => {
  for (const id of ["UC-12w", "UC-12x"]) {
    assert.equal(signsPurchase(id), false);
    assert.equal(listingCase(id)?.resale, true);
    const events: string[] = [];
    const reply = await settleMoment(id, async () => { events.push("approval"); return "approved"; },
      async () => { events.push("cancelled"); });
    events.push("page");
    assert.deepEqual(events, id === "UC-12w" ? ["approval", "cancelled", "page"] : ["cancelled", "page"]);
    assert.deepEqual(reply, id === "UC-12w" ? "approved" : { ok: false, not_sent: true });
  }
  let cancelled = false;
  await assert.rejects(settleMoment("UC-12w", async () => { throw new Error(); }, async () => { cancelled = true; }));
  assert.equal(cancelled, false);
  await assert.rejects(settleMoment("UC-12i", async () => 1, async () => {}));
});
