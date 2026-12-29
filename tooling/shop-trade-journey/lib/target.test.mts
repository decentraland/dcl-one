import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { remoteOrigin, requireTestnets } from "./target.mts";

describe("remoteOrigin", () => {
  it("takes an https origin, with or without its trailing slash", () => {
    assert.equal(remoteOrigin("https://testnet.example.com"), "https://testnet.example.com");
    assert.equal(remoteOrigin(" https://testnet.example.com/ "), "https://testnet.example.com");
  });
  for (const [why, value] of [
    ["unset", undefined],
    ["not a URL", "testnet.example.com"],
    ["plain http", "http://testnet.example.com"],
    ["a path", "https://testnet.example.com/shop"],
    ["credentials", "https://user:example@testnet.example.com"],
    ["decentraland.org", "https://decentraland.org"],
    ["a decentraland.org subdomain", "https://market.decentraland.org"],
    ["decentraland.org with its last dot", "https://decentraland.org."],
  ] as const) {
    it(`refuses ${why}`, () => assert.throws(() => remoteOrigin(value), /E2E_REMOTE_ORIGIN/));
  }
});

describe("requireTestnets", () => {
  const site = "https://testnet.example.com";
  it("takes Sepolia with Amoy", () => assert.doesNotThrow(() => requireTestnets(site, { networkId: 11155111, paymentsChainId: 80002 })));
  it("refuses a site on mainnet", () => assert.throws(() => requireTestnets(site, { networkId: 1, paymentsChainId: 80002 }), /not Sepolia/));
  it("refuses a site that settles on Polygon", () => assert.throws(() => requireTestnets(site, { networkId: 11155111, paymentsChainId: 137 }), /not Amoy/));
  it("refuses a site that does not say", () => assert.throws(() => requireTestnets(site, {}), /unknown/));
});
