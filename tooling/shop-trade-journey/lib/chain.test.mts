import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeAbiParameters, encodeEventTopics, erc20Abi, erc721Abi, zeroAddress, type Hex, type TransactionReceipt } from "viem";
import { issued, mintsAfter, mintsIn, saleIn } from "./chain.mts";
import { AMOY_MANA } from "./contracts.mts";

const [A, B, FEES, COLLECTION, OTHER] = ["a", "b", "f", "c", "d"].map((c) => `0x${c.repeat(40)}` as Hex) as [Hex, Hex, Hex, Hex, Hex];
const HASH = `0x${"12".repeat(32)}` as Hex;
/** Item 2's token number 7. */
const TOKEN = (2n << 216n) + 7n;

const nft = (address: Hex, from: Hex, to: Hex, tokenId: bigint) => ({ address, topics: encodeEventTopics({ abi: erc721Abi, eventName: "Transfer", args: { from, to, tokenId } }), data: "0x" });
const mana = (from: Hex, to: Hex, value: bigint) => ({ address: AMOY_MANA, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }), data: encodeAbiParameters([{ type: "uint256" }], [value]) });
const receipt = (...logs: object[]) => ({ transactionHash: HASH, blockNumber: 5n, logs: logs.map((l) => ({ ...l, transactionHash: HASH, blockNumber: 5n })) }) as unknown as TransactionReceipt;

describe("mintsIn", () => {
  it("finds the collection's tokens minted to the buyer, each with its item", () =>
    assert.deepEqual(mintsIn([receipt(nft(COLLECTION, zeroAddress, A, TOKEN), nft(COLLECTION, zeroAddress, A, 1n))], COLLECTION, A).map((t) => [t.itemId, t.tokenId]), [["2", String(TOKEN)], ["0", "1"]]));
  it("leaves out transfers, other buyers and other collections", () =>
    assert.deepEqual(mintsIn([receipt(nft(COLLECTION, B, A, 1n), nft(COLLECTION, zeroAddress, B, 2n), nft(OTHER, zeroAddress, A, 3n))], COLLECTION, A), []));
});

describe("mintsAfter", () => {
  it("asks for what the buyer got of the collection past a block, and reads it as a receipt's", async () => {
    let asked: object | undefined;
    const getContractEvents = async (q: object) => ((asked = q), receipt(nft(COLLECTION, zeroAddress, A, TOKEN), nft(COLLECTION, B, A, 1n)).logs);
    assert.deepEqual((await mintsAfter({ getContractEvents } as never, COLLECTION, A, 9n)).map((t) => [t.itemId, t.hash]), [["2", HASH]]);
    const { address, args, fromBlock } = asked as { address: string; args: object; fromBlock: bigint };
    assert.deepEqual([address, args, fromBlock], [COLLECTION, { from: zeroAddress, to: A }, 10n]);
  });
});

describe("issued", () => {
  it("is the number the Shop shows, and the item", () => assert.deepEqual([issued({ contract: COLLECTION, tokenId: String(TOKEN) }), issued({ contract: COLLECTION, tokenId: "15" })], ["#7 of item 2", "#15 of item 0"]));
});

describe("saleIn", () => {
  const token = { contract: COLLECTION, tokenId: "7" };
  it("adds up all the buyer paid and what reached the seller", () =>
    assert.deepEqual(saleIn([receipt(mana(B, A, 975n), mana(B, FEES, 25n), nft(COLLECTION, A, B, 7n))], token, A, B, AMOY_MANA), { hash: HASH, paid: 1000n, received: 975n }));
  it("follows a token by way of the contract that it is known to go through, and by no other way", () => {
    const by = (via: string | undefined, ...path: Hex[]) => saleIn([receipt(mana(B, A, 1000n), ...path.slice(1).map((to, n) => nft(COLLECTION, path[n]!, to, 7n)))], token, A, B, AMOY_MANA, via)?.received;
    assert.deepEqual([by(OTHER, A, OTHER, B), by(undefined, A, B)], [1000n, 1000n]);
    const wrong: [string | undefined, ...Hex[]][] = [[OTHER, A, OTHER], [OTHER, A, FEES, B], [OTHER, A, B], [undefined, A, OTHER, B], [undefined, B, A], [undefined, A, B, FEES], [OTHER, A, OTHER, B, FEES], [undefined, A, B, A]];
    for (const [via, ...path] of wrong) assert.equal(by(via, ...path), undefined, path.join());
    // Out of order, and with a step missing between them.
    for (const [one, two] of [[nft(COLLECTION, OTHER, B, 7n), nft(COLLECTION, A, OTHER, 7n)], [nft(COLLECTION, A, FEES, 7n), nft(COLLECTION, OTHER, B, 7n)]] as const) assert.equal(saleIn([receipt(one, two)], token, A, B, AMOY_MANA, OTHER), undefined);
  });
  it("is nothing for another token, or one that went the other way", () =>
    assert.equal(saleIn([receipt(mana(B, A, 975n), nft(COLLECTION, A, B, 8n)), receipt(nft(COLLECTION, B, A, 7n))], token, A, B, AMOY_MANA), undefined));
  it("counts no other contract's amounts as MANA", () =>
    assert.equal(saleIn([receipt(mana(B, A, 975n), nft(COLLECTION, A, B, 7n))], token, A, B, OTHER as Hex)?.paid ?? 0n, 0n));
});
