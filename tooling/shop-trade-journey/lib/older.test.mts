import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeFunctionData, decodeFunctionResult, encodeAbiParameters, encodeEventTopics, encodeFunctionData, erc20Abi, pad, toHex, parseAbi, parseAbiParameters, parseEther, type Abi, type Hex } from "viem";
import { polygonAmoy } from "viem/chains";
import { onceRead } from "./cases-trade.mts";
import { AMOY_MANA, AMOY_OLD_BIDS, AMOY_OLD_MARKET } from "./contracts.mts";
import { Held, Waiting } from "./evidence.mts";
import { isStillIts, makes, older, takesAway } from "./older.mts";
import type { Context, Person } from "./scenarios.mts";

const [A, B, OTHER, ITEMS] = ["aa", "bb", "dd", "cc"].map((x) => `0x${x.repeat(20)}` as Hex) as [Hex, Hex, Hex, Hex];
const token = { contract: ITEMS, tokenId: "7" };
const WRITES = parseAbi([
  "function createOrder(address, uint256, uint256, uint256)", "function cancelOrder(address, uint256)", "function placeBid(address, uint256, uint256, uint256)", "function cancelBid(address, uint256)",
  "function setApprovalForAll(address, bool)",
]);
const EVENTS = parseAbi([
  "event OrderCreated(bytes32 id, uint256 indexed assetId, address indexed seller, address nftAddress, uint256 priceInWei, uint256 expiresAt)",
  "event BidCreated(bytes32 _id, address indexed _tokenAddress, uint256 indexed _tokenId, address indexed _bidder, uint256 _price, uint256 _expiresAt, bytes _fingerprint)",
]);
type Row = { id: bigint; by: Hex; wei: bigint };
/** The older contracts on a chain that keeps each block. `acts`: what a call does instead of being mined at once. */
function chain(orders: Row[] = [], bids: Row[] = []) {
  const blocks: { orders: Row[]; bids: Row[] }[] = [{ orders, bids }];
  const mined = new Map<Hex, object>();
  const calls: string[] = [];
  let ids = 100n;
  let behind = 0;
  const now = () => blocks.at(-1)!;
  const mine = (hash: Hex, next: { orders: Row[]; bids: Row[] }, logs: object[] = [], status = "success") => {
    blocks.push(next);
    mined.set(hash, { status, logs, transactionHash: hash, blockNumber: BigInt(blocks.length - 1) });
  };
  const at = { acts: undefined as undefined | ((mineIt: (status?: "reverted") => void, name: string) => void), /** What there is at the end of the block of a call. */ mined: undefined as undefined | ((next: { orders: Row[]; bids: Row[] }) => { orders: Row[]; bids: Row[] }) };
  const person = (name: string, address: Hex) => {
    const wallet = {
      address, sent: [] as Hex[], wanted: [], lost: 0,
      async sendOwn({ to, data }: { to: string; data: Hex }) {
        const { functionName: name, args } = to === AMOY_MANA ? decodeFunctionData({ abi: erc20Abi, data }) : decodeFunctionData({ abi: WRITES, data });
        calls.push(name);
        const hash = `0x${String(calls.length).padStart(64, "0")}` as Hex;
        const { orders, bids } = now();
        const wei = args![2] as bigint;
        const id = pad(toHex(ids), { size: 32 });
        const logs = name === "createOrder" ? [{ address: AMOY_OLD_MARKET, topics: encodeEventTopics({ abi: EVENTS, eventName: "OrderCreated", args: { assetId: 7n, seller: address } }), data: encodeAbiParameters(parseAbiParameters("bytes32, address, uint256, uint256"), [id, ITEMS, wei, 0n]) }]
          : name === "placeBid" ? [{ address: AMOY_OLD_BIDS, topics: encodeEventTopics({ abi: EVENTS, eventName: "BidCreated", args: { _tokenAddress: ITEMS, _tokenId: 7n, _bidder: address } }), data: encodeAbiParameters(parseAbiParameters("bytes32, uint256, uint256, bytes"), [id, wei, 0n, "0x"]) }] : [];
        const next = name === "createOrder" ? { orders: [{ id: ids++, by: address, wei }], bids } : name === "cancelOrder" ? { orders: [], bids }
          : name === "placeBid" ? { orders, bids: [...bids.filter((b) => b.by !== address), { id: ids++, by: address, wei }] } : name === "cancelBid" ? { orders, bids: bids.filter((b) => b.by !== address) } : now();
        wallet.sent.push(hash);
        if (at.acts) at.acts((status) => mine(hash, status === "reverted" ? now() : at.mined?.(next) ?? next, logs, status), name);
        else mine(hash, at.mined?.(next) ?? next, logs);
        return hash;
      },
    };
    return { name, address, wallet, relay: [], relayed: [] } as unknown as Person;
  };
  const word = (x: string | bigint) => (typeof x === "bigint" ? x.toString(16) : x.slice(2)).padStart(64, "0");
  const client = {
    chain: polygonAmoy,
    getBlockNumber: async () => BigInt(blocks.length - 1 - (behind > 0 ? behind-- : 0)),
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => mined.get(hash) ?? Promise.reject(new Error("Timed out while waiting for the transaction")),
    // What the contracts on Amoy answer, read as the code that asks says.
    readContract: async ({ abi, functionName, args, blockNumber }: { abi: Abi; functionName: string; args: unknown[]; blockNumber?: bigint }) => {
      if (functionName === "allowance") return 0n;
      if (functionName === "isApprovedForAll") return false;
      const { orders, bids } = blocks[Number(blockNumber)]!;
      const row = functionName === "orderByAssetId" ? orders[0] : bids[Number(args[2])];
      const words = functionName === "orderByAssetId" ? [row?.id ?? 0n, row?.by ?? 0n, ITEMS, row?.wei ?? 0n, 0n] : functionName === "bidCounterByToken" ? [BigInt(bids.length)] : [row!.id, row!.by, row!.wei, 0n];
      return decodeFunctionResult({ abi, functionName, data: `0x${words.map(word).join("")}` });
    },
  };
  const [a, b] = [person("A", A), person("B", B)];
  const c = { chain: client, item: { contract: ITEMS, itemId: "0" }, a, b } as unknown as Context;
  return { c, a, b, calls, at, now, goes: (n: number) => void (behind = n), elsewhere: (next: Partial<{ orders: Row[]; bids: Row[] }>) => void blocks.push({ ...now(), ...next }) };
}
/** Asks a few times, and then its time is over. */
const s = { wait: async <T,>(what: string, probe: () => Promise<T | undefined>): Promise<T> => {
  for (let n = 0; n < 5; n++) {
    const got = await probe();
    if (got !== undefined) return got;
  }
  throw new Error(`timed out: ${what}`);
} };
const wei = parseEther("1");
const KINDS = [["listing", "createOrder", "cancelOrder"], ["offer", "placeBid", "cancelBid"]] as const;
/** The fake with `row` there before, and what the run would make. */
const start = (kind: "listing" | "offer", ...before: Row[]) => {
  const on = kind === "listing" ? chain(before) : chain([], before);
  return { ...on, o: older(kind, kind === "listing" ? on.a : on.b, token, "1"), put: (...rows: Row[]) => on.elsewhere(kind === "listing" ? { orders: rows } : { bids: rows }), has: () => on.now()[kind === "listing" ? "orders" : "bids"] };
};

for (const [kind, creates, cancels] of KINDS) describe(`${kind === "listing" ? "a listing" : "an offer"} on the older contract`, () => {
  const mine = kind === "listing" ? A : B;
  it("is made, told by its id, and taken away once", async () => {
    const { c, o, calls, has } = start(kind);
    await makes(c, s, o);
    await isStillIts(c, s, o);
    assert.equal(has().length, 1);
    assert.match(await takesAway(c, s, o), /cancelled it/);
    assert.equal(await takesAway(c, s, o), "It is no longer there");
    assert.deepEqual([calls.slice(1), has()], [[creates, cancels], []]);
  });
  it("isn't made when there is one already, and not even a permission is touched", async () => {
    const { c, o, calls, has } = start(kind, { id: 1n, by: mine, wei });
    await assert.rejects(makes(c, s, o), (e) => e instanceof Waiting && /already has/.test(e.message));
    assert.equal(await takesAway(c, s, o), "It made none");
    assert.deepEqual([calls, has().length], [[], 1]);
  });
  it("isn't touched when its permission fails before it", async () => {
    const { c, o, calls, at, has, put } = start(kind);
    at.acts = () => { throw new Error("no funds for gas"); };
    await assert.rejects(makes(c, s, o), /no funds/);
    put({ id: 1n, by: mine, wei });
    assert.equal(await takesAway(c, s, o), "It made none");
    assert.deepEqual([calls.length, has().length], [1, 1]);
  });
  it("stays when it is another one of the same account at the same price", async () => {
    const { c, o, calls, put, has } = start(kind);
    await makes(c, s, o);
    put({ id: 999n, by: mine, wei });
    await assert.rejects(isStillIts(c, s, o), /isn't the one that this run made/);
    await assert.rejects(takesAway(c, s, o), /that this run didn't make, and it stays/);
    assert.deepEqual([calls.includes(cancels), has().length], [false, 1]);
  });
  it("is taken away when it was mined after its step gave up on it", async () => {
    const { c, o, at, has } = start(kind);
    let later!: (status?: "reverted") => void;
    at.acts = (mineIt, name) => (name === creates ? (later = mineIt) : mineIt());
    await assert.rejects(makes(c, s, o), /Timed out/);
    // Nobody knows yet.
    await assert.rejects(takesAway(c, s, o), /nobody knows what became of/);
    later();
    assert.match(await takesAway(c, s, o), /cancelled it/);
    assert.deepEqual(has(), []);
  });
  it("isn't cancelled again while what may close it is still on its way", async () => {
    for (const how of ["pending", "no hash", "reverted", "mined"]) {
      const { c, a, o, at, calls, has } = start(kind);
      await makes(c, s, o);
      // The page's own: A takes its listing down, or A accepts B's offer.
      let lands!: (status?: "reverted") => void;
      at.acts = (mineIt) => void (lands = mineIt);
      if (how === "no hash") Object.assign(a.wallet, { lost: 1 });
      else await a.wallet.sendOwn({ to: AMOY_OLD_MARKET, data: encodeFunctionData({ abi: WRITES, functionName: "cancelOrder", args: [ITEMS, 7n] }) });
      at.acts = undefined;
      const sent = calls.length;
      if (how === "pending" || how === "no hash") {
        await assert.rejects(takesAway(c, s, o), /is still open, and nobody knows what became of.*nothing else is sent/);
        assert.deepEqual([calls.length, has().length], [sent, 1], how);
      } else {
        lands(how === "reverted" ? "reverted" : undefined);
        // One that failed for sure leaves it open, and it is cancelled.
        const gone = how === "mined" && kind === "listing";
        assert.match(await takesAway(c, s, o), gone ? /no longer there/ : /cancelled it/);
        assert.deepEqual([calls.length, has().length], [gone ? sent : sent + 1, 0], how);
      }
    }
  });
  it("isn't taken for another one of the same account and price that is there at the end of its block", async () => {
    const { c, o, at, calls, has } = start(kind);
    const another = { id: 999n, by: mine, wei };
    at.mined = (next) => (kind === "listing" ? { ...next, orders: [another] } : { ...next, bids: [another] });
    await assert.rejects(makes(c, s, o), /doesn't hold/);
    await assert.rejects(takesAway(c, s, o), /doesn't hold/);
    assert.deepEqual([calls.includes(cancels), has()], [false, [another]]);
  });
  it("is read once the node has got to what the run sent", async () => {
    const { c, o, has, goes } = start(kind);
    await makes(c, s, o);
    goes(2);
    assert.match(await takesAway(c, s, o), /cancelled it/);
    assert.deepEqual(has(), []);
    const stuck = start(kind);
    await makes(stuck.c, s, stuck.o);
    Object.assign(stuck.c.chain, { getBlockNumber: async () => 0n });
    await assert.rejects(takesAway(stuck.c, s, stuck.o), /timed out: the chain's node to get to block/);
  });
  it("may still be open when nobody knows about its cancelling", async () => {
    const { c, o, at } = start(kind);
    await makes(c, s, o);
    at.acts = () => {};
    await assert.rejects(takesAway(c, s, o), /may still be open: nobody knows/);
  });
});

it("someone else's offers on the token are nobody's to cancel, and don't keep B from making one", async () => {
  const { c, o, has } = start("offer", { id: 1n, by: OTHER, wei });
  await makes(c, s, o);
  assert.match(await takesAway(c, s, o), /B cancelled it/);
  assert.deepEqual(has().map((r) => r.by), [OTHER]);
});

describe("the wait for the site to show what was made on an older contract", () => {
  const reads = (...answers: (boolean | undefined | Error)[]) => onceRead(s, "a listing", async () => {
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next instanceof Error) throw next;
    return next;
  }).then(() => "shown", (e: Error) => (e instanceof Waiting ? "waits" : e.message));
  it("waits for one that says to the end that there is none", async () => assert.deepEqual([await reads(false), await reads(false, false, true)], ["waits", "shown"]));
  it("fails when it doesn't answer, breaks or shows something else", async () => {
    assert.match(await reads(undefined), /timed out/);
    assert.match(await reads(false, undefined), /timed out/);
    assert.equal(await reads(false, new Error("Unexpected token < in JSON")), "Unexpected token < in JSON");
    assert.equal(await reads(new Error("the Shop shows it at 5 wei")), "the Shop shows it at 5 wei");
    await assert.rejects(onceRead({ wait: () => Promise.reject(new Held("the wallet declined")) }, "a listing", async () => false), Held);
  });
});
