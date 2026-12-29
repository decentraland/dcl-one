import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AMOY_CREDITS_MANAGER } from "./contracts.mts";
import { creditsProblem } from "./credits.mts";

const ready = { authorizeEnabled: true, ready: true, chainId: 80002, contract: AMOY_CREDITS_MANAGER };

describe("creditsProblem", () => {
  it("is null when the site signs Credits for dcl-one's manager and its index is ready", () => assert.equal(creditsProblem(ready), null));
  it("reads the contract whatever its case", () => assert.equal(creditsProblem({ ...ready, contract: AMOY_CREDITS_MANAGER.toUpperCase().replace("0X", "0x") }), null));
  for (const [why, status, says] of [
    ["no contract", { ...ready, contract: null }, /no Credits contract/],
    ["another contract", { ...ready, contract: `0x${"1".repeat(40)}` }, /not dcl-one's on Amoy/],
    ["another chain", { ...ready, chainId: 137 }, /on chain 137/],
    ["no signer", { ...ready, authorizeEnabled: false }, /signs no Credits/],
    ["an index behind", { ...ready, ready: false }, /catching up/],
  ] as const) {
    it(`names ${why}`, () => assert.match(creditsProblem(status) ?? "", says));
  }
});
