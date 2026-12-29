import { describe, expect, it } from "vitest";

import { CHAIN } from "../../model/chain";
import { latestOffChainMarketplace, manaToken } from "./contracts";
import { IntentMismatchError } from "./intentParts";
import { intentClass } from "./resaleIntent";
import type { OnChainTrade, OnChainTradeAsset } from "./sendIntent";
import type { SigningIntent, TradeCancelIntent } from "./signingIntent";

const ACCOUNT = "0x00000000000000000000000000000000000000a1";
const COLLECTION = "0x00000000000000000000000000000000000000c0";
const OTHER = "0x00000000000000000000000000000000000000d0";
const ZERO = `0x${"0".repeat(40)}` as const;
const CHAIN_ID = CHAIN.POLYGON;
const MARKET = latestOffChainMarketplace(CHAIN_ID);
const MANA = manaToken(CHAIN_ID).address as `0x${string}`;
const PRICE = 100n * 10n ** 18n;

const leg = (assetType: bigint, contractAddress: string, value: bigint, beneficiary: string = ZERO): OnChainTradeAsset => ({
  assetType,
  contractAddress: contractAddress as `0x${string}`,
  value,
  beneficiary: beneficiary as `0x${string}`,
  extra: "0x",
});
const token = (id = 42n, contract = COLLECTION) => leg(3n, contract, id);
const item = (id = 7n) => leg(4n, COLLECTION, id);
const mana = (wei = PRICE, assetType = 1n, contract: string = MANA) => leg(assetType, contract, wei, ACCOUNT);

const trade = (sent: OnChainTradeAsset[], received: OnChainTradeAsset[]): OnChainTrade => ({
  signer: ACCOUNT,
  signature: `0x${"ab".repeat(65)}`,
  checks: {
    uses: 1n,
    expiration: 1_800_000_000n,
    effective: 0n,
    salt: `0x${"5a".repeat(32)}`,
    contractSignatureIndex: 0n,
    signerSignatureIndex: 0n,
    allowedRoot: `0x${"0".repeat(64)}`,
    allowedProof: [],
    externalChecks: [],
  },
  sent,
  received,
});
const cancelOf = (t: OnChainTrade): TradeCancelIntent => ({ kind: "tradeCancel", account: ACCOUNT, chainId: CHAIN_ID, venue: MARKET.address, trade: t });

describe("when the in-app signer classifies an email account's confirmed intent", () => {
  describe("and it is a marketplace's permission over a collection", () => {
    it("should be a resale's permission step, whatever marketplace or collection it names", () => {
      const grant: SigningIntent = { kind: "operatorGrant", account: ACCOUNT, chainId: CHAIN_ID, registry: COLLECTION.toUpperCase().replace("0X", "0x"), operator: MARKET.address };
      expect(intentClass(grant)).toEqual({ kind: "resale", step: "grant", chainId: CHAIN_ID, contract: COLLECTION, tokenId: null });
      expect(intentClass({ ...grant, operator: OTHER })).toMatchObject({ kind: "resale", step: "grant" });
    });
  });

  describe("and it is a listing", () => {
    const base = { kind: "listing", account: ACCOUNT, chainId: CHAIN_ID, price: { kind: "mana", wei: PRICE }, beneficiary: ACCOUNT, uses: 1, expiresAtMs: 1_800_000_000_000 } as const;

    it("should be a resale's listing step for a token", () => {
      expect(intentClass({ ...base, asset: { kind: "token", contract: COLLECTION, tokenId: 42n } })).toEqual({ kind: "resale", step: "list", chainId: CHAIN_ID, contract: COLLECTION, tokenId: 42n });
    });

    it("should be an existing path for a collection item (a primary listing)", () => {
      expect(intentClass({ ...base, asset: { kind: "item", contract: COLLECTION, itemId: 7n } })).toEqual({ kind: "existing" });
    });
  });

  describe("and it takes a token's on-chain order down", () => {
    it("should be a resale's cancellation step, whatever book it names", () => {
      const cancel: SigningIntent = { kind: "orderCancel", account: ACCOUNT, chainId: CHAIN_ID, venue: OTHER, contract: COLLECTION.toUpperCase().replace("0X", "0x"), tokenId: 42n };
      expect(intentClass(cancel)).toEqual({ kind: "resale", step: "cancel", chainId: CHAIN_ID, contract: COLLECTION, tokenId: 42n });
    });
  });

  describe("and it cancels a signed trade", () => {
    it("should be an existing path for a bid: the chain's MANA, or a stored bid's MANA priced in USD, for one token or one item", () => {
      expect(intentClass(cancelOf(trade([leg(2n, MANA, PRICE)], [leg(3n, COLLECTION, 42n, ACCOUNT)])))).toEqual({ kind: "existing" });
      expect(intentClass(cancelOf(trade([leg(2n, MANA, PRICE)], [leg(4n, COLLECTION, 7n, ACCOUNT)])))).toEqual({ kind: "existing" });
      expect(intentClass(cancelOf(trade([leg(2n, OTHER, PRICE)], [leg(3n, COLLECTION, 42n, ACCOUNT)])))).toEqual({ kind: "existing" });
      expect(() => intentClass(cancelOf(trade([leg(2n, OTHER, PRICE)], [leg(1n, MANA, PRICE)])))).toThrow(IntentMismatchError);
      expect(intentClass(cancelOf(trade([leg(1n, MANA, PRICE)], [leg(3n, COLLECTION, 42n, ACCOUNT)])))).toEqual({ kind: "existing" });
      expect(intentClass(cancelOf(trade([leg(1n, MANA, PRICE)], [leg(4n, COLLECTION, 7n, ACCOUNT)])))).toEqual({ kind: "existing" });
    });

    it("should be an existing path for a primary listing: one collection item for MANA, or MANA priced in USD", () => {
      expect(intentClass(cancelOf(trade([item()], [mana()])))).toEqual({ kind: "existing" });
      expect(intentClass(cancelOf(trade([item()], [mana(PRICE, 2n)])))).toEqual({ kind: "existing" });
      expect(intentClass(cancelOf(trade([item()], [mana(0n, 1n)])))).toEqual({ kind: "existing" });
    });

    it("should be a resale's cancellation step for one token sent for the chain's MANA, or MANA priced in USD, naming that token", () => {
      for (const price of [mana(), mana(PRICE, 2n)]) {
        expect(intentClass(cancelOf(trade([token(42n)], [price])))).toEqual({ kind: "resale", step: "cancel", chainId: CHAIN_ID, contract: COLLECTION, tokenId: 42n });
      }
    });

    it.each([
      ["no leg sent", trade([], [mana()])],
      ["no leg received", trade([token()], [])],
      ["two tokens sent", trade([token(1n), token(2n)], [mana()])],
      ["a token and MANA received", trade([token()], [mana(), mana()])],
      ["a token for another ERC20 priced in USD", trade([token()], [mana(PRICE, 2n, OTHER)])],
      ["a token for another ERC20", trade([token()], [mana(PRICE, 1n, OTHER)])],
      ["a token for a token", trade([token(1n)], [leg(3n, OTHER, 2n, ACCOUNT)])],
      ["MANA for MANA", trade([leg(1n, MANA, PRICE)], [mana()])],
      ["another ERC20 for a token", trade([leg(1n, OTHER, PRICE)], [leg(3n, COLLECTION, 42n, ACCOUNT)])],
      ["an item for a token", trade([item()], [leg(3n, OTHER, 2n, ACCOUNT)])],
    ])("should refuse a trade of no known shape: %s", (_, t) => {
      expect(() => intentClass(cancelOf(t))).toThrow(IntentMismatchError);
    });

    it("should read the legs' numbers as the signer hashes them: decimal strings and numbers too, as Create's trades carry them", () => {
      const loose = (l: OnChainTradeAsset, as: (n: bigint) => unknown) => ({ ...l, assetType: as(l.assetType), value: as(l.value) }) as unknown as OnChainTradeAsset;
      for (const as of [String, Number] as const) {
        expect(intentClass(cancelOf(trade([loose(item(), as)], [loose(mana(PRICE, 2n), String)])))).toEqual({ kind: "existing" });
        expect(intentClass(cancelOf(trade([loose(leg(1n, MANA, PRICE), String)], [loose(token(), as)])))).toEqual({ kind: "existing" });
        expect(intentClass(cancelOf(trade([loose(token(42n), as)], [loose(mana(), String)])))).toEqual({ kind: "resale", step: "cancel", chainId: CHAIN_ID, contract: COLLECTION, tokenId: 42n });
      }
      expect(() => intentClass(cancelOf(trade([loose(token(), () => "3.0")], [mana()])))).toThrow(IntentMismatchError);
      expect(() => intentClass(cancelOf(trade([loose(token(), () => -3)], [mana()])))).toThrow(IntentMismatchError);
    });

    it("should read the MANA of the cancellation's own chain", () => {
      const amoy = { ...cancelOf(trade([token()], [mana()])), chainId: CHAIN.AMOY };
      expect(() => intentClass(amoy)).toThrow(IntentMismatchError);
      const amoyMana = manaToken(CHAIN.AMOY).address;
      expect(intentClass({ ...amoy, trade: trade([token()], [mana(PRICE, 1n, amoyMana)]) })).toMatchObject({ kind: "resale", step: "cancel", chainId: CHAIN.AMOY });
    });
  });

  it("should be a resale's acceptance step for an offer on one token, and refuse any other shape", () => {
    const acceptOf = (t: OnChainTrade): SigningIntent => ({ kind: "offerAccept", account: ACCOUNT, chainId: CHAIN_ID, venue: MARKET.address, trade: t });
    expect(intentClass(acceptOf(trade([mana()], [token(42n)])))).toEqual({ kind: "resale", step: "accept", chainId: CHAIN_ID, contract: COLLECTION, tokenId: 42n });
    for (const received of [[], [item()], [token(1n), token(2n)]]) expect(() => intentClass(acceptOf(trade([mana()], received)))).toThrow(IntentMismatchError);
  });

  it("should leave every other kind to its existing path", () => {
    const bid: SigningIntent = { kind: "bid", account: ACCOUNT, chainId: CHAIN_ID, asset: { kind: "token", contract: COLLECTION, tokenId: 42n }, priceWei: PRICE, expiresAtMs: 1 };
    const transfer: SigningIntent = { kind: "transfer", account: ACCOUNT, chainId: CHAIN_ID, contract: COLLECTION, tokenId: 42n, to: OTHER, call: "safeTransferFrom" };
    expect(intentClass(bid)).toEqual({ kind: "existing" });
    expect(intentClass(transfer)).toEqual({ kind: "existing" });
  });
});
