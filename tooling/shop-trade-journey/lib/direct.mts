// What the tests do on chain by themselves, from a wallet and with no page: the state a use case starts from when it sends
// for real, and the tidying after it.
import { waitUntil } from "../../../library/async/index.ts";
import { encodeFunctionData, erc20Abi, erc721Abi, maxUint256, parseAbi, parseEventLogs, type Hex } from "viem";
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
type Back = { said: string; left: string[] };
/** Every permission of a wallet as it is now. The function it returns puts them all back, one that fails or not, and says
 * how many it had to. `late`: how many of what the wallet sent may still be mined, and change one. `last`: the last block that has
 * something that it sent. */
export async function permissionsNow(c: Chain, name: string, wallet: Person["wallet"]): Promise<(late?: number, last?: bigint) => Promise<Back>> {
  const x = { name, address: wallet.address, wallet };
  const list = all(c);
  const were = await Promise.all(list.map((p) => given(c, x, p)));
  return async (late = 0, last = 0n) => {
    let changed = 0;
    const left = late ? [`${name}'s permissions may not stay as they were: ${late === 1 ? "a transaction" : `${late} transactions`} of the batch may still be mined`] : [];
    // A node that is behind would tell of them as they were before the batch touched them.
    const head = last ? await waitUntil(async () => {
      const block = await c.chain.getBlockNumber({ cacheTime: 0 }).catch(() => undefined);
      return block !== undefined && block >= last ? block : undefined;
    }, { timeoutMs: LATE_MS, initialDelayMs: 1000, maxDelayMs: 5000, description: "the node to have it all" }).catch(() => null) : undefined;
    if (head === null) left.push(`${name}'s permissions may not be as they were: the node didn't get to block ${last}`);
    for (const [n, p] of list.entries()) {
      try {
        if ((await given(c, x, p, head ?? undefined)) === were[n]) continue;
        await give(c, x, p, were[n]!);
        changed++;
      } catch (e) {
        left.push(`${name}'s permission for ${named(p)} may not be as it was: ${plainError(e)}`);
      }
    }
    return { said: changed ? `${name}'s permissions: ${changed} put back` : `${name}'s permissions: none to put back`, left };
  };
}

const lastOf = (receipts: ({ blockNumber?: bigint } | null)[]) => receipts.reduce((last, r) => ((r?.blockNumber ?? 0n) > last ? r!.blockNumber! : last), 0n);
/** What came of all that these windows sent: the last block that has something of it, and whether nobody knows of some. */
export async function settled(c: Context, who: Person[]): Promise<{ last: bigint; unknown: boolean }> {
  const sent = (await Promise.all(who.filter((x) => x?.wallet).map((x) => allSent(x, LATE_MS)))).flat();
  const mined = await Promise.all(sent.map((hash) => hash && c.chain.waitForTransactionReceipt({ hash, timeout: LATE_MS }).catch(() => null)));
  return { last: lastOf(mined), unknown: mined.some((r) => !r) };
}
/** Puts back the permissions of each wallet, one wallet after another. It first waits for what they all `sent`, at the same
 * time: a permission that isn't mined yet would be read as it was. Null: one that may have gone out, and nobody knows which. */
export async function putBack(wallets: { chain: Pick<Chain["chain"], "waitForTransactionReceipt">; sent: (Hex | null)[]; back: (late: number, last: bigint) => Promise<Back> }[], tell: (b: Back) => void): Promise<void> {
  const late = await Promise.all(wallets.map(async ({ chain, sent }) => {
    const mined = await Promise.all(sent.map((hash) => hash && chain.waitForTransactionReceipt({ hash, timeout: LATE_MS }).catch(() => null)));
    return { late: mined.filter((m) => !m).length, last: lastOf(mined) };
  }));
  for (const [n, { back }] of wallets.entries()) tell(await back(late[n]!.late, late[n]!.last));
}

export const moveToken = (c: Context, x: Person, token: Token, to: Hex): Promise<{ blockNumber: bigint }> =>
  call(c, x, token.contract, encodeFunctionData({ abi: parseAbi(["function safeTransferFrom(address, address, uint256)"]), args: [x.address, to, BigInt(token.tokenId)] }));
/** Gives `x` its token back when `other` has it, however far the use case got. The owner is read once what they sent is mined, or
 * a transfer on its way would be missed. While nobody knows what became of something that `other` sent, which may be this very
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
