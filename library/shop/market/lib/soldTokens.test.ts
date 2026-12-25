import { encodeFunctionData, type Abi } from "viem";
import { describe, expect, it } from "vitest";

import { RENTALS_ABI } from "../../land/rentalsAbi";
import { ERC20_ABI, LEGACY_ACCEPT_BID_ABI, LEGACY_BID, LEGACY_MARKETPLACE_ABI, MARKETPLACE_ABI } from "./contracts";
import { ASSET_TYPE, ZERO_ADDRESS } from "./intentParts";
import { soldTokens } from "./soldTokens";

const LAND = "0x00000000000000000000000000000000000000aa";
const VENUE = "0x00000000000000000000000000000000000000bb";
const OWNER = "0x00000000000000000000000000000000000000cc";
const encode = (abi: unknown, functionName: string, args: unknown[]) => encodeFunctionData({ abi: abi as Abi, functionName, args });
const leg = (assetType: bigint, value: bigint) => ({ assetType, contractAddress: LAND, value, beneficiary: OWNER, extra: "0x" });
const trade = (sent: unknown[], received: unknown[]) => ({
  signer: OWNER,
  signature: "0x",
  checks: { uses: 1n, expiration: 0n, effective: 0n, salt: `0x${"00".repeat(32)}`, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: `0x${"00".repeat(32)}`, allowedProof: [], externalChecks: [] },
  sent,
  received,
});
const sold = (to: string, data: string) => soldTokens(1, to, data).map((t) => [t.contract.toLowerCase(), t.tokenId]);

describe("soldTokens", () => {
  it("reads the tokens of a signed trade on both sides, and never its MANA", () => {
    const mana = leg(ASSET_TYPE.ERC20, 5n);
    expect(sold(VENUE, encode(MARKETPLACE_ABI, "accept", [[trade([leg(ASSET_TYPE.ERC721, 7n)], [mana]), trade([mana], [leg(ASSET_TYPE.ERC721, 8n)])]]))).toEqual([[LAND, 7n], [LAND, 8n]]);
  });

  it("reads a legacy order, an Estate's and a rental", () => {
    expect(sold(VENUE, encode(LEGACY_MARKETPLACE_ABI, "executeOrder", [LAND, 7n, 1n]))).toEqual([[LAND, 7n]]);
    expect(sold(VENUE, encode(LEGACY_MARKETPLACE_ABI, "safeExecuteOrder", [LAND, 9n, 1n, "0x"]))).toEqual([[LAND, 9n]]);
    const listing = { signer: OWNER, contractAddress: LAND, tokenId: 7n, expiration: 1n, indexes: [0n, 0n, 0n], pricePerDay: [1n], maxDays: [1n], minDays: [1n], target: ZERO_ADDRESS, signature: "0x" };
    expect(sold(VENUE, encode(RENTALS_ABI, "acceptListing", [listing, OWNER, 0n, 1n, `0x${"00".repeat(32)}`]))).toEqual([[LAND, 7n]]);
  });

  it("a transfer sells only when it goes to the legacy Bid contract", () => {
    const transfer = (to: string) => encode(LEGACY_ACCEPT_BID_ABI, "safeTransferFrom", [OWNER, to, 7n, "0x01"]);
    expect(sold(LAND, transfer(LEGACY_BID[1]!.address))).toEqual([[LAND, 7n]]);
    expect(sold(LAND, transfer(VENUE))).toEqual([]);
  });

  it("is empty for what sells nothing", () => {
    expect(sold(LAND, encode(ERC20_ABI, "approve", [VENUE, 1n]))).toEqual([]);
    expect(sold(VENUE, encode(LEGACY_MARKETPLACE_ABI, "cancelOrder", [LAND, 7n]))).toEqual([]);
    expect(sold(VENUE, "0x")).toEqual([]);
  });
});
