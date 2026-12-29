// What the tests do on chain by themselves, from a wallet and with no page: the state a use case starts from when it sends
// for real, and the tidying after it.
import { encodeFunctionData, erc20Abi, erc721Abi, maxUint256, parseAbi, parseEventLogs, type Hex } from "viem";
import { allSent } from "./actor.mts";
import { CALLS, contractName } from "./asked.mts";
import { AMOY_OLD_BIDS, AMOY_OLD_MARKET, SEPOLIA_RENTALS } from "./contracts.mts";
import { placeOf, SEPOLIA } from "./places.mts";
import { plainError } from "./report.mts";
import type { StepTools } from "./evidence.mts";
import type { Context, Person } from "./scenarios.mts";
import type { Token } from "./shop.mts";
import type { SignedTrade } from "./wallet.mts";

const COUNTS = parseAbi(["function getAssetIndex(address _contractAddress, uint256 _tokenId, address _signer) view returns (uint256)"]);
const MINED_MS = 2 * 60_000;
/** What a transaction of a step that is over still gets to be mined. */
export const LATE_MS = 30_000;

type Chain = Pick<Context, "chain" | "item">;
type Sender = Pick<Person, "name" | "address" | "wallet">;
/** Sends one call from `x`'s own wallet, which pays for it, and waits until it is mined. */
async function call(c: Chain, x: Sender, to: string, data: Hex): Promise<{ blockNumber: bigint }> {
  const hash = await x.wallet.sendOwn({ to, data }, c.chain.chain.id);
  const { status, blockNumber } = await c.chain.waitForTransactionReceipt({ hash, timeout: MINED_MS });
  if (status !== "success") throw new Error(`${x.name}'s transaction ${hash} reverted`);
  return { blockNumber };
}

/** One thing that `x` lets a contract of the Shop move: its MANA, or its items of `of`, the run's collection unless it says
 * so. */
export type Permission = { what: "MANA" | "items"; for: string; of?: string };
const manaAt = (c: Chain) => placeOf(c.chain.chain.id).mana;
/** How much of it: an amount of MANA in wei, where one with no limit stays so while it is spent, or 1 for items. */
async function given(c: Chain, x: Pick<Sender, "address">, p: Permission): Promise<bigint> {
  if (p.what === "items") return (await c.chain.readContract({ address: (p.of ?? c.item.contract) as Hex, abi: erc721Abi, functionName: "isApprovedForAll", args: [x.address, p.for as Hex] })) ? 1n : 0n;
  const wei = await c.chain.readContract({ address: manaAt(c), abi: erc20Abi, functionName: "allowance", args: [x.address, p.for as Hex] });
  return wei > maxUint256 / 2n ? maxUint256 : wei;
}
async function give(c: Chain, x: Sender, p: Permission, much: bigint): Promise<void> {
  if (p.what === "items") {
    await call(c, x, p.of ?? c.item.contract, encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [p.for as Hex, much > 0n] }));
    return;
  }
  const approve = (wei: bigint) => call(c, x, manaAt(c), encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [p.for as Hex, wei] }));
  // Ethereum's MANA, unlike Polygon's, takes another amount only once none is allowed.
  if (much && placeOf(c.chain.chain.id) === SEPOLIA && (await given(c, x, p))) await approve(0n);
  await approve(much);
}
/** Whether it is fully on, or fully off. MANA allowed up to an amount is neither: a use case that starts from it could be asked
 * for more. */
export const isSet = async (c: Chain, x: Pick<Sender, "address">, p: Permission, on: boolean): Promise<boolean> => (await given(c, x, p)) === (on ? full(p) : 0n);
const full = (p: Permission) => (p.what === "MANA" ? maxUint256 : 1n);
/** Turns it on or off when it isn't so already, and says whether it had to. */
export async function permit(c: Chain, x: Sender, p: Permission, on: boolean): Promise<boolean> {
  if (await isSet(c, x, p, on)) return false;
  await give(c, x, p, on ? maxUint256 : 0n);
  return true;
}
/** All that can be given on the run's testnet. */
function all(c: Chain): Permission[] {
  const { spenders, collections } = placeOf(c.chain.chain.id);
  return spenders.flatMap((spender) => [{ what: "MANA" as const, for: spender }, ...(collections.length ? collections : [undefined]).map((of) => ({ what: "items" as const, for: spender, ...(of ? { of } : {}) }))]);
}
/** Those that `x` has on, of all of them. `partly`: up to an amount of MANA. */
export async function permissionsOf(c: Chain, x: Pick<Sender, "address">): Promise<(Permission & { partly?: true })[]> {
  const on = await Promise.all(all(c).map(async (p) => {
    const much = await given(c, x, p);
    return !much ? [] : much === full(p) ? [p] : [{ ...p, partly: true as const }];
  }));
  return on.flat();
}
/** Lets a contract spend this much of its MANA, and no more. */
export const permitMana = (c: Chain, x: Sender, spender: string, wei: bigint): Promise<void> => give(c, x, { what: "MANA", for: spender }, wei);
/** Leaves `x` with these permissions on, and no other. */
export async function permitOnly(c: Chain, x: Sender, wanted: Permission[]): Promise<void> {
  for (const p of all(c)) await permit(c, x, p, wanted.some((w) => w.what === p.what && w.for === p.for && w.of === p.of));
}
const named = (p: Permission) => `${contractName(p.for)} ${p.what === "MANA" ? "to spend its MANA" : "to move its items"}`;
/** How the permissions of a wallet went back: `left`, the ones that may not be as they were. */
type Back = { said: string; left: string[] };
/** Every permission of a wallet as it is now. The function it returns puts them all back, one that fails or not, and says
 * how many it had to. `late`: how many of what the wallet sent may still be mined, and change one. */
export async function permissionsNow(c: Chain, name: string, wallet: Person["wallet"]): Promise<(late?: number) => Promise<Back>> {
  const x = { name, address: wallet.address, wallet };
  const list = all(c);
  const were = await Promise.all(list.map((p) => given(c, x, p)));
  return async (late = 0) => {
    let changed = 0;
    const left = late ? [`${name}'s permissions may not stay as they were: ${late === 1 ? "a transaction" : `${late} transactions`} of the batch may still be mined`] : [];
    for (const [n, p] of list.entries()) {
      try {
        if ((await given(c, x, p)) === were[n]) continue;
        await give(c, x, p, were[n]!);
        changed++;
      } catch (e) {
        left.push(`${name}'s permission for ${named(p)} may not be as it was: ${plainError(e)}`);
      }
    }
    return { said: changed ? `${name}'s permissions: ${changed} put back` : `${name}'s permissions: none to put back`, left };
  };
}

/** Puts back the permissions of each wallet, one wallet after another. It first waits for what they all `sent`, at the same
 * time: a permission that isn't mined yet would be read as it was. Null: one that may have gone out, and nobody knows which. */
export async function putBack(wallets: { chain: Pick<Chain["chain"], "waitForTransactionReceipt">; sent: (Hex | null)[]; back: (late: number) => Promise<Back> }[], tell: (b: Back) => void): Promise<void> {
  const late = await Promise.all(wallets.map(async ({ chain, sent }) => {
    const mined = await Promise.all(sent.map((hash) => hash !== null && chain.waitForTransactionReceipt({ hash, timeout: LATE_MS }).then(() => true, () => false)));
    return mined.filter((m) => !m).length;
  }));
  for (const [n, { back }] of wallets.entries()) tell(await back(late[n]!));
}

export const moveToken = (c: Context, x: Person, token: Token, to: Hex): Promise<{ blockNumber: bigint }> =>
  call(c, x, token.contract, encodeFunctionData({ abi: parseAbi(["function safeTransferFrom(address, address, uint256)"]), args: [x.address, to, BigInt(token.tokenId)] }));
/** Gives `x` its token back when `other` has it, however far the use case got. The owner is read once what they sent is mined, or
 * a transfer on its way would be missed. While nobody knows what became of something that `other` sent, which may be this very
 * return, it sends nothing. */
export async function givenBack(c: Context, s: Pick<StepTools, "wait">, x: Person, other: Person, token: Token): Promise<string> {
  const [its, others] = await Promise.all([x, other].map(async (p) => {
    const mined = await Promise.all((await allSent(p, LATE_MS)).map((hash) => hash && c.chain.waitForTransactionReceipt({ hash, timeout: LATE_MS }).catch(() => null)));
    return { last: mined.reduce((last, r) => (r && r.blockNumber > last ? r.blockNumber : last), 0n), unknown: mined.some((r) => !r) };
  })) as [{ last: bigint; unknown: boolean }, { last: bigint; unknown: boolean }];
  /** Who owns it at the newest block, once that is `from` or a later one. */
  const ownerSince = async (from: bigint): Promise<Person | "someone else" | undefined> => {
    const blockNumber = await c.chain.getBlockNumber({ cacheTime: 0 }).catch(() => null);
    if (blockNumber === null || blockNumber < from) return undefined;
    const owner = await c.chain.readContract({ address: token.contract as Hex, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(token.tokenId)], blockNumber }).catch(() => null);
    return owner === null ? undefined : ([x, other].find((p) => p.address.toLowerCase() === owner.toLowerCase()) ?? "someone else");
  };
  const owner = await s.wait("the chain to say who owns it", () => ownerSince(its.last > others.last ? its.last : others.last), LATE_MS);
  if (owner === "someone else") throw new Error(`neither ${x.name} nor ${other.name} has it`);
  if (owner === x) {
    if (its.unknown) throw new Error(`${x.name} has it, and nobody knows what became of something that it sent: it may still move`);
    return `${x.name} has it`;
  }
  if (others.unknown) throw new Error(`${other.name} has it, and nobody knows what became of something that it sent, which may be its return: nothing else is sent`);
  const { blockNumber } = await moveToken(c, other, token, x.address);
  await s.wait(`ownerOf to be ${x.name}, after ${other.name} sent it back`, async () => ((await ownerSince(blockNumber)) === x ? true : undefined), MINED_MS);
  return `${other.name} had it, and gave it back`;
}
/** Whether something that `x` sent, other than what it had sent `earlier`, moved its token. One that nobody can tell of may have. */
export async function hasLeft(c: Context, x: Person, token: Token, earlier: readonly string[]): Promise<boolean> {
  const sent = (await allSent(x, LATE_MS)).filter((hash) => !hash || !earlier.includes(hash));
  const receipts = await Promise.all(sent.map((hash) => hash && c.chain.waitForTransactionReceipt({ hash, timeout: LATE_MS }).catch(() => null)));
  return receipts.some((r) => !r || parseEventLogs({ abi: erc721Abi, eventName: "Transfer", logs: r.logs }).some((l) => l.address.toLowerCase() === token.contract.toLowerCase() && l.args.tokenId === BigInt(token.tokenId)));
}
const OLD = parseAbi([
  "function createOrder(address nftAddress, uint256 assetId, uint256 priceInWei, uint256 expiresAt)",
  "function cancelOrder(address nftAddress, uint256 assetId)",
  "function orderByAssetId(address nftAddress, uint256 assetId) view returns (bytes32 id, address seller, address nft, uint256 price, uint256 expiresAt)",
  "function placeBid(address token, uint256 tokenId, uint256 price, uint256 duration)",
  "function cancelBid(address token, uint256 tokenId)",
  "function bidCounterByToken(address token, uint256 tokenId) view returns (uint256)",
  "function getBidByToken(address token, uint256 tokenId, uint256 index) view returns (bytes32 id, address bidder, uint256 price, uint256 expiresAt, bytes fingerprint)",
]);
const DAY_S = 86_400;
const oldArgs = (t: Token) => [t.contract as Hex, BigInt(t.tokenId)] as const;
/** `x` puts its token on sale for a day on the older marketplace, whose listings the Shop no longer makes. */
export async function listsTheOldWay(c: Chain, x: Sender, token: Token, wei: bigint): Promise<void> {
  await permit(c, x, { what: "items", for: AMOY_OLD_MARKET }, true);
  await call(c, x, AMOY_OLD_MARKET, encodeFunctionData({ abi: OLD, functionName: "createOrder", args: [...oldArgs(token), wei, BigInt(Math.floor(Date.now() / 1000) + DAY_S)] }));
}
/** Takes that listing down when it is still there, and says whether it had to. */
export async function unlistsTheOldWay(c: Chain, x: Sender, token: Token): Promise<string> {
  const [, seller] = await c.chain.readContract({ address: AMOY_OLD_MARKET as Hex, abi: OLD, functionName: "orderByAssetId", args: oldArgs(token) });
  if (seller.toLowerCase() !== x.address.toLowerCase()) return "It is no longer there";
  await call(c, x, AMOY_OLD_MARKET, encodeFunctionData({ abi: OLD, functionName: "cancelOrder", args: oldArgs(token) }));
  return `${x.name} took it down`;
}
/** `x` offers so much for a token, for a day, on the older contract. */
export async function bidsTheOldWay(c: Chain, x: Sender, token: Token, wei: bigint): Promise<void> {
  await permitMana(c, x, AMOY_OLD_BIDS, wei);
  await call(c, x, AMOY_OLD_BIDS, encodeFunctionData({ abi: OLD, functionName: "placeBid", args: [...oldArgs(token), wei, BigInt(DAY_S)] }));
}
/** The id of `x`'s offer there, if it has one on the token. */
export async function oldBidOf(c: Chain, x: Pick<Sender, "address">, token: Token): Promise<Hex | undefined> {
  const read = { address: AMOY_OLD_BIDS as Hex, abi: OLD } as const;
  const count = await c.chain.readContract({ ...read, functionName: "bidCounterByToken", args: oldArgs(token) });
  for (let n = 0n; n < count; n++) {
    const [id, bidder] = await c.chain.readContract({ ...read, functionName: "getBidByToken", args: [...oldArgs(token), n] });
    if (bidder.toLowerCase() === x.address.toLowerCase()) return id;
  }
  return undefined;
}
export async function unbidsTheOldWay(c: Chain, x: Sender, token: Token): Promise<string> {
  if (!(await oldBidOf(c, x, token))) return "It is no longer there";
  await call(c, x, AMOY_OLD_BIDS, encodeFunctionData({ abi: OLD, functionName: "cancelBid", args: oldArgs(token) }));
  return `${x.name} cancelled it`;
}
export const sendMana = (c: Context, x: Person, wei: bigint, to: Hex): Promise<unknown> => call(c, x, manaAt(c), encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, wei] }));

type Side = { assetType: string; contractAddress: Hex; value: string; extra: Hex; beneficiary?: Hex };
type Checks = Record<"uses" | "expiration" | "effective" | "contractSignatureIndex" | "signerSignatureIndex", string> & { salt: Hex; allowedRoot: Hex; externalChecks?: { contractAddress: Hex; selector: Hex; value: Hex; required: boolean }[] };
/** The call that cancels a trade, from what `signer` signed. */
export function cancelCall(signer: Hex, { signature, message }: Pick<SignedTrade, "signature" | "message">): Hex {
  const { checks, sent, received } = message as { checks: Checks; sent: Side[]; received: Side[] };
  const asset = (a: Side) => ({ assetType: BigInt(a.assetType), contractAddress: a.contractAddress, value: BigInt(a.value), beneficiary: a.beneficiary ?? signer, extra: a.extra });
  return encodeFunctionData({
    abi: CALLS,
    functionName: "cancelSignature",
    args: [[{
      signer,
      signature,
      checks: {
        uses: BigInt(checks.uses), expiration: BigInt(checks.expiration), effective: BigInt(checks.effective), salt: checks.salt,
        contractSignatureIndex: BigInt(checks.contractSignatureIndex), signerSignatureIndex: BigInt(checks.signerSignatureIndex),
        allowedRoot: checks.allowedRoot, allowedProof: [], externalChecks: checks.externalChecks ?? [],
      },
      sent: sent.map(asset),
      received: received.map(asset),
    }]],
  });
}

/** The calls that this run's own transactions made and that went through. One that isn't mined by now counts as not made. */
async function callsMade(c: Context): Promise<string[]> {
  const hashes = [c.a, c.b].flatMap((x) => (x.wallet ? [...x.wallet.sent, ...x.relay.flatMap((r) => (r.hash ? [r.hash] : []))] : []));
  const made = await Promise.all(hashes.map(async (hash) => {
    try {
      const { status } = await c.chain.waitForTransactionReceipt({ hash, timeout: LATE_MS });
      return status === "success" ? [(await c.chain.getTransaction({ hash })).input.toLowerCase()] : [];
    } catch {
      return [];
    }
  }));
  return made.flat();
}
/** Cancels each listing and offer that `x` signed in the run and that nobody took or cancelled in it, whether or not the
 * Shop has it. A listing of a token that moved is no longer shown, and would be good again if the token came back. `left`:
 * the ones it couldn't cancel. */
export async function cancelLeftOpen(c: Context, x: Person): Promise<{ cancelled: number; left: string[] }> {
  const made = x.wallet.signed.length ? await callsMade(c) : [];
  const left: string[] = [];
  let cancelled = 0;
  for (const trade of x.wallet.signed) {
    if (made.some((input) => input.includes(trade.signature.slice(2).toLowerCase()))) continue;
    try {
      await call(c, x, trade.contract, cancelCall(x.address, trade));
      cancelled++;
    } catch (e) {
      left.push(`what ${x.name} was asked ${trade.what} may still be open: ${plainError(e)}`);
    }
  }
  // Every rental listing of a LAND ends as its count grows, which a rental or a removal does too. One signed for the next
  // count opens then: each is looked at in turn, and a node that is behind doesn't hide what was just taken down.
  const ended = new Map<string, bigint>();
  for (const r of [...x.wallet.rentals].sort((one, other) => Number(BigInt(one.index) - BigInt(other.index)))) {
    const land = `${r.contract}:${r.tokenId}`;
    try {
      const args = [r.contract, BigInt(r.tokenId)] as const;
      const [read, known] = [BigInt(await c.chain.readContract({ address: SEPOLIA_RENTALS, abi: COUNTS, functionName: "getAssetIndex", args: [...args, x.address] })), ended.get(land) ?? 0n];
      const count = read > known ? read : known;
      if (count > BigInt(r.index)) continue;
      if (count < BigInt(r.index)) throw new Error(`it opens when the count of its LAND, now ${count}, gets to ${r.index}`);
      await call(c, x, SEPOLIA_RENTALS, encodeFunctionData({ abi: CALLS, functionName: "bumpAssetIndex", args }));
      ended.set(land, BigInt(r.index) + 1n);
      cancelled++;
    } catch (e) {
      left.push(`what ${x.name} was asked ${r.what} may still be open: ${plainError(e)}`);
    }
  }
  return { cancelled, left };
}
