import assert from "node:assert/strict";
import { it } from "node:test";
import { CASES } from "./cases.mts";
import { planned } from "./forecast.mts";

it("lets the wallet that sells elsewhere be B only in UC-05f, where the creator sells", () => {
  const others = CASES.filter((s) => s.otherBuyer);
  assert.deepEqual(others.map((s) => [s.id, s.creator]), [["UC-05f", true]]);
});

it("plans the funds of the wallets that the case really uses", () => {
  const wallets = { A: "0xa", B: "0xb", "the treasury": "0xc", "the relay": null } as const;
  assert.deepEqual(planned([{ otherBuyer: true }], wallets), { ...wallets, A: "0xb", B: "0xa" });
  assert.deepEqual(planned([{}], wallets), wallets);
  assert.deepEqual(planned([{ otherBuyer: true }, {}], wallets), wallets);
});
