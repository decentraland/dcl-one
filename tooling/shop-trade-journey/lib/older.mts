// What a run makes on the contracts from before the marketplace of today, whose listings and offers are on the chain itself. The
// Shop no longer makes them, so the wallet calls the contract by itself. Each is known by its id: one that was there before, or
// that nobody can say this run made, is never touched.
import { encodeFunctionData, parseAbi, parseEther, parseEventLogs, type Hex, type TransactionReceipt } from "viem";
import { allKnown, MINED_MS, permit, permitMana, settled } from "./direct.mts";
import { AMOY_OLD_BIDS, AMOY_OLD_MARKET } from "./contracts.mts";
import { Waiting, type StepTools } from "./evidence.mts";
import type { Context, Person } from "./scenarios.mts";
import type { Token } from "./shop.mts";

const OLD = parseAbi([
  "function createOrder(address nftAddress, uint256 assetId, uint256 priceInWei, uint256 expiresAt)",
  "function cancelOrder(address nftAddress, uint256 assetId)",
  "function orderByAssetId(address nftAddress, uint256 assetId) view returns (bytes32 id, address seller, address nft, uint256 price, uint256 expiresAt)",
  "function placeBid(address token, uint256 tokenId, uint256 price, uint256 duration)",
  "function cancelBid(address token, uint256 tokenId)",
  "function bidCounterByToken(address token, uint256 tokenId) view returns (uint256)",
  "function getBidByToken(address token, uint256 tokenId, uint256 index) view returns (bytes32 id, address bidder, uint256 price, uint256 expiresAt)",
  "event OrderCreated(bytes32 id, uint256 indexed assetId, address indexed seller, address nftAddress, uint256 priceInWei, uint256 expiresAt)",
  "event BidCreated(bytes32 _id, address indexed _tokenAddress, uint256 indexed _tokenId, address indexed _bidder, uint256 _price, uint256 _expiresAt, bytes _fingerprint)",
]);
const DAY_S = 86_400;
type Row = { id: Hex; by: string; wei: bigint };
type Kind = "listing" | "offer";
/** `made`: what the chain says that this run made, and in which block. `tried`: whether it may have, as its call was about to go out. `hash`: that call. */
export type Older = { kind: Kind; by: Person; token: Token; price: string; tried: boolean; hash?: Hex; made?: Row & { block: bigint } };
export const older = (kind: Kind, by: Person, token: Token, price: string): Older => ({ kind, by, token, price, tried: false });

const its = (t: Token) => [t.contract as Hex, BigInt(t.tokenId)] as const;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const at = (kind: Kind) => (kind === "listing" ? AMOY_OLD_MARKET : AMOY_OLD_BIDS) as Hex;
/** The listing on a token, whoever's, or this wallet's offers on it, as they were at a block. */
async function rows(c: Context, { kind, by, token }: Older, blockNumber: bigint): Promise<Row[]> {
  const read = { address: at(kind), abi: OLD, blockNumber } as const;
  if (kind === "listing") {
    const [id, seller, , wei] = await c.chain.readContract({ ...read, functionName: "orderByAssetId", args: its(token) });
    return BigInt(seller) ? [{ id, by: seller, wei }] : [];
  }
  const count = await c.chain.readContract({ ...read, functionName: "bidCounterByToken", args: its(token) });
  const all = await Promise.all(Array.from({ length: Number(count) }, (_, n) => c.chain.readContract({ ...read, functionName: "getBidByToken", args: [...its(token), BigInt(n)] })));
  return all.map(([id, bidder, wei]) => ({ id, by: bidder, wei })).filter((r) => same(r.by, by.address));
}
/** The newest block, once the node has got to `from`: one that is behind would answer as if nothing had happened. */
const headFrom = (c: Context, s: Pick<StepTools, "wait">, from: bigint) =>
  s.wait(`the chain's node to get to block ${from}`, async () => {
    const head = await c.chain.getBlockNumber({ cacheTime: 0 });
    return head >= from ? head : undefined;
  }, MINED_MS);
const later = (a: bigint, b = 0n) => (a > b ? a : b);
const isOf = (o: Older, r: Row) => same(r.by, o.by.address) && r.wei === parseEther(o.price);
/** What the call of `o` made, at the block that it was mined in. */
async function madeAt(c: Context, s: Pick<StepTools, "wait">, o: Older, { blockNumber: block, logs }: TransactionReceipt): Promise<Row & { block: bigint }> {
  // Its own word for the id: at the end of that block there can be another one of the same price.
  const ids = parseEventLogs({ abi: OLD, eventName: o.kind === "listing" ? "OrderCreated" : "BidCreated", logs }).flatMap((l) => (same(l.address, at(o.kind)) ? [l.eventName === "OrderCreated" ? l.args.id : l.args._id] : []));
  await headFrom(c, s, block);
  const found = (await rows(c, o, block)).filter((r) => isOf(o, r) && ids.includes(r.id));
  if (found.length !== 1) throw new Error(`the older contract doesn't hold the ${o.kind} of ${o.by.name}'s at ${o.price} MANA that it said it made`);
  return { ...found[0]!, block };
}

/** Makes it, for a day. It touches nothing, not even a permission, when there is one already. */
export async function makes(c: Context, s: Pick<StepTools, "wait">, o: Older): Promise<void> {
  const before = await allKnown(c);
  if ((await rows(c, o, await headFrom(c, s, before.last))).length) throw new Waiting(`The older contract already has ${o.kind === "listing" ? "a listing of the token" : `an offer of ${o.by.name}'s on the token`}, which this run didn't make`);
  const wei = parseEther(o.price);
  await (o.kind === "listing" ? permit(c, o.by, { what: "items", for: at(o.kind) }, true) : permitMana(c, o.by, at(o.kind), wei));
  const data = o.kind === "listing"
    ? encodeFunctionData({ abi: OLD, functionName: "createOrder", args: [...its(o.token), wei, BigInt(Math.floor(Date.now() / 1000) + DAY_S)] })
    : encodeFunctionData({ abi: OLD, functionName: "placeBid", args: [...its(o.token), wei, BigInt(DAY_S)] });
  o.tried = true;
  o.hash = await o.by.wallet.sendOwn({ to: at(o.kind), data }, c.chain.chain.id);
  const receipt = await c.chain.waitForTransactionReceipt({ hash: o.hash, timeout: MINED_MS });
  if (receipt.status !== "success") throw new Error(`${o.by.name}'s ${o.kind} on the older contract reverted`);
  o.made = await madeAt(c, s, o, receipt);
}

/** Fails unless what is there is what this run made: its page names a token, and not which listing of it. */
export async function isStillIts(c: Context, s: Pick<StepTools, "wait">, o: Older): Promise<void> {
  const now = await rows(c, o, await headFrom(c, s, later((await allKnown(c)).last, o.made?.block)));
  if (!o.made || now.length !== 1 || now[0]!.id !== o.made.id || !isOf(o, now[0]!)) throw new Error(`the ${o.kind} on the older contract isn't the one that this run made`);
}

/** Takes away what the run made and is still there, and says so. It fails, and says what may be left, while nobody knows what
 * became of what was sent. */
export async function takesAway(c: Context, s: Pick<StepTools, "wait">, o: Older | undefined): Promise<string> {
  if (!o?.tried) return "It made none";
  const [who, what] = [o.by.name, o.kind];
  const { last, late, receipts } = await settled(c, [c.a, c.b]);
  // One that was mined after its own step gave up on it.
  const itsOwn = receipts.find((r) => r.transactionHash === o.hash && r.status === "success");
  if (!o.made && itsOwn) o.made = await madeAt(c, s, o, itsOwn);
  const now = await rows(c, o, await headFrom(c, s, later(last, o.made?.block)));
  const [mine, others] = [now.filter((r) => r.id === o.made?.id), now.filter((r) => r.id !== o.made?.id)];
  if (!mine.length) {
    if (!o.made && late) throw new Error(`nobody knows what became of ${who}'s ${what} on the older contract: it may be open, or still open later`);
    if (others.length) throw new Error(`the older contract has a ${what} that this run didn't make, and it stays`);
    return o.made ? "It is no longer there" : "It was never made";
  }
  // It may be on its way to be cancelled or taken: another cancelling would race it, and be paid for nothing.
  if (late) throw new Error(`${who}'s ${what} on the older contract is still open, and nobody knows what became of something that this run sent, which may close it: nothing else is sent`);
  const hash = await o.by.wallet.sendOwn({ to: at(what), data: encodeFunctionData({ abi: OLD, functionName: what === "listing" ? "cancelOrder" : "cancelBid", args: its(o.token) }) }, c.chain.chain.id);
  const receipt = await c.chain.waitForTransactionReceipt({ hash, timeout: MINED_MS }).catch(() => null);
  if (!receipt) throw new Error(`${who}'s ${what} on the older contract may still be open: nobody knows whether its cancelling was mined`);
  // Whether it went well or not: something else of the run can have taken it or cancelled it first.
  await headFrom(c, s, receipt.blockNumber);
  if ((await rows(c, o, receipt.blockNumber)).some((r) => r.id === o.made!.id)) throw new Error(`${who}'s ${what} on the older contract is still open after it was cancelled`);
  return receipt.status === "success" ? `${who} cancelled it` : "It is no longer there";
}
