import { describe, expect, it } from "vitest";
import { chainSalt, DOMAIN_TYPES, IntentMismatchError, isContractSignature, readMetaTransaction, type MismatchReason } from "./intentParts";

const ACCOUNT = "0x00000000000000000000000000000000000000a1";
const CHAIN_ID = 137;
/** Two contracts a meta-transaction may be for: one with its call under `functionSignature`, one with none. */
const COLLECTION = { address: "0x00000000000000000000000000000000000000c1", name: "Decentraland Collection", version: "2", field: "functionSignature" as const };
const PLAIN = { address: "0x00000000000000000000000000000000000000c2", name: "Plain", version: "1", field: null };
const CALL = `0xA22CB465${"0".repeat(128)}`;

type Json = Record<string, any>;

describe("isContractSignature", () => {
  const r = "11".repeat(32);
  const half = "7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0";
  it.each([
    ["one that ends in 27", `0x${r}${r}1b`, true],
    ["one that ends in 28, in capitals", `0x${r}${r}1C`, true],
    ["one whose s is half the order", `0x${r}${half}1b`, true],
    ["one whose s is just past it", `0x${r}${half.slice(0, -1)}11b`, false],
    ["one that ends in 0", `0x${r}${r}00`, false],
    ["one that ends in 1", `0x${r}${r}01`, false],
    ["a compact one, of 64 bytes", `0x${r}${r}`, false],
    ["one with more bytes", `0x${r}${r}1b1b`, false],
    ["none", "0x", false],
  ])("should tell %s", (_, signature, reads) => expect(isContractSignature(signature)).toBe(reads));
});

/** A meta-transaction for the collection, as the Shop's senders build it. */
function metaTx(over: { domain?: Json; types?: Json; message?: Json; primaryType?: string } = {}): Json {
  return {
    primaryType: over.primaryType ?? "MetaTransaction",
    domain: { name: COLLECTION.name, version: COLLECTION.version, verifyingContract: COLLECTION.address, salt: chainSalt(CHAIN_ID), ...over.domain },
    types: over.types ?? {
      EIP712Domain: [...DOMAIN_TYPES],
      MetaTransaction: [
        { name: "nonce", type: "uint256" },
        { name: "from", type: "address" },
        { name: "functionSignature", type: "bytes" },
      ],
    },
    message: { nonce: "7", from: ACCOUNT, functionSignature: CALL, ...over.message },
  };
}

const read = (typed: Json, domainType: "declared" | "derived" = "declared") => readMetaTransaction(typed, [PLAIN, COLLECTION], (c) => c.field, CHAIN_ID, ACCOUNT, domainType);

function reason(typed: Json, domainType: "declared" | "derived" = "declared"): MismatchReason | null {
  try {
    read(typed, domainType);
    return null;
  } catch (error) {
    if (error instanceof IntentMismatchError) return error.reason;
    throw error;
  }
}

describe("readMetaTransaction", () => {
  it("answers the call, lowercased, and the contract the domain names", () => {
    expect(read(metaTx())).toEqual({ contract: COLLECTION, call: CALL.toLowerCase() });
    // The account and the contract in any case, a nonce as a number or the largest a uint256 holds.
    expect(read(metaTx({ domain: { verifyingContract: COLLECTION.address.toUpperCase().replace("0X", "0x") }, message: { from: ACCOUNT.toUpperCase().replace("0X", "0x"), nonce: 7 } })).contract).toBe(COLLECTION);
    expect(reason(metaTx({ message: { nonce: (2n ** 256n - 1n).toString() } }))).toBeNull();
  });

  it.each<[string, Json, MismatchReason]>([
    ["another primary type", metaTx({ primaryType: "Other" }), "kind"],
    ["a domain with another field", metaTx({ domain: { chainId: CHAIN_ID } }), "domain"],
    ["a contract it doesn't know", metaTx({ domain: { verifyingContract: "0x00000000000000000000000000000000000000ff" } }), "domain"],
    ["a contract that takes no meta-transaction", metaTx({ domain: { verifyingContract: PLAIN.address, name: PLAIN.name, version: PLAIN.version } }), "domain"],
    ["another name", metaTx({ domain: { name: "Decentraland Collection V3" } }), "domain"],
    ["another version", metaTx({ domain: { version: "1" } }), "domain"],
    ["another chain", metaTx({ domain: { salt: chainSalt(80002) } }), "domain"],
    ["types that aren't a record", metaTx({ types: [] as unknown as Json }), "types"],
    ["another domain type", metaTx({ types: { ...metaTx().types, EIP712Domain: DOMAIN_TYPES.slice(0, 3) } }), "types"],
    ["a type beside the meta-transaction", metaTx({ types: { ...metaTx().types, Other: [{ name: "a", type: "uint256" }] } }), "types"],
    ["the call under the other field", metaTx({ types: { ...metaTx().types, MetaTransaction: [{ name: "nonce", type: "uint256" }, { name: "from", type: "address" }, { name: "functionData", type: "bytes" }] } }), "types"],
    ["a message field more", metaTx({ message: { functionData: CALL } }), "message"],
    ["a negative nonce", metaTx({ message: { nonce: "-1" } }), "message"],
    ["a nonce past a uint256", metaTx({ message: { nonce: (2n ** 256n).toString() } }), "message"],
    ["another account", metaTx({ message: { from: "0x00000000000000000000000000000000000000ee" } }), "from"],
    ["a call that isn't hex", metaTx({ message: { functionSignature: "0xzz" } }), "call"],
    ["a call of half a byte", metaTx({ message: { functionSignature: "0xa22cb465f" } }), "call"],
    ["a call shorter than a selector", metaTx({ message: { functionSignature: "0xa22cb4" } }), "call"],
    ["an empty call", metaTx({ message: { functionSignature: "0x" } }), "call"],
  ])("refuses %s", (_, typed, expected) => {
    expect(reason(typed)).toBe(expected);
    expect(reason(typed, "derived")).toBe(expected);
  });

  it("takes the domain's type left out only where it may be derived", () => {
    const { EIP712Domain: _declared, ...derived } = metaTx().types;
    expect(reason(metaTx({ types: derived }), "declared")).toBe("types");
    expect(reason(metaTx({ types: derived }), "derived")).toBeNull();
  });
});
