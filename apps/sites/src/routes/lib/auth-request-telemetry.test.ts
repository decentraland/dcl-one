import { encodeFunctionData } from "viem";
import { describe, expect, it } from "vitest";

import { COLLECTION_ABI, MANA_ABI } from "./auth-relay-abis";
import {
  acceptCall,
  BUYER,
  creditsCall,
  creditsTypedData,
  MARKETPLACE_V3,
  NOW_SECONDS,
  POLYGON_MANA,
} from "./auth-credits-fixtures";
import { describeRequest, type DescribeContext } from "./auth-request-telemetry";
import type { TransactionRoute } from "./auth-request-route";

// The values these tests expect are upstream's, from auth@e081cc6 classifyRequest.spec.ts and describeClassification:
// registry contract names, `tip` and `gift_candidate`, and the recognition statuses and reasons.
const TO = "0xfef5c99885c3036e591b6e6db52482891834a5f4";
const ETHEREUM_MARKETPLACE_V3 = "0x0f11d0d1671519683bd48abf3dbe779e300941cd";
const OTHER = "0x9999999999999999999999999999999999999999";

function context(overrides: Partial<DescribeContext> = {}): DescribeContext {
  return {
    signer: BUYER,
    relayChainId: 137,
    isWithoutCode: async () => true,
    isCollection: async () => false,
    nowSeconds: NOW_SECONDS,
    ...overrides,
  };
}

const relayed = (kind: "mana" | "collection", functionName: string) =>
  ({
    kind: "relayed",
    contract: { kind, address: TO, name: "Decentraland Collection", version: "2", chainId: 137, abi: [] },
    call: { functionName, args: [], argNames: [], forwardsCall: false },
    to: TO,
    data: "0xa9059cbb",
  }) as unknown as TransactionRoute;

const wallet = { kind: "wallet" } as const;
const send = (tx: Record<string, unknown>, route: TransactionRoute = wallet, ctx = context()) =>
  describeRequest({ method: "eth_sendTransaction", params: [{ from: BUYER, ...tx }], route }, ctx);
const signTyped = (typedData: unknown, ctx = context()) =>
  describeRequest({ method: "eth_signTypedData_v4", params: [BUYER, JSON.stringify(typedData)], route: null }, ctx);

/** A MetaTransaction as decentraland-transactions builds one for a `functionSignature` contract. */
function metaTransaction(
  verifyingContract: string,
  functionSignature: string,
  { chainId = 137, from = BUYER, name = "(PoS) Decentraland MANA", version = "1", calldataField = "functionSignature" } = {},
) {
  return {
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "verifyingContract", type: "address" },
        { name: "salt", type: "bytes32" },
      ],
      MetaTransaction: [
        { name: "nonce", type: "uint256" },
        { name: "from", type: "address" },
        { name: calldataField, type: "bytes" },
      ],
    },
    domain: {
      name,
      version,
      verifyingContract,
      salt: `0x${chainId.toString(16).padStart(64, "0")}`,
    },
    primaryType: "MetaTransaction",
    message: { nonce: 1, from, [calldataField]: functionSignature },
  };
}

const manaTransfer = encodeFunctionData({ abi: MANA_ABI, functionName: "transfer", args: [OTHER, 10n ** 18n] });

describe("describeRequest: a transaction", () => {
  it("names a relayed call by upstream's contract name, and brands it from the call alone", async () => {
    expect(await send({}, relayed("mana", "transfer"))).toEqual({
      kind: "dcl_transaction",
      contractName: "MANAToken",
      functionName: "transfer",
      relayed: true,
      branded: "tip",
    });
    expect(await send({}, relayed("collection", "safeTransferFrom"))).toEqual({
      kind: "dcl_transaction",
      contractName: "ERC721CollectionV2",
      functionName: "safeTransferFrom",
      relayed: true,
      branded: "gift_candidate",
    });
  });

  it("calls a plain transfer one only to an address confirmed without code on the wallet's chain", async () => {
    const checked: number[] = [];
    const onEthereum = context({
      walletChainId: 1,
      isWithoutCode: async (_address, chainId) => {
        checked.push(chainId);
        return true;
      },
    });
    // The request names Polygon, but the wallet gets no chainId and sends on its own: Ethereum is what is checked.
    expect(await send({ to: TO, value: "0x1", chainId: "0x89" }, wallet, onEthereum)).toEqual({ kind: "native_transfer" });
    expect(checked).toEqual([1]);
    // A wallet's chain the page doesn't know leaves the recipient unverified, whatever the request names.
    expect(await send({ to: TO, value: "0x1", chainId: "0x89" })).toEqual({ kind: "unknown_transaction", reason: "unverified_recipient" });
    expect(await send({ to: TO, value: "0x1" }, wallet, context({ walletChainId: 137, isWithoutCode: async () => false }))).toEqual({
      kind: "unknown_transaction",
      reason: "unverified_recipient",
    });
    const unavailable = context({ walletChainId: 137, isWithoutCode: async () => Promise.reject(new Error("rpc down")) });
    expect(await send({ to: TO, value: "0x1" }, wallet, unavailable)).toEqual({
      kind: "unknown_transaction",
      reason: "unverified_recipient",
    });
  });

  it("names another Decentraland contract the wallet sends to as not relayed, and any other as unknown", async () => {
    expect(await send({ to: ETHEREUM_MARKETPLACE_V3, data: acceptCall(), chainId: "0x1" })).toEqual({
      kind: "dcl_transaction",
      contractName: "OffChainMarketplaceV3",
      functionName: "accept",
      relayed: false,
      branded: null,
    });
    expect(await send({ to: TO, data: "0xa9059cbb" })).toEqual({ kind: "unknown_transaction", reason: "unknown_contract" });
  });

  it("refuses unclassified a Decentraland contract call that doesn't decode, or that carries a value", async () => {
    expect(await send({ to: ETHEREUM_MARKETPLACE_V3, data: "0xdeadbeef", chainId: "0x1" })).toBeNull();
    expect(await send({ to: ETHEREUM_MARKETPLACE_V3, data: acceptCall(), chainId: "0x1", value: "0x1" })).toBeNull();
  });
});

describe("describeRequest: typed data", () => {
  it("names a credits purchase recognized from its bytes, whatever the page could check of its charge", async () => {
    expect(await signTyped(creditsTypedData())).toEqual({
      kind: "dcl_meta_transaction",
      contractName: "CreditsManager",
      functionName: "useCredits",
      credits: "recognized",
    });
  });

  it("names a credits call that isn't a purchase the screen stands in for by upstream's reason", async () => {
    expect(await signTyped(creditsTypedData(creditsCall({ customExternalCallSignature: "0x1234" })))).toMatchObject({
      credits: "custom_external_call",
    });
    expect(await signTyped(creditsTypedData(creditsCall({ maxUncreditedValue: 1n })))).toMatchObject({
      credits: "own_wallet_spend",
    });
  });

  it("describes nothing for a credits MetaTransaction upstream refuses: another account's", async () => {
    expect(await signTyped(creditsTypedData(creditsCall(), OTHER))).toBeNull();
  });

  it("names a MetaTransaction for another Decentraland contract with credits unrelated", async () => {
    expect(await signTyped(metaTransaction(POLYGON_MANA, manaTransfer))).toEqual({
      kind: "dcl_meta_transaction",
      contractName: "MANAToken",
      functionName: "transfer",
      credits: "unrelated",
    });
  });

  it("describes nothing for a known contract's MetaTransaction it wouldn't hash, as upstream refuses it", async () => {
    // Another domain name, another struct, extra declared types, and a call MANA doesn't declare.
    expect(await signTyped(metaTransaction(POLYGON_MANA, manaTransfer, { name: "Decentraland MANA" }))).toBeNull();
    expect(await signTyped(metaTransaction(POLYGON_MANA, manaTransfer, { calldataField: "functionData" }))).toBeNull();
    const extra = metaTransaction(POLYGON_MANA, manaTransfer);
    expect(await signTyped({ ...extra, types: { ...extra.types, Mail: [] } })).toBeNull();
    expect(await signTyped(metaTransaction(POLYGON_MANA, "0xdeadbeef"))).toBeNull();
  });

  it("describes nothing for a known contract's MetaTransaction no wallet would sign as declared", async () => {
    const valid = metaTransaction(POLYGON_MANA, manaTransfer);
    // An empty or mistyped domain declaration, and a nonce that can't be hashed.
    expect(await signTyped({ ...valid, types: { ...valid.types, EIP712Domain: [] } })).toBeNull();
    const mistyped = valid.types.EIP712Domain.map((field) => (field.name === "salt" ? { ...field, type: "uint256" } : field));
    expect(await signTyped({ ...valid, types: { ...valid.types, EIP712Domain: mistyped } })).toBeNull();
    expect(await signTyped({ ...valid, message: { ...valid.message, nonce: { n: 1 } } })).toBeNull();
  });

  it("describes nothing for a known contract's MetaTransaction declaring its domain fields in another order", async () => {
    const mana = metaTransaction(POLYGON_MANA, manaTransfer);
    expect(await signTyped({ ...mana, types: { ...mana.types, EIP712Domain: [...mana.types.EIP712Domain].reverse() } })).toBeNull();
    const collection = "0x00000000000000000000000000000000000c011e";
    const ctx = context({ isCollection: async (address) => address.toLowerCase() === collection });
    const giftTransfer = encodeFunctionData({ abi: COLLECTION_ABI, functionName: "transferFrom", args: [BUYER, OTHER, 7n] });
    const gift = metaTransaction(collection, giftTransfer, { name: "Decentraland Collection", version: "2" });
    expect(await signTyped({ ...gift, types: { ...gift.types, EIP712Domain: [...gift.types.EIP712Domain].reverse() } }, ctx)).toBeNull();
  });

  it("keeps an unknown contract's own domain field order", async () => {
    const valid = metaTransaction(TO, manaTransfer);
    expect(await signTyped({ ...valid, types: { ...valid.types, EIP712Domain: [...valid.types.EIP712Domain].reverse() } })).toEqual({
      kind: "unknown_meta_transaction",
      reason: "unknown_contract",
    });
  });

  it("names malformed typed data for a contract Decentraland doesn't know as typed data, not a MetaTransaction", async () => {
    const valid = metaTransaction(TO, manaTransfer);
    expect(await signTyped({ ...valid, types: { ...valid.types, EIP712Domain: [] } })).toEqual({ kind: "unknown_typed_data" });
    expect(await signTyped({ ...valid, message: { ...valid.message, nonce: { n: 1 } } })).toEqual({ kind: "unknown_typed_data" });
  });

  it("describes nothing for a MetaTransaction to a registry contract that doesn't execute them", async () => {
    // The Polygon Forwarder: in the registry, but marked as executing no meta-transactions.
    const forwarder = "0xbf6755a83c0dcdbb2933a96ea778e00b717d7004";
    expect(await signTyped(metaTransaction(forwarder, manaTransfer, { name: "Forwarder", version: "2" }))).toBeNull();
  });

  it("names a MetaTransaction for a factory collection by the collection template", async () => {
    const collection = "0x00000000000000000000000000000000000c011e";
    const ctx = context({ isCollection: async (address) => address.toLowerCase() === collection });
    const giftTransfer = encodeFunctionData({ abi: COLLECTION_ABI, functionName: "transferFrom", args: [BUYER, OTHER, 7n] });
    const collectionDomain = { name: "Decentraland Collection", version: "2" };
    expect(await signTyped(metaTransaction(collection, giftTransfer, collectionDomain), ctx)).toMatchObject({
      kind: "dcl_meta_transaction",
      contractName: "ERC721CollectionV2",
      credits: "unrelated",
    });
    const unavailable = context({ isCollection: async () => Promise.reject(new Error("rpc down")) });
    expect(await signTyped(metaTransaction(collection, giftTransfer, collectionDomain), unavailable)).toBeNull();
  });

  it("gives upstream's reason for a MetaTransaction Decentraland doesn't recognize", async () => {
    expect(await signTyped(metaTransaction(TO, manaTransfer))).toEqual({
      kind: "unknown_meta_transaction",
      reason: "unknown_contract",
    });
    expect(await signTyped(metaTransaction(TO, manaTransfer, { chainId: 1 }))).toEqual({
      kind: "unknown_meta_transaction",
      reason: "other_chain",
    });
    expect(await signTyped(metaTransaction(TO, manaTransfer, { from: OTHER }))).toEqual({
      kind: "unknown_meta_transaction",
      reason: "from_mismatch",
    });
  });

  it("names any other typed data and a personal message by their kind alone", async () => {
    expect(await signTyped({ primaryType: "Mail", types: {}, domain: {}, message: {} })).toEqual({ kind: "unknown_typed_data" });
    expect(await signTyped("not json")).toEqual({ kind: "unknown_typed_data" });
    expect(
      await describeRequest({ method: "personal_sign", params: ["0x48656c6c6f", BUYER], route: null }, context()),
    ).toEqual({ kind: "personal_sign" });
  });

  it("is read on the relay chain of the site: Amoy on the development environment", async () => {
    expect(await signTyped(creditsTypedData(creditsCall(), BUYER, 80002), context({ relayChainId: 80002 }))).toMatchObject({
      contractName: "CreditsManager",
    });
    // Polygon's MANA is no contract on Amoy: unrecognized there.
    expect(await signTyped(metaTransaction(MARKETPLACE_V3, manaTransfer, { chainId: 80002 }), context({ relayChainId: 80002 }))).toEqual({
      kind: "unknown_meta_transaction",
      reason: "unknown_contract",
    });
  });
});
