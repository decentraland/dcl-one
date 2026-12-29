import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeFunctionData, parseEther, zeroHash, type Hex } from "viem";
import { askedToSend, askedToSign, CALLS, type Asked } from "./asked.mts";
import { AMOY_COLLECTION_FACTORY, AMOY_COLLECTION_MANAGER, AMOY_CREDITS_MANAGER, AMOY_FORWARDER, AMOY_MANA, AMOY_OLD_BIDS, AMOY_OLD_MARKET } from "./contracts.mts";
import { cancelCall } from "./direct.mts";
import { expecting, type Stops } from "./evidence.mts";
import { accepts, acceptsTheOldWay, cancels, cancelsTheOldWay, either, inAnyOrder, letsSpendMana, MARKETPLACE, onlyThe, opensSales, payment, publishes, sellsNew, STORE } from "./stops.mts";

const asked = (what: string): Asked => ({ what });
const only = (what: string): Stops => (a) => {
  if (a.what !== what) throw new Error(`not ${what}`);
  return what;
};

describe("either", () => {
  it("takes the first that fits, and says why none does", () => {
    assert.equal(either(only("to buy"), only("to sell"))(asked("to sell")), "to sell");
    assert.throws(() => either(only("to buy"), only("to sell"))(asked("to sign")), /not to buy; or not to sell/);
  });
});

describe("inAnyOrder", () => {
  it("takes each once, whichever comes first", () => {
    const [first, second] = inAnyOrder(only("to buy"), only("to sell"));
    assert.deepEqual([first!(asked("to sell")), second!(asked("to buy"))], ["to sell", "to buy"]);
  });
  it("takes none twice", () => {
    const [first, second] = inAnyOrder(only("to buy"), only("to sell"));
    first!(asked("to sell"));
    assert.throws(() => second!(asked("to sell")), /not to buy/);
  });
});

describe("payment", () => {
  const pays = (gas: boolean) => only(gas ? "to pay the gas" : "to sign");
  it("is one signature, and then the wallet's own transaction only if it comes", () => {
    const relayed = expecting([...payment(pays), only("to list")]);
    relayed.allows(asked("to sign"));
    assert.equal(relayed.left(), 1);
    relayed.allows(asked("to list"));
    assert.equal(relayed.left(), 0);
    const paid = expecting(payment(pays));
    paid.allows(asked("to sign"));
    assert.equal(paid.left(), 0);
    paid.allows(asked("to pay the gas"));
    assert.throws(() => paid.allows(asked("to pay the gas")), /does not expect after the 2 before/);
  });
  it("is never the transaction first", () => assert.throws(() => expecting(payment(pays)).allows(asked("to pay the gas")), /not to sign/));
});

describe("what a creator's wallet is asked", () => {
  const [ME, OTHER, COLLECTION] = ["1", "2", "3"].map((n) => `0x${n.padStart(40, "0")}` as Hex) as [Hex, Hex, Hex];
  /** As the site asks for it: a signature that the relay takes. */
  const by = { from: ME, chain: 80002 };
  const relayed = (contract: string, data: Hex) => askedToSign({ domain: { verifyingContract: contract }, types: {}, primaryType: "MetaTransaction", message: { functionSignature: data } }, by);
  /** `paid`: who the last item pays; the others pay the creator. */
  const creates = (name: string, creator: Hex, items: number, paid = creator, through: [Hex, Hex] = [AMOY_FORWARDER, AMOY_COLLECTION_FACTORY]) =>
    encodeFunctionData({ abi: CALLS, functionName: "createCollection", args: [...through, zeroHash, name, "DCL-HATS", "https://example.com/", creator, Array.from({ length: items }, (_, n) => ({ rarity: "common", price: 0n, beneficiary: n === items - 1 ? paid : creator, metadata: "1:w:Hat::hat:BaseMale" }))] });

  it("publishes its own collection, whole", () => {
    const stops = publishes("Hats", ME, 2);
    assert.equal(stops(relayed(AMOY_COLLECTION_MANAGER, creates("Hats", ME, 2))), "The wallet is asked to publish the collection “Hats”, of 2 new items, with a signature, and declines");
    assert.throws(() => stops(relayed(AMOY_COLLECTION_MANAGER, creates("Caps", ME, 2))), /to publish “Hats”, with 2/);
    assert.throws(() => stops(relayed(AMOY_COLLECTION_MANAGER, creates("Hats", ME, 1))), /to publish “Hats”, with 2/);
    assert.throws(() => stops(relayed(AMOY_COLLECTION_MANAGER, creates("Hats", OTHER, 2))), /as the creator's own/);
    assert.throws(() => stops(relayed(AMOY_COLLECTION_MANAGER, creates("Hats", ME, 2, OTHER))), /nobody else paid/);
    for (const through of [[OTHER, AMOY_COLLECTION_FACTORY], [AMOY_FORWARDER, OTHER]] as [Hex, Hex][]) assert.throws(() => stops(relayed(AMOY_COLLECTION_MANAGER, creates("Hats", ME, 2, ME, through))), /at the site's own address/);
    assert.throws(() => stops(relayed(OTHER, creates("Hats", ME, 2))), /to publish a collection/);
    assert.throws(() => stops(askedToSend({ to: AMOY_COLLECTION_MANAGER, data: creates("Hats", ME, 2) }, by)), /with a signature/);
  });

  it("lets the Collection Manager take the fee, and little more", () => {
    const lets = (mana: string) => relayed(AMOY_MANA, encodeFunctionData({ abi: CALLS, functionName: "approve", args: [AMOY_COLLECTION_MANAGER, parseEther(mana)] }));
    const stops = letsSpendMana(AMOY_COLLECTION_MANAGER, "3", "3.3");
    assert.match(stops(lets("3.03")), /to let the Collection Manager spend its MANA/);
    assert.throws(() => stops(lets("2.9")), /for at least 3 MANA/);
    assert.throws(() => stops(lets("1000")), /for at most 3.3 MANA/);
    assert.match(letsSpendMana(AMOY_COLLECTION_MANAGER, "3")(lets("1000")), /spend its MANA/);
  });

  it("lets Marketplace V3 sell its items, and nobody else", () => {
    const opens = (minters: Hex[], values: boolean[], at: string = COLLECTION) => relayed(at, encodeFunctionData({ abi: CALLS, functionName: "setMinters", args: [minters, values] }));
    const stops = opensSales(COLLECTION);
    assert.match(stops(opens([MARKETPLACE], [true])), /to let Marketplace V3 sell new items of a collection/);
    for (const wrong of [opens([STORE], [true]), opens([MARKETPLACE, OTHER], [true, true]), opens([MARKETPLACE], [false])]) assert.throws(() => stops(wrong), /and nobody else/);
    assert.throws(() => stops(opens([MARKETPLACE], [true], OTHER)), /to let Marketplace V3 sell new items of the collection/);
    const data = encodeFunctionData({ abi: CALLS, functionName: "setMinters", args: [[MARKETPLACE], [true]] });
    assert.throws(() => stops(askedToSend({ to: COLLECTION, data }, by)), /with a signature/);
    for (const values of [[false, false], [true, false]]) assert.match(opens([MARKETPLACE, OTHER], values).what, /to change who may sell new items of a collection/);
  });

  it("puts one item on sale for its Credits", () => {
    const lists = (o: { type?: number; dollars?: string; id?: bigint; paidIn?: string; at?: string; to?: string; gives?: number; gets?: number; only?: object[]; ends?: number; more?: object }) =>
      askedToSign({
        domain: { verifyingContract: o.at ?? MARKETPLACE }, types: {}, primaryType: "Trade",
        message: {
          checks: { expiration: o.ends ?? 4102444800, uses: 100, externalChecks: o.only ?? [], ...o.more },
          sent: Array.from({ length: o.gives ?? 1 }, () => ({ assetType: 4, contractAddress: COLLECTION, value: o.id ?? 2n })),
          received: Array.from({ length: o.gets ?? 1 }, () => ({ assetType: o.type ?? 2, contractAddress: o.paidIn ?? AMOY_MANA, value: parseEther(o.dollars ?? "1"), beneficiary: o.to ?? ME })),
        },
      }, by);
    const stops = sellsNew({ contract: COLLECTION, itemId: "2" }, 10, 100);
    assert.match(stops(lists({})), /to sign a listing of item 2 for \$1 in MANA.* It would end on 2100-01-01$/);
    for (const ends of [4102444801, Math.floor(Date.now() / 1000) - 1, 0]) assert.throws(() => stops(lists({ ends })), /with an end date to come/);
    for (const wrong of [lists({ dollars: "0.1" }), lists({ type: 1 }), lists({ paidIn: OTHER }), lists({ gets: 2 })]) assert.throws(() => stops(wrong), /for 10 Credits/);
    assert.throws(() => stops(lists({ gives: 2 })), /about the item on the screen/);
    assert.throws(() => stops(lists({ to: OTHER })), /own account to get the MANA/);
    assert.throws(() => stops(lists({ only: [{ contractAddress: OTHER }] })), /on no other condition/);
    assert.throws(() => stops(lists({ id: 1n })), /about the item on the screen/);
    assert.match(stops(lists({ more: { uses: 1 } })), /declines/);
    for (const uses of [0, 101]) assert.throws(() => stops(lists({ more: { uses } })), /no more than 100 times/);
    for (const more of [{ effective: Math.floor(Date.now() / 1000) + 3600 }, { allowedRoot: `0x${"ab".repeat(32)}` }]) assert.throws(() => stops(lists({ more })), /for anyone to take, from now on/);
    assert.throws(() => stops(lists({ at: AMOY_CREDITS_MANAGER })), /on Marketplace V3/);
  });
});

describe("what goes to the older contracts", () => {
  const [A, B, ITEMS] = ["aa", "bb", "cc"].map((x) => `0x${x.repeat(20)}` as Hex) as [Hex, Hex, Hex];
  const token = { contract: ITEMS, tokenId: "7" };
  const by = { from: A, chain: 80002 };
  const sent = (to: string, data: Hex) => askedToSend({ to, data }, by);
  it("is the listing of that token, taken down on that marketplace", () => {
    const cancel = (to: string, id = 7n) => sent(to, encodeFunctionData({ abi: CALLS, functionName: "cancelOrder", args: [ITEMS, id] }));
    assert.match(cancelsTheOldWay(token)(cancel(AMOY_OLD_MARKET)), /take down the listing of token #7 on the older marketplace/);
    assert.throws(() => cancelsTheOldWay(token)(cancel(AMOY_OLD_MARKET, 8n)), /of the token on the screen/);
    assert.throws(() => cancelsTheOldWay(token)(cancel(MARKETPLACE)), /on the older marketplace/);
  });
  it("is that token, sent to that contract for that offer", () => {
    const [bid, another] = ["11", "22"].map((x) => `0x${x.repeat(32)}` as Hex) as [Hex, Hex];
    const sends = (to: string, data: Hex) => sent(ITEMS, encodeFunctionData({ abi: CALLS, functionName: "safeTransferFrom", args: [A, to as Hex, 7n, data] }));
    const stops = acceptsTheOldWay(token, A, bid);
    assert.match(stops(sends(AMOY_OLD_BIDS, bid)), /transfer token #7/);
    assert.throws(() => stops(sends(AMOY_OLD_BIDS, another)), /for the offer on the screen/);
    assert.throws(() => stops(sends(B, bid)), /from its owner to that contract/);
    assert.throws(() => stops(sent(ITEMS, encodeFunctionData({ abi: CALLS, functionName: "safeTransferFrom", args: [A, AMOY_OLD_BIDS as Hex, 7n] }))), /for the offer on the screen/);
  });
});

describe("a trade that was signed in the run", () => {
  const [A, B, C, ITEMS] = ["aa", "bb", "dd", "cc"].map((x) => `0x${x.repeat(20)}` as Hex) as [Hex, Hex, Hex, Hex];
  const token = { contract: ITEMS, tokenId: "7" };
  const nft = (beneficiary?: Hex) => ({ assetType: "3", contractAddress: ITEMS, value: "7", extra: "0x" as Hex, ...(beneficiary ? { beneficiary } : {}) });
  const mana = (beneficiary?: Hex, price = "1") => ({ assetType: "1", contractAddress: AMOY_MANA as Hex, value: String(parseEther(price)), extra: "0x" as Hex, ...(beneficiary ? { beneficiary } : {}) });
  const trade = (byte: string, sent: object[], received: object[]) => ({
    what: "to sign", contract: MARKETPLACE as Hex, signature: `0x${byte.repeat(65)}` as Hex,
    message: { checks: { uses: "1", expiration: "2000000", effective: "1000000", salt: `0x${byte.repeat(32)}`, contractSignatureIndex: "0", signerSignatureIndex: "0", allowedRoot: zeroHash, externalChecks: [] }, sent, received },
  });
  type Trade = ReturnType<typeof trade>;
  const cancelsIt = (from: Hex, signer: Hex, t: Trade) => askedToSend({ to: MARKETPLACE, data: cancelCall(signer, t) }, { from, chain: 80002 });
  /** `from` takes it, so it gets what the maker gives, as the site writes it. */
  const takes = (from: Hex, signer: Hex, t: Trade) => {
    const [named] = cancelsIt(from, signer, t).call!.args[0] as [{ checks: object; sent: object[] }];
    const data = encodeFunctionData({ abi: CALLS, functionName: "accept", args: [[{ ...named, checks: { ...named.checks, allowedProof: [] }, sent: named.sent.map((a) => ({ ...a, beneficiary: from })) }]] } as never);
    return askedToSend({ to: MARKETPLACE, data }, { from, chain: 80002 });
  };
  it("is the only offer that its owner accepts, whatever another one gives", () => {
    const [ours, theirs] = [trade("11", [mana()], [nft(B)]), trade("22", [mana()], [nft(C)])];
    const [plain, stops] = [accepts("offer", [{ asset: token, price: "1" }], true), onlyThe(() => ({ signer: B, trade: ours }), accepts("offer", [{ asset: token, price: "1" }], true))];
    assert.match(stops(takes(A, B, ours)), /accept/);
    // The same token at the same price, for C.
    assert.match(plain(takes(A, C, theirs)), /accept/);
    assert.throws(() => stops(takes(A, C, theirs)), /isn't about the one that was signed in this run/);
    assert.throws(() => stops(takes(A, B, { ...ours, message: theirs.message })), /isn't about the one/);
    assert.throws(() => onlyThe(() => undefined, plain)(takes(A, B, ours)), /signed no such trade/);
  });
  it("is the only listing that a buyer pays, and it pays its seller", () => {
    const [ours, diverted] = [trade("11", [nft()], [mana(A)]), trade("11", [nft()], [mana(C)])];
    const stops = onlyThe(() => ({ signer: A, trade: ours }), accepts("listing", [{ asset: token, price: "1" }], true));
    assert.match(stops(takes(B, A, ours)), /accept/);
    assert.throws(() => stops(takes(B, A, diverted)), /isn't about the one/);
    assert.throws(() => stops(takes(B, C, ours)), /isn't about the one/);
  });
  it("is the one that comes down: the first price, and then the new one", () => {
    const [first, second] = [trade("11", [nft()], [mana(A)]), trade("22", [nft()], [mana(A, "1.5")])];
    let last = first;
    const stops = onlyThe(() => ({ signer: A, trade: last }), cancels(token, true));
    assert.match(stops(cancelsIt(A, A, first)), /cancel/);
    last = second;
    assert.throws(() => stops(cancelsIt(A, A, first)), /isn't about the one/);
    assert.match(stops(cancelsIt(A, A, second)), /cancel/);
  });
});
