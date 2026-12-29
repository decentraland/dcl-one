import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeFunctionData, erc20Abi, erc721Abi, parseAbi, parseEther } from "viem";
import { asSigned, askedToSend as sends, askedToSign, CALLS, type Asked } from "./asked.mts";
import { AMOY_CREDITS_MANAGER, AMOY_MANA } from "./contracts.mts";
import type { Issued } from "./credits.mts";
import { accepts, buysNew, buysWithCredits, cancels, letsSell, letsSpendMana, MARKETPLACE, once, signs, STORE, stopsMana, transfers, whenRelayIsDown } from "./stops.mts";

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
const BY = { from: ME, chain: 80002 };
const askedToSend = (tx: { to?: string; data?: string }) => sends(tx, BY);
const relayed = (contract: string, functionSignature: string) => askedToSign({ domain: { name: "Any", verifyingContract: contract }, types: {}, primaryType: "MetaTransaction", message: { nonce: "0", from: ME, functionSignature } }, BY);
const signed = (sent: object[], received: object[], more: object = {}) => askedToSign({ domain: { name: "DecentralandMarketplacePolygon", verifyingContract: MARKETPLACE }, types: {}, primaryType: "Trade", message: { checks: { ...checks, ...more }, sent, received } }, BY);
const buy = encodeFunctionData({ abi: TRADES, functionName: "buy", args: [[{ collection: COLLECTION, ids: [3n], prices: [parseEther("1")], beneficiaries: [ME] }]] });

describe("a message to sign", () => {
  const types = { Trade: [{ name: "checks", type: "Checks" }, { name: "sent", type: "Asset[]" }, { name: "pair", type: "uint256[2]" }], Checks: [{ name: "uses", type: "uint256" }], Asset: [{ name: "value", type: "uint256" }] };
  it("is told without what its signature doesn't cover, at any depth", () => {
    const message = { checks: { uses: "1", expiration: "9" }, sent: [{ value: "5", beneficiary: ME }], pair: ["1", "2"], received: [] };
    assert.deepEqual(asSigned({ domain: { name: "Any" }, types, primaryType: "Trade", message }), { domain: { name: "Any" }, types, primaryType: "Trade", message: { checks: { uses: "1" }, sent: [{ value: "5" }], pair: ["1", "2"] } });
  });
  it("keeps what isn't as its type says for the signature to refuse", () => assert.deepEqual(asSigned({ domain: {}, types, primaryType: "Trade", message: { checks: 3, sent: "none" } }).message, { checks: 3, sent: "none" }));
});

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
  /** The credit that the site gave for the item, and a call that pays for it with one. */
  const given: Issued = { salt: word, value: parseEther("1"), expires: 1n, signature: "0x12", most: parseEther("1"), cents: 60, items: [`${COLLECTION}:3`] };
  const pays = ({ inside = buy, target = STORE as string, credits = 1, own = "0", salt = word as `0x${string}`, value = "1", expiresAt = 1n, signature = "0x12" as `0x${string}`, most = "1" } = {}) => encodeFunctionData({ abi: CALLS, functionName: "useCredits", args: [{
      credits: Array.from({ length: credits }, () => ({ value: parseEther(value), expiresAt, salt })), creditsSignatures: Array.from({ length: credits }, () => signature),
      externalCall: { target: target as `0x${string}`, selector: inside.slice(0, 10) as `0x${string}`, data: `0x${inside.slice(10)}`, expiresAt: 1n, salt: word },
      customExternalCallSignature: "0x", maxUncreditedValue: parseEther(own), maxCreditedValue: parseEther(most),
  }] });
  const asked = (o?: Parameters<typeof pays>[0], credits: Asked["credits"] = [given]) => ({ ...relayed(AMOY_CREDITS_MANAGER, pays(o)), credits });
  const six = () => 6;
  it("takes a purchase with Credits only for the items on the screen, with one credit and no more MANA than was said", () => {
    const [alone, both] = [buysWithCredits(ME, [{ item, price: "1" }], six), buysWithCredits(ME, [{ item, price: "1" }], six, { mana: "0.7" })];
    passes(alone, asked());
    refuses(alone, asked({ own: "0.1" }), /none of its MANA/);
    refuses(alone, asked({ credits: 2 }), /one credit/);
    refuses(alone, asked({ target: MARKETPLACE }), /the Collection Store/);
    refuses(alone, asked({ inside: "0xdeadbeef" }), /the Collection Store/);
    refuses(buysWithCredits(ME, [{ item, price: "2" }], six), asked(), /each at its price/);
    refuses(buysWithCredits(YOU, [{ item, price: "1" }], six), asked(), /the buyer's own account/);
    refuses(alone, relayed(STORE, buy), /to pay with Credits/);
    refuses(alone, relayed(STORE, pays()), /to pay with Credits/);
    passes(both, asked({ own: "0.7" }));
    refuses(both, asked(), /at most 0.7 MANA/);
    refuses(both, asked({ own: "0.71" }), /at most 0.7 MANA/);
    const gas = buysWithCredits(ME, [{ item, price: "1" }], six, { gas: true });
    passes(gas, { ...askedToSend({ to: AMOY_CREDITS_MANAGER, data: pays() }), credits: [given] });
    refuses(gas, asked(), /pay the gas/);
  });
  it("takes a purchase with Credits only with the credit that the site gave for it in this step, whole", () => {
    const [other, alone] = [`0x${"ab".repeat(32)}` as const, buysWithCredits(ME, [{ item, price: "1" }], six)];
    for (const changed of [{ salt: other }, { value: "2" }, { expiresAt: 2n }, { signature: "0x34" as const }, { most: "2" }]) refuses(alone, asked(changed), /just as it gave it/);
    for (const credits of [undefined, [], [null], [given, null], [given, { ...given, salt: other }]]) refuses(alone, { ...asked(), credits } as Asked, /in this step, and gave only one/);
    // The site answers a request that is made again with the same one.
    passes(alone, asked({}, [given, given]));
    refuses(alone, asked({}, [{ ...given, items: [`${COLLECTION}:4`] }]), /given for the items on the screen/);
    refuses(alone, asked({}, [{ ...given, items: [...given.items, ...given.items] }]), /given for the items on the screen/);
    refuses(alone, asked({}, [{ ...given, cents: 70 }]), /6 Credits, as the screen says, and not of 7/);
    refuses(buysWithCredits(ME, [{ item, price: "1" }], () => NaN), asked(), /no amount of Credits/);
    refuses(alone, asked({ most: "0.9" }, [{ ...given, most: parseEther("0.9") }]), /enough to pay/);
  });
  it("takes the wallet's own transaction, once the relay refuses, only with the credit that it signed for", () => {
    const [signed, sent] = whenRelayIsDown((gas) => buysWithCredits(ME, [{ item, price: "1" }], six, { gas }));
    const [second, transaction] = [`0x${"cd".repeat(32)}` as const, (o?: Parameters<typeof pays>[0]) => askedToSend({ to: AMOY_CREDITS_MANAGER, data: pays(o) })];
    passes(signed!, asked());
    passes(sent!, { ...transaction(), credits: [given] });
    refuses(sent!, { ...transaction({ salt: second }), credits: [given, { ...given, salt: second }] }, /gave only one/);
    refuses(sent!, { ...transaction({ salt: second }), credits: [given] }, /just as it gave it/);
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
  it("takes a listing or an offer only when it can be taken once, on no other condition", () => {
    const check = { contractAddress: YOU, selector: "0x70a08231", value: "0x", required: true };
    for (const [kind, sent, received] of [["listing", [theToken], [manaOf("2")]], ["offer", [manaOf("2")], [theToken]]] as const) {
      for (const more of [{ uses: 100n }, { uses: 0n }, { externalChecks: [check] }]) refuses(signs(kind, token, "2"), signed([...sent], [...received], more), /to be taken once, and on no other condition/);
      const from = (seconds: number) => ({ effective: BigInt(Math.floor(Date.now() / 1000) + seconds) });
      for (const more of [from(29 * 86_400), from(120), { allowedRoot: `0x${"0".repeat(63)}1` }]) refuses(signs(kind, token, "2"), signed([...sent], [...received], more), /for anyone to take, from now on/);
      for (const more of [from(-5), from(5), { allowedRoot: "0x" }]) passes(signs(kind, token, "2"), signed([...sent], [...received], more));
    }
  });
  it("takes a trade only if the wallet itself gets its side of it", () => {
    const to = (one: object, beneficiary: string) => ({ ...one, beneficiary });
    refuses(signs("listing", token, "2"), signed([theToken], [to(manaOf("2"), YOU)]), /the wallet's own account to get the MANA/);
    refuses(signs("offer", token, "2"), signed([manaOf("2")], [to(theToken, YOU)]), /the wallet's own account to get the asset/);
    const accept = (t: object) => relayed(MARKETPLACE, encodeFunctionData({ abi: TRADES, functionName: "accept", args: [[t as typeof listing]] }));
    refuses(accepts("listing", [{ asset: token, price: "2" }], false), accept({ ...listing, sent: [to(theToken, YOU)] }), /own account/);
    refuses(accepts("offer", [{ asset: token, price: "2" }], false), accept({ ...listing, sent: [to(manaOf("2"), YOU)], received: [theToken] }), /own account/);
    // What the other side gets is its own business.
    passes(accepts("listing", [{ asset: token, price: "2" }], false), accept({ ...listing, received: [to(manaOf("2"), YOU)] }));
  });
  it("takes nothing on the other testnet, whatever it is", () => {
    const there = (asked: Asked): Asked => ({ ...asked, by: { from: ME, chain: 11155111 } });
    const accept = encodeFunctionData({ abi: TRADES, functionName: "accept", args: [[listing]] });
    const all: [(a: Asked) => string, Asked][] = [
      [buysNew(ME, [{ item, price: "1" }]), relayed(STORE, buy)],
      [buysNew(ME, [{ item, price: "1" }], true), askedToSend({ to: STORE, data: buy })],
      [accepts("listing", [{ asset: token, price: "2" }], false), relayed(MARKETPLACE, accept)],
      [signs("listing", token, "2"), signed([theToken], [manaOf("2")])],
      [letsSpendMana(STORE, "1"), relayed(AMOY_MANA, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [STORE, parseEther("1")] }))],
    ];
    for (const [stops, asked] of all) {
      passes(stops, asked);
      refuses(stops, there(asked), /on chain 11155111, and this run is on Amoy/);
    }
  });
  it("takes one of a kind once", () => {
    const pays = once(buysNew(ME, [{ item, price: "1" }]));
    refuses(pays, askedToSend({ to: MARKETPLACE, data: "0xdeadbeef" }), /Collection Store/);
    passes(pays, relayed(STORE, buy));
    refuses(pays, relayed(STORE, buy), /only once/);
  });
  it("takes a transfer only of the token, to the address on the screen", () => {
    const transfer = encodeFunctionData({ abi: erc721Abi, functionName: "transferFrom", args: [ME, YOU, BigInt(token.tokenId)] });
    passes(transfers(token, ME, YOU), relayed(COLLECTION, transfer));
    refuses(transfers(token, ME, ME), relayed(COLLECTION, transfer), /address on the screen/);
    passes(letsSell(COLLECTION), relayed(COLLECTION, encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [MARKETPLACE, true] })));
    refuses(letsSell(COLLECTION, false), relayed(COLLECTION, encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [MARKETPLACE, true] })), /stop letting/);
  });
});
