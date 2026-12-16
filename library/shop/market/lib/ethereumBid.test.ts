import type { Hex } from "viem";
import { describe, expect, it } from "vitest";

import { CHAIN } from "../../model/chain";
import { landNetwork } from "../../land/contracts";
import { deployedOffChainMarketplaces, LEGACY_MARKETPLACE, latestOffChainMarketplace, manaToken } from "./contracts";
import { checkEthereumBid } from "./ethereumBid";
import { IntentMismatchError, type MismatchReason } from "./intentParts";
import { OFFERS_CEILING } from "./sendIntent";
import type { BidIntent, ListingIntent } from "./signingIntent";

const CHAIN_ID = CHAIN.ETHEREUM;
const ACCOUNT = `0x${"a1".repeat(20)}`;
const NOW = 1_800_000_000_000;
const { land, estate, nameController, nameRegistrar } = landNetwork(CHAIN_ID);
const FINGERPRINT = `0x${"f0".repeat(32)}` as Hex;
const PRICE = 5n * 10n ** 18n;

const bid = (over: Partial<BidIntent> = {}): BidIntent => ({
  kind: "bid",
  account: ACCOUNT,
  chainId: CHAIN_ID,
  asset: { kind: "token", contract: land, tokenId: 7n },
  priceWei: PRICE,
  expiresAtMs: NOW + 7 * 86_400_000,
  ...over,
});

/** The typed data of `intent`'s trade, as the offer's builder makes it. */
function typed(intent: BidIntent, market = latestOffChainMarketplace(intent.chainId)) {
  const { asset } = intent;
  const word = `0x${"00".repeat(32)}`;
  const uint = (name: string) => ({ name, type: "uint256" });
  const assets = [uint("assetType"), { name: "contractAddress", type: "address" }, uint("value"), { name: "extra", type: "bytes" }];
  return {
    domain: { name: market.name, version: market.version, verifyingContract: market.address, salt: `0x${intent.chainId.toString(16).padStart(64, "0")}` },
    types: {
      Trade: [
        { name: "checks", type: "Checks" },
        { name: "sent", type: "AssetWithoutBeneficiary[]" },
        { name: "received", type: "Asset[]" },
      ],
      Asset: [...assets, { name: "beneficiary", type: "address" }],
      AssetWithoutBeneficiary: assets,
      Checks: [
        uint("uses"),
        uint("expiration"),
        uint("effective"),
        { name: "salt", type: "bytes32" },
        uint("contractSignatureIndex"),
        uint("signerSignatureIndex"),
        { name: "allowedRoot", type: "bytes32" },
        { name: "externalChecks", type: "ExternalCheck[]" },
      ],
      ExternalCheck: [
        { name: "contractAddress", type: "address" },
        { name: "selector", type: "bytes4" },
        { name: "value", type: "bytes" },
        { name: "required", type: "bool" },
      ],
    },
    primaryType: "Trade",
    message: {
      checks: { uses: "1", expiration: String(intent.expiresAtMs / 1000), effective: "0", salt: word, contractSignatureIndex: "0", signerSignatureIndex: "0", allowedRoot: word, externalChecks: [] },
      sent: [{ assetType: "1", contractAddress: manaToken(intent.chainId).address, value: intent.priceWei.toString(), extra: "0x" }],
      received: [
        asset.kind === "token"
          ? { assetType: "3", contractAddress: asset.contract, value: asset.tokenId.toString(), extra: asset.extra ?? "0x", beneficiary: intent.account }
          : { assetType: "4", contractAddress: asset.contract, value: asset.itemId.toString(), extra: "0x", beneficiary: intent.account },
      ],
    },
  };
}

function reason(run: () => unknown): MismatchReason | "passed" {
  try {
    run();
    return "passed";
  } catch (e) {
    if (e instanceof IntentMismatchError) return e.reason;
    throw e;
  }
}
const check = (intent: BidIntent, data: unknown = typed(intent), chainId: number = CHAIN_ID) => reason(() => checkEthereumBid(intent, data, chainId));

describe("a bid an email account signs on Ethereum", () => {
  it.each([
    ["LAND", land],
    ["an L1 wearable", `0x${"e5".repeat(20)}`],
  ])("should take one for %s", (_, contract) => {
    expect(check(bid({ asset: { kind: "token", contract, tokenId: 7n } }))).toBe("passed");
  });

  it("should take an Estate only with the fingerprint of what it holds, and nothing else with one", () => {
    expect(check(bid({ asset: { kind: "token", contract: estate, tokenId: 3n, extra: FINGERPRINT } }))).toBe("passed");
    expect(check(bid({ asset: { kind: "token", contract: estate, tokenId: 3n } }))).toBe("intent");
    expect(check(bid({ asset: { kind: "token", contract: estate, tokenId: 3n, extra: "0xf0" } }))).toBe("intent");
    expect(check(bid({ asset: { kind: "token", contract: land, tokenId: 7n, extra: FINGERPRINT } }))).toBe("intent");
  });

  it("should refuse a listing", () => {
    const listing: ListingIntent = { kind: "listing", account: ACCOUNT, chainId: CHAIN_ID, asset: bid().asset, price: { kind: "mana", wei: PRICE }, beneficiary: ACCOUNT, uses: 1, expiresAtMs: NOW };
    expect(reason(() => checkEthereumBid(listing, typed(bid()), CHAIN_ID))).toBe("kind");
  });

  it("should refuse any copy of an item", () => {
    expect(check(bid({ asset: { kind: "item", contract: `0x${"e5".repeat(20)}`, itemId: 7n } }))).toBe("contract");
  });

  it("should refuse another chain than this build's, Polygon included", () => {
    expect(check(bid(), undefined, CHAIN.SEPOLIA)).toBe("chain");
    const polygon = bid({ chainId: CHAIN.POLYGON });
    expect(check(polygon, typed(polygon), CHAIN.POLYGON)).toBe("chain");
  });

  it("should refuse an older marketplace, which the node takes no bid on", () => {
    expect(check(bid(), typed(bid(), deployedOffChainMarketplaces(CHAIN_ID)[1]!))).toBe("domain");
  });

  it.each([
    ["MANA", manaToken(CHAIN_ID).address],
    ["the newest marketplace", latestOffChainMarketplace(CHAIN_ID).address],
    ["the legacy marketplace", LEGACY_MARKETPLACE[CHAIN_ID]!.address],
    ["the NAMEs' controller", nameController],
    ["a used NAME, until the Shop can reclaim it,", nameRegistrar],
    ["the account", ACCOUNT],
  ])("should refuse %s as the token", (_, contract) => {
    expect(check(bid({ asset: { kind: "token", contract, tokenId: 7n } }))).toBe("contract");
  });

  it("should refuse no price, and one over the ceiling", () => {
    expect(check(bid({ priceWei: 0n }))).toBe("intent");
    expect(check(bid({ priceWei: OFFERS_CEILING + 1n }))).toBe("intent");
  });

  it("should refuse typed data that isn't the confirmed bid", () => {
    expect(check(bid(), typed(bid({ priceWei: PRICE + 1n })))).toBe("sent");
    expect(check(bid(), typed(bid({ asset: { kind: "token", contract: land, tokenId: 8n } })))).toBe("received");
    expect(check(bid(), typed(bid({ expiresAtMs: NOW + 8 * 86_400_000 })))).toBe("expiration");
    expect(check(bid(), null)).toBe("kind");
  });
});
