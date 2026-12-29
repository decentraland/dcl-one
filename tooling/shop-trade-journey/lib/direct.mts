// What the tests do on chain by themselves, from a wallet and with no page: the state a use case starts from when it sends
// for real, and the tidying after it.
import { waitUntil } from "../../../library/async/index.ts";
import { encodeFunctionData, erc20Abi, erc721Abi, maxUint256, parseAbi, parseEventLogs, type Hex, type TransactionReceipt } from "viem";
import { allSent } from "./actor.mts";
import { CALLS, contractName } from "./asked.mts";
import { SEPOLIA_RENTALS } from "./contracts.mts";
import { placeOf, SEPOLIA } from "./places.mts";
import { plainError } from "./report.mts";
import type { StepTools } from "./evidence.mts";
import type { Context, Person } from "./scenarios.mts";
import type { Token } from "./shop.mts";
import type { SignedTrade } from "./wallet.mts";

const COUNTS = parseAbi(["function getAssetIndex(address _contractAddress, uint256 _tokenId, address _signer) view returns (uint256)"]);
export const MINED_MS = 2 * 60_000;
/** What a transaction of a step that is over still gets to be mined. */
export const LATE_MS = 30_000;

type Chain = Pick<Context, "chain" | "item">;
type Sender = Pick<Person, "name" | "address" | "wallet">;
/** Something went out, and nobody knows what became of it. While that is so, no clean-up sends anything: it could undo what is still on
 * its way, or be paid for nothing. */
class Unsettled extends Error {}
const NOTHING_ELSE = "nobody knows what became of something that was sent, so nothing else is sent";
/** Sends one call from `x`'s own wallet, which pays for it, and waits until it is mined. */
async function call(c: Chain, x: Sender, to: string, data: Hex, onSent?: (hash: Hex) => void): Promise<{ blockNumber: bigint }> {
  const { lost } = x.wallet;
  const hash = await x.wallet.sendOwn({ to, data }, c.chain.chain.id).catch((e: unknown) => {
    throw x.wallet.lost > lost ? new Unsettled(plainError(e)) : e;
  });
  onSent?.(hash);
  const { status, blockNumber } = await c.chain.waitForTransactionReceipt({ hash, timeout: MINED_MS }).catch((e: unknown) => {
    throw new Unsettled(plainError(e));
  });
  if (status !== "success") throw new Error(`${x.name}'s transaction ${hash} reverted`);
  return { blockNumber };
}

/** One thing that `x` lets a contract of the Shop move: its MANA, or its items of `of`, the run's collection unless it says
 * so. */
export type Permission = { what: "MANA" | "items"; for: string; of?: string };
const manaAt = (c: Chain) => placeOf(c.chain.chain.id).mana;
/** How much of it: an amount of MANA in wei, where one with no limit stays so while it is spent, or 1 for items. `blockNumber`: as
 * it was then, and not as the node last heard. */
async function given(c: Chain, x: Pick<Sender, "address">, p: Permission, blockNumber?: bigint): Promise<bigint> {
  const then = blockNumber === undefined ? {} : { blockNumber };
  if (p.what === "items") return (await c.chain.readContract({ ...then, address: (p.of ?? c.item.contract) as Hex, abi: erc721Abi, functionName: "isApprovedForAll", args: [x.address, p.for as Hex] })) ? 1n : 0n;
  const wei = await c.chain.readContract({ ...then, address: manaAt(c), abi: erc20Abi, functionName: "allowance", args: [x.address, p.for as Hex] });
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
type Back = { said: string; left: string[]; /** It sent something, and nobody knows what became of it. */ unsettled?: true };
/** Every permission of a wallet as it is now. The function it returns puts them all back, one that fails or not, and says
 * how many it had to. `late`: how many of what was sent may still be mined, and change one: then it sends nothing, and says which
 * aren't as they were. `last`: the last block that has something that was sent. */
export async function permissionsNow(c: Chain, name: string, wallet: Person["wallet"]): Promise<(late?: number, last?: bigint) => Promise<Back>> {
  const x = { name, address: wallet.address, wallet };
  const list = all(c);
  const were = await Promise.all(list.map((p) => given(c, x, p)));
  return async (late = 0, last = 0n) => {
    let changed = 0;
    let stop = late > 0;
    let unsettled = false;
    const left = late ? [`${name}'s permissions may not stay as they were: ${late === 1 ? "a transaction" : `${late} transactions`} of the batch may still be mined`] : [];
    const head = await headFrom(c, last);
    if (head === null) {
      left.push(`${name}'s permissions may not be as they were: the node didn't get to block ${last}`);
      stop = true;
    }
    for (const [n, p] of list.entries()) {
      try {
        if ((await given(c, x, p, head ?? undefined)) === were[n]) continue;
        if (stop) {
          left.push(`${name}'s permission for ${named(p)} isn't as it was, and nothing else is sent`);
          continue;
        }
        await give(c, x, p, were[n]!);
        changed++;
      } catch (e) {
        left.push(`${name}'s permission for ${named(p)} may not be as it was: ${plainError(e)}`);
        if (e instanceof Unsettled) stop = unsettled = true;
      }
    }
    return { said: changed ? `${name}'s permissions: ${changed} put back` : `${name}'s permissions: none to put back`, left, ...(unsettled ? { unsettled } : {}) };
  };
}

/** The newest block, once the node has got to `last`, or null when it doesn't: one that is behind would tell of what was before. */
const headFrom = (c: Chain, last: bigint): Promise<bigint | undefined | null> => (last ? waitUntil(async () => {
  const block = await c.chain.getBlockNumber({ cacheTime: 0 }).catch(() => undefined);
  return block !== undefined && block >= last ? block : undefined;
}, { timeoutMs: LATE_MS, initialDelayMs: 1000, maxDelayMs: 5000, description: "the node to have it all" }).catch(() => null) : Promise.resolve(undefined));
type Settled = { /** The last block that has something of it. */ last: bigint; /** How many nobody knows of. */ late: number; receipts: TransactionReceipt[] };
/** What came of each of these transactions. Null: one that may have gone out, and nobody knows which. */
async function came(chain: Pick<Chain["chain"], "waitForTransactionReceipt">, sent: (Hex | null)[]): Promise<Settled> {
  const mined = await Promise.all(sent.map((hash) => hash && chain.waitForTransactionReceipt({ hash, timeout: LATE_MS }).catch(() => null)));
  const receipts = mined.filter((r) => r !== null);
  return { last: receipts.reduce((last, { blockNumber = 0n }) => (blockNumber > last ? blockNumber : last), 0n), late: mined.length - receipts.length, receipts };
}
/** Why a batch sends nothing else on a testnet, or null once all of what it `sent` there is known. */
export async function stuckAt(chain: Pick<Chain["chain"], "waitForTransactionReceipt">, sent: (Hex | null)[]): Promise<string | null> {
  const { late } = await came(chain, sent);
  return late ? `nobody knows what became of ${late === 1 ? "a transaction" : `${late} transactions`} of an earlier one, so this batch sends nothing else there` : null;
}
/** What came of all that these windows sent, their pages and the harness alike. */
export const settled = async (c: Context, who: Person[]): Promise<Settled> => came(c.chain, (await Promise.all(who.filter((x) => x?.wallet).map((x) => allSent(x, LATE_MS)))).flat());
/** The same for A and B, before something else is sent: it fails while nobody knows what became of some of it. */
export async function allKnown(c: Context): Promise<Settled> {
  const all = await settled(c, [c.a, c.b]);
  if (all.late) throw new Error(NOTHING_ELSE);
  return all;
}
/** Puts back the permissions of each wallet, one wallet after another. It first waits for what they all `sent`, at the same
 * time: a permission that isn't mined yet would be read as it was. What one wallet sent can use up what the other allows, so what is
 * known, and what isn't, is for all those on the same chain. Null: one that may have gone out, and nobody knows which. */
export async function putBack(wallets: { chain: Pick<Chain["chain"], "waitForTransactionReceipt">; sent: (Hex | null)[]; back: (late: number, last: bigint) => Promise<Back> }[], tell: (b: Back) => void): Promise<void> {
  const chains = [...new Set(wallets.map((w) => w.chain))];
  const all = new Map(await Promise.all(chains.map(async (chain) => [chain, await came(chain, wallets.flatMap((w) => (w.chain === chain ? w.sent : [])))] as const)));
  for (const { chain, back } of wallets) {
    const its = all.get(chain)!;
    const told = await back(its.late, its.last);
    if (told.unsettled) its.late++;
    tell(told);
  }
}

export const moveToken = (c: Context, x: Person, token: Token, to: Hex): Promise<{ blockNumber: bigint }> =>
  call(c, x, token.contract, encodeFunctionData({ abi: parseAbi(["function safeTransferFrom(address, address, uint256)"]), args: [x.address, to, BigInt(token.tokenId)] }));
/** Gives `x` its token back when `other` has it, however far the use case got. The owner is read once what they sent is mined, or
 * a transfer on its way would be missed. While nobody knows what became of something that either sent, which may be this very
 * return, it sends nothing. */
export async function givenBack(c: Context, s: Pick<StepTools, "wait">, x: Person, other: Person, token: Token): Promise<string> {
  const [its, others] = await Promise.all([settled(c, [x]), settled(c, [other])]);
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
    if (its.late) throw new Error(`${x.name} has it, and nobody knows what became of something that it sent: it may still move`);
    return `${x.name} has it`;
  }
  if (its.late || others.late) throw new Error(`${other.name} has it, and ${NOTHING_ELSE}: it may be its return`);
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
/** MANA that one of them sent the other only for a use case. `hash`: once it went out. */
export type Lent = { wei: bigint; hash?: Hex };
/** `x` sends it, and `lent` keeps which transaction it was, mined or not. */
export const lendMana = (c: Context, x: Person, lent: Lent, to: Hex): Promise<unknown> =>
  call(c, x, manaAt(c), encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, lent.wei] }), (hash) => (lent.hash = hash));
/** `other` gives `x` back what it got from it, as the receipt of that very transaction says. What `x` holds says nothing of it: other
 * things move its MANA, and a node can be behind. */
export async function manaBack(c: Context, x: Person, other: Person, lent: Lent): Promise<string> {
  const { receipts } = await allKnown(c);
  const its = receipts.find((r) => r.transactionHash === lent.hash && r.status === "success");
  const same = (one: string, two: string) => one.toLowerCase() === two.toLowerCase();
  const got = its && parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: its.logs }).some((l) => same(l.address, manaAt(c)) && same(l.args.from, x.address) && same(l.args.to, other.address) && l.args.value === lent.wei);
  if (!got) return `${x.name} sent nothing, so ${other.name} owes nothing`;
  await call(c, other, manaAt(c), encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [x.address, lent.wei] }));
  return `${other.name} gave it back`;
}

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

/** The calls that these transactions made and that went through. */
const callsMade = async (c: Context, receipts: TransactionReceipt[]): Promise<string[]> =>
  Promise.all(receipts.filter((r) => r.status === "success").map(async ({ transactionHash: hash }) => (await c.chain.getTransaction({ hash })).input.toLowerCase()));
/** Cancels each listing and offer that `x` signed in the run and that nobody took or cancelled in it, whether or not the
 * Shop has it. A listing of a token that moved is no longer shown, and would be good again if the token came back. `left`:
 * the ones it couldn't cancel, and all that may be open while nobody knows what became of something that the run sent: it may be
 * their cancelling, or their sale. */
export async function cancelLeftOpen(c: Context, x: Person): Promise<{ cancelled: number; left: string[] }> {
  const left: string[] = [];
  let cancelled = 0;
  if (!x.wallet.signed.length && !x.wallet.rentals.length) return { cancelled, left };
  const { last, late, receipts } = await settled(c, [c.a, c.b]);
  const head = await headFrom(c, last);
  /** Why nothing else is sent. */
  let why = late ? NOTHING_ELSE : head === null ? `the node didn't get to block ${last}, so nothing else is sent` : null;
  const made = x.wallet.signed.length ? await callsMade(c, receipts).catch((e: unknown) => {
    why ??= `nobody knows what the run's transactions did, so nothing else is sent: ${plainError(e)}`;
    return [];
  }) : [];
  const cancels = async (what: string, to: string, data: () => Hex) => {
    try {
      if (why) throw new Error(why);
      await call(c, x, to, data());
      cancelled++;
      return true;
    } catch (e) {
      if (e instanceof Unsettled) why = NOTHING_ELSE;
      left.push(`what ${x.name} was asked ${what} may still be open: ${plainError(e)}`);
      return false;
    }
  };
  for (const trade of x.wallet.signed) if (!made.some((input) => input.includes(trade.signature.slice(2).toLowerCase()))) await cancels(trade.what, trade.contract, () => cancelCall(x.address, trade));
  // Every rental listing of a LAND ends as its count grows, which a rental or a removal does too. One signed for the next
  // count opens then: each is looked at in turn, and a node that is behind doesn't hide what was just taken down.
  const ended = new Map<string, bigint>();
  for (const r of [...x.wallet.rentals].sort((one, other) => Number(BigInt(one.index) - BigInt(other.index)))) {
    const land = `${r.contract}:${r.tokenId}`;
    try {
      const args = [r.contract, BigInt(r.tokenId)] as const;
      const [read, known] = [BigInt(await c.chain.readContract({ address: SEPOLIA_RENTALS, abi: COUNTS, functionName: "getAssetIndex", args: [...args, x.address], ...(head ? { blockNumber: head } : {}) })), ended.get(land) ?? 0n];
      const count = read > known ? read : known;
      if (count > BigInt(r.index)) continue;
      if (count < BigInt(r.index)) throw new Error(`it opens when the count of its LAND, now ${count}, gets to ${r.index}`);
      if (await cancels(r.what, SEPOLIA_RENTALS, () => encodeFunctionData({ abi: CALLS, functionName: "bumpAssetIndex", args }))) ended.set(land, BigInt(r.index) + 1n);
    } catch (e) {
      left.push(`what ${x.name} was asked ${r.what} may still be open: ${plainError(e)}`);
    }
  }
  return { cancelled, left };
}
