// @vitest-environment jsdom
// The bytes the web hands the relay to accept a bid on Polygon: the off-chain marketplace's `accept` of the bidder's
// trade, as `onChainTrade` builds it for the seller, wrapped in that marketplace's `executeMetaTransaction`. They are kept
// in services/catalyst/shop/src/evm/tests/web-bid-accept.json, which the relay's route test prices: this test checks,
// on its own, that the web builds exactly them.
import "../../test-setup";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionData } from "viem";
import { describe, expect, it } from "vitest";
import { latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { executeMetaTransactionData } from "./metaTx";
import { onChainTrade, TRADE_ASSET, type Trade } from "./trades";

const BIDDER = "0x00000000000000000000000000000000000000b1";
const COLLECTION = "0x00000000000000000000000000000000000000d1";
// A token id far above any price: the relay must price the MANA the bid sends, never this.
const TOKEN_ID = (2n ** 255n + 7n).toString();
const TWO_MANA = (2n * 10n ** 18n).toString();
const SIGNATURE = `0x${"11".repeat(65)}` as const;

const FIXTURE = JSON.parse(readFileSync(join(__dirname, "../../../../../../../services/catalyst/shop/src/evm/tests/web-bid-accept.json"), "utf8")) as { seller: string; calldata: string };
// The seller the acceptance is signed for, and the bytes: the relay's route test reads both from the same file.
const SELLER = FIXTURE.seller;
const WEB_BID_ACCEPT = FIXTURE.calldata;

function bid(): Trade {
  return {
    id: "bid-1",
    contract: latestOffChainMarketplace(CHAIN.POLYGON).address,
    signer: BIDDER,
    signature: SIGNATURE,
    type: "bid",
    network: "MATIC",
    chainId: CHAIN.POLYGON,
    checks: {
      uses: 1,
      expiration: 4_102_444_800,
      effective: 0,
      salt: `0x${"22".repeat(32)}`,
      contractSignatureIndex: 0,
      signerSignatureIndex: 0,
      allowedRoot: `0x${"00".repeat(32)}`,
      allowedProof: [],
      externalChecks: [],
    },
    sent: [{ assetType: TRADE_ASSET.ERC20, contractAddress: manaToken(CHAIN.POLYGON).address, amount: TWO_MANA, extra: "" }],
    received: [{ assetType: TRADE_ASSET.ERC721, contractAddress: COLLECTION, tokenId: TOKEN_ID, extra: "", beneficiary: BIDDER }],
  };
}

describe("a bid's acceptance as the relay receives it", () => {
  it("is the marketplace's accept of the bidder's trade, wrapped for the seller", () => {
    const accept = encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[onChainTrade(bid(), SELLER)]] });
    expect(executeMetaTransactionData("offchain", SELLER, SIGNATURE, accept)).toBe(WEB_BID_ACCEPT);
  });
});
