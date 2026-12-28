import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeFunctionData, erc20Abi, erc721Abi, parseAbi, parseEther } from "viem";
import { askedToSend, askedToSign } from "./asked.mts";
import { AMOY_MANA } from "./contracts.mts";
import { accepts, buysNew, cancels, letsSell, letsSpendMana, MARKETPLACE, signs, STORE, stopsMana, transfers } from "./stops.mts";

const COLLECTION = `0x${"c0".repeat(20)}` as const;
const [ME, YOU] = [`0x${"aa".repeat(20)}`, `0x${"bb".repeat(20)}`] as const;
const token = { contract: COLLECTION, tokenId: String((1n << 216n) + 7n) };
const item = { contract: COLLECTION, itemId: "3" };
const TRADES = parseAbi([
  "struct ExternalCheck { address contractAddress; bytes4 selector; bytes value; bool required; }",
  "struct Checks { uint256 uses; uint256 expiration; uint256 effective; bytes32 salt; uint256 contractSignatureIndex; uint256 signerSignatureIndex; bytes32 allowedRoot; bytes32[] allowedProof; ExternalCheck[] externalChecks; }",
  "struct Asset { uint256 assetType; address contractAddress; uint256 value; address beneficiary; bytes extra; }",
  "struct Trade { address signer; bytes signature; Checks checks; Asset[] sent; Asset[] received; }",
  "struct ItemToBuy { address collection; uint256[] ids; uint256[] prices; address[] beneficiaries; }",
  "function accept(Trade[] trades)",
  "function cancelSignature(Trade[] trades)",
  "function buy(ItemToBuy[] items)",
]);
const word = `0x${"00".repeat(32)}` as const;
const side = (assetType: bigint, contractAddress: `0x${string}`, value: bigint) => ({ assetType, contractAddress, value, beneficiary: ME, extra: "0x" as const });
const theToken = side(3n, COLLECTION, BigInt(token.tokenId));
const manaOf = (amount: string) => side(1n, AMOY_MANA, parseEther(amount));
const checks = { uses: 1n, expiration: BigInt(Math.floor(Date.now() / 1000) + 30 * 86_400), effective: 0n, salt: word, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: word, allowedProof: [], externalChecks: [] };
const listing = { signer: YOU, signature: "0x12" as const, checks, sent: [theToken], received: [manaOf("2")] };
const relayed = (contract: string, functionSignature: string) => askedToSign({ domain: { name: "Any", verifyingContract: contract }, types: {}, primaryType: "MetaTransaction", message: { nonce: "0", from: ME, functionSignature } });
const signed = (sent: object[], received: object[]) => askedToSign({ domain: { name: "DecentralandMarketplacePolygon", verifyingContract: MARKETPLACE }, types: {}, primaryType: "Trade", message: { checks, sent, received } });
const buy = encodeFunctionData({ abi: TRADES, functionName: "buy", args: [[{ collection: COLLECTION, ids: [3n], prices: [parseEther("1")], beneficiaries: [ME] }]] });

describe("what a wallet is asked", () => {
  it("is told by what the call or the signature does", () => {
    assert.equal(relayed(AMOY_MANA, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [STORE, 5n] })).what, "to let the Collection Store spend its MANA, with a signature");
    assert.equal(relayed(STORE, buy).what, "to buy a new item for 1 MANA, with a signature");
    assert.equal(askedToSend({ to: STORE, data: buy }).what, "to buy a new item for 1 MANA, and to pay the gas");
    assert.equal(signed([theToken], [manaOf("2")]).what, "to sign a listing of token #7 for 2 MANA");
    assert.equal(signed([manaOf("2")], [theToken]).what, "to sign an offer of 2 MANA for token #7");
    assert.equal(askedToSend({ to: MARKETPLACE, data: encodeFunctionData({ abi: TRADES, functionName: "accept", args: [[listing]] }) }).what, "to accept a signed trade: 2 MANA for token #7, and to pay the gas");
  });
  it("still has words for a call it doesn't know", () => {
    assert.equal(askedToSend({ to: MARKETPLACE, data: "0xdeadbeef" }).what, "to call Marketplace V3, and to pay the gas");
    assert.equal(askedToSend({}).what, "to call undefined, and to pay the gas");
  });
});

describe("where a run that sends nothing ends", () => {
  const passes = (stops: (a: ReturnType<typeof askedToSend>) => string, asked: ReturnType<typeof askedToSend>) => assert.match(stops(asked), /^The wallet is asked .*and declines/);
  const refuses = (stops: (a: ReturnType<typeof askedToSend>) => string, asked: ReturnType<typeof askedToSend>, why: RegExp) => assert.throws(() => stops(asked), why);

  it("takes a permission only for the contract and the amount it needs, paid by the relay", () => {
    const approve = (spender: `0x${string}`, wei: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, wei] });
    passes(letsSpendMana(STORE, "1"), relayed(AMOY_MANA, approve(STORE, parseEther("1"))));
    refuses(letsSpendMana(STORE, "1"), relayed(AMOY_MANA, approve(YOU, parseEther("1"))), /the Collection Store/);
    refuses(letsSpendMana(STORE, "1"), relayed(AMOY_MANA, approve(STORE, 1n)), /at least 1 MANA/);
    refuses(letsSpendMana(STORE, "1"), askedToSend({ to: AMOY_MANA, data: approve(STORE, parseEther("1")) }), /with a signature/);
    passes(stopsMana(STORE), relayed(AMOY_MANA, approve(STORE, 0n)));
    refuses(stopsMana(STORE), relayed(AMOY_MANA, approve(STORE, 1n)), /stop letting/);
  });
  it("takes a purchase only of the items on the screen, at their price", () => {
    passes(buysNew(ME, [{ item, price: "1" }]), relayed(STORE, buy));
    refuses(buysNew(ME, [{ item, price: "2" }]), relayed(STORE, buy), /each at its price/);
    refuses(buysNew(ME, [{ item: { ...item, itemId: "4" }, price: "1" }]), relayed(STORE, buy), /each at its price/);
    refuses(buysNew(ME, [{ item, price: "1" }], true), relayed(STORE, buy), /pay the gas/);
    passes(buysNew(ME, [{ item, price: "1" }], true), askedToSend({ to: STORE, data: buy }));
    refuses(buysNew(YOU, [{ item, price: "1" }]), relayed(STORE, buy), /the buyer's own account/);
  });
  it("takes a signed trade only for its token and its price, whichever side accepts", () => {
    const accept = (t: object) => encodeFunctionData({ abi: TRADES, functionName: "accept", args: [[t as typeof listing]] });
    passes(accepts("listing", [{ asset: token, price: "2" }], false), relayed(MARKETPLACE, accept(listing)));
    refuses(accepts("listing", [{ asset: token, price: "1" }], false), relayed(MARKETPLACE, accept(listing)), /at 1 MANA/);
    refuses(accepts("offer", [{ asset: token, price: "2" }], false), relayed(MARKETPLACE, accept(listing)), /at 2 MANA/);
    passes(accepts("offer", [{ asset: token, price: "2" }], true), askedToSend({ to: MARKETPLACE, data: accept({ ...listing, sent: [manaOf("2")], received: [theToken] }) }));
    // The same amount in another contract, and a second token beside the one on the screen.
    refuses(accepts("listing", [{ asset: token, price: "2" }], false), relayed(MARKETPLACE, accept({ ...listing, received: [side(1n, COLLECTION, parseEther("2"))] })), /at 2 MANA/);
    refuses(accepts("listing", [{ asset: token, price: "2" }], false), relayed(MARKETPLACE, accept({ ...listing, sent: [theToken, side(3n, COLLECTION, 1n)] })), /at 2 MANA/);
    passes(cancels(token), relayed(MARKETPLACE, encodeFunctionData({ abi: TRADES, functionName: "cancelSignature", args: [[listing]] })));
    refuses(cancels({ ...token, tokenId: "1" }), relayed(MARKETPLACE, encodeFunctionData({ abi: TRADES, functionName: "cancelSignature", args: [[listing]] })), /token on the screen/);
  });
  it("takes a listing or an offer only as it was filled in", () => {
    passes(signs("listing", token, "2"), signed([theToken], [manaOf("2")]));
    refuses(signs("listing", token, "3"), signed([theToken], [manaOf("2")]), /for 3 MANA/);
    refuses(signs("offer", token, "2"), signed([theToken], [manaOf("2")]), /token on the screen/);
    refuses(signs("listing", token, "2"), signed([theToken], [side(1n, COLLECTION, parseEther("2"))]), /for 2 MANA/);
    passes(signs("offer", token, "2"), signed([manaOf("2")], [theToken]));
  });
  it("takes a transfer only of the token, to the address on the screen", () => {
    const transfer = encodeFunctionData({ abi: erc721Abi, functionName: "transferFrom", args: [ME, YOU, BigInt(token.tokenId)] });
    passes(transfers(token, ME, YOU), relayed(COLLECTION, transfer));
    refuses(transfers(token, ME, ME), relayed(COLLECTION, transfer), /address on the screen/);
    passes(letsSell(COLLECTION), relayed(COLLECTION, encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [MARKETPLACE, true] })));
    refuses(letsSell(COLLECTION, false), relayed(COLLECTION, encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [MARKETPLACE, true] })), /stop letting/);
  });
});
