import type { Hex } from "viem";
import { describe, expect, it } from "vitest";

import { landNetwork } from "../../land/contracts";
import { CHAIN } from "../../model/chain";
import { deployedOffChainMarketplaces, latestOffChainMarketplace, manaToken } from "./contracts";
import { checkEthereumListing } from "./ethereumListing";
import { IntentMismatchError, type MismatchReason } from "./intentParts";
import { signedTradeTypedData } from "./resaleIntent";
import { OFFERS_CEILING, type OnChainTrade } from "./sendIntent";
import type { ListingIntent } from "./signingIntent";

const CHAIN_ID = CHAIN.ETHEREUM;
const ACCOUNT = `0x${"a1".repeat(20)}`;
const OTHER = `0x${"b2".repeat(20)}`;
const UNTIL = 1_800_000_000_000;
const PRICE = 5n * 10n ** 18n;
const FINGERPRINT = `0x${"f0".repeat(32)}` as Hex;
const WORD0 = `0x${"00".repeat(32)}` as Hex;
const { land, estate, nameRegistrar } = landNetwork(CHAIN_ID);
const token = (contract: string, tokenId = 7n, extra?: Hex) => ({ kind: "token" as const, contract, tokenId, ...(extra ? { extra } : {}) });

const listing = (over: Partial<ListingIntent> = {}): ListingIntent => ({ kind: "listing", account: ACCOUNT, chainId: CHAIN_ID, asset: token(land), price: { kind: "mana", wei: PRICE }, beneficiary: ACCOUNT, uses: 1, expiresAtMs: UNTIL, ...over });

/** The typed data of `intent`'s trade, as the listing's builder makes it. */
function typed(intent: ListingIntent, over: { market?: ReturnType<typeof latestOffChainMarketplace>; expiration?: bigint } = {}) {
  const asset = intent.asset as ReturnType<typeof token>;
  const trade = {
    checks: { uses: BigInt(intent.uses), expiration: over.expiration ?? BigInt(intent.expiresAtMs / 1000), effective: 0n, salt: WORD0, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: WORD0, externalChecks: [] },
    sent: [{ assetType: 3n, contractAddress: asset.contract, value: asset.tokenId, extra: asset.extra ?? "0x" }],
    received: [{ assetType: intent.price.kind === "usdPegged" ? 2n : 1n, contractAddress: manaToken(intent.chainId).address, value: intent.price.kind === "free" ? 0n : intent.price.wei, extra: "0x", beneficiary: intent.beneficiary }],
  } as unknown as OnChainTrade;
  return signedTradeTypedData(trade, over.market ?? latestOffChainMarketplace(intent.chainId));
}
function check(intent: ListingIntent, data: unknown = typed(intent), chainId: number = CHAIN_ID): MismatchReason | "passed" {
  try {
    checkEthereumListing(intent, data, chainId);
    return "passed";
  } catch (e) {
    if (e instanceof IntentMismatchError) return e.reason;
    throw e;
  }
}

describe("a listing an email account signs on Ethereum", () => {
  it("should take a parcel, and an Estate only with the fingerprint of what it holds", () => {
    expect(check(listing())).toBe("passed");
    expect(check(listing({ asset: token(estate, 3n, FINGERPRINT) }))).toBe("passed");
    expect(check(listing({ asset: token(estate, 3n) }))).toBe("intent");
    expect(check(listing({ asset: token(land, 7n, FINGERPRINT) }))).toBe("intent");
  });

  it.each([
    ["a NAME", nameRegistrar],
    ["a collection the account sells nothing from", OTHER],
    ["MANA", manaToken(CHAIN_ID).address],
  ])("should refuse %s", (_, contract) => {
    expect(check(listing({ asset: token(contract) }))).toBe("contract");
  });

  it.each<[string, Partial<ListingIntent>]>([
    ["paid to somebody else", { beneficiary: OTHER }],
    ["for more than one use", { uses: 2 }],
    ["priced in USD", { price: { kind: "usdPegged", wei: PRICE } }],
    ["for free", { price: { kind: "free" } }],
    ["for nothing", { price: { kind: "mana", wei: 0n } }],
    ["over the ceiling", { price: { kind: "mana", wei: OFFERS_CEILING + 1n } }],
  ])("should refuse one %s", (_, over) => {
    expect(check(listing(over))).toBe("intent");
  });

  it("should refuse another chain, an older marketplace and any other date", () => {
    expect(check(listing(), undefined, CHAIN.SEPOLIA)).toBe("chain");
    expect(check(listing({ chainId: CHAIN.POLYGON }), undefined, CHAIN.POLYGON)).toBe("chain");
    expect(check(listing(), typed(listing(), { market: deployedOffChainMarketplaces(CHAIN_ID)[1]! }))).toBe("domain");
    expect(check(listing(), typed(listing(), { expiration: BigInt(UNTIL / 1000 - 1) }))).toBe("expiration");
    expect(check(listing(), typed(listing(), { expiration: BigInt(UNTIL / 1000 + 1) }))).toBe("expiration");
  });

  it("should refuse typed data of another price, token or account", () => {
    expect(check(listing(), typed(listing({ price: { kind: "mana", wei: PRICE - 1n } })))).toBe("received");
    expect(check(listing(), typed(listing({ beneficiary: OTHER })))).toBe("received");
    expect(check(listing(), typed(listing({ asset: token(land, 8n) })))).toBe("sent");
  });

  it("should refuse a bid", () => {
    expect(check({ kind: "bid" } as never, typed(listing()))).toBe("kind");
  });
});
