// What the tests do on chain by themselves, from a wallet and with no page: the state a use case starts from when it sends
// for real, and the tidying after it.
import { setTimeout as sleep } from "node:timers/promises";
import { decodeFunctionData, encodeFunctionData, erc20Abi, erc721Abi, maxUint256, parseAbi, parseEventLogs, type Hex } from "viem";
import { allSent } from "./actor.mts";
import { CALLS, contractName, COUPON_CALLS } from "./asked.mts";
import { SEPOLIA_RENTALS } from "./contracts.mts";
import { AMOY, placeOf, SEPOLIA } from "./places.mts";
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
const named = (p: Permission) => contractName(p.for) + (p.what === "MANA" ? " to spend its MANA"
  : " to move its items" + (p.of ? " in " + contractName(p.of) : ""));
/** How the permissions of a wallet went back: `left`, the ones that may not be as they were. */
type Back = { said: string; left: string[] };
/** Every permission of a wallet as it is now. The function it returns puts them all back, one that fails or not, and says
 * how many it had to. `late`: how many of what the wallet sent may still be mined, and change one. */
export async function permissionsNow(c: Chain, name: string, wallet: Person["wallet"], only?: Permission[]): Promise<(late?: number) => Promise<Back>> {
  const x = { name, address: wallet.address, wallet };
  const list = only ?? all(c);
  const were = await Promise.all(list.map((p) => given(c, x, p)));
  return async (late = 0) => {
    let changed = 0;
    const left = late ? [`${name}'s permissions may not stay as they were: ${late === 1 ? "a transaction" : `${late} transactions`} of the batch may still be mined`] : [];
    for (const [n, p] of list.entries()) {
      try {
        if ((await given(c, x, p)) === were[n]) continue;
        await give(c, x, p, were[n]!);
        if (only && await given(c, x, p) !== were[n]) throw new Error("the permission did not return to its starting value");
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

/** The call that ends a discount, from what its creator signed. */
export function endCall({ signature, message }: Pick<SignedTrade, "signature" | "message">): Hex {
  const { checks: c, couponAddress, data } = message as { checks: Checks; couponAddress: Hex; data: Hex };
  const checks = {
    uses: BigInt(c.uses), expiration: BigInt(c.expiration), effective: BigInt(c.effective), salt: c.salt,
    contractSignatureIndex: BigInt(c.contractSignatureIndex), signerSignatureIndex: BigInt(c.signerSignatureIndex),
    allowedRoot: c.allowedRoot, allowedProof: [], externalChecks: c.externalChecks ?? [],
  };
  return encodeFunctionData({ abi: COUPON_CALLS, functionName: "cancelSignature", args: [[{ signature, checks, couponAddress, data, callerData: "0x" }]] });
}
/** Lets `minter` sell the new items of a collection that `x` made, or stops letting it. */
export const opensSalesTo = (c: Chain, x: Sender, collection: string, minter: Hex, on: boolean): Promise<unknown> =>
  call(c, x, collection, encodeFunctionData({ abi: CALLS, functionName: "setMinters", args: [[minter], [on]] }));

const relayCalls = parseAbi([
  "function executeMetaTransaction(address,bytes,bytes)",
  "function executeMetaTransaction(address,bytes,bytes32,bytes32,uint8)",
]);

function innerCall(input: Hex) {
  try {
    const { args } = decodeFunctionData({ abi: relayCalls, data: input });
    return args[1];
  } catch { return input; }
}

function terminal(input: Hex, cancellation: Hex, accept: boolean) {
  if (input.toLowerCase() === cancellation.toLowerCase()) return true;
  if (!accept) return false;
  try {
    const decoded = decodeFunctionData({ abi: CALLS, data: input });
    if (decoded.functionName === "cancelSignature") {
      // Create fills the unsigned outgoing beneficiary with zero when cancelling.
      const [trade] = decoded.args[0];
      if (!trade || decoded.args[0].length !== 1 || !trade.sent.every(a => BigInt(a.beneficiary) === 0n)) return false;
      const sent = trade.sent.map(a => ({ ...a, beneficiary: trade.signer }));
      return encodeFunctionData({ abi: CALLS, functionName: "cancelSignature",
        args: [[{ ...trade, sent }]] }).toLowerCase() === cancellation.toLowerCase();
    }
    if (decoded.functionName !== "accept") return false;
    return decoded.args[0].some(trade => {
      // The taker supplies the beneficiary of the outgoing assets. Restore the signer's
      // value used by cancelCall before comparing every signed field.
      const sent = trade.sent.map(asset => ({ ...asset, beneficiary: trade.signer }));
      return trade.checks.uses === 1n && encodeFunctionData({ abi: CALLS, functionName: "cancelSignature",
        args: [[{ ...trade, sent }]] }).toLowerCase() === cancellation.toLowerCase();
    });
  } catch { return false; }
}

/** A 504 can name a transaction in its message. It only counts after its receipt and call are checked. */
async function callsMade(c: Context, note: (text: string) => void) {
  const hashes = new Map<Hex, boolean>();
  for (const x of [c.a, c.b]) {
    if (!x.wallet) continue;
    for (const hash of x.wallet.sent) if (!hashes.has(hash)) hashes.set(hash, false);
    for (const reply of x.relay) {
      const timeout = reply.status === 504;
      const hash = reply.hash ?? reply.unconfirmed;
      if (hash) hashes.set(hash, timeout || !!hashes.get(hash));
    }
  }
  const made = await Promise.all([...hashes].map(async ([hash, timeout]) => {
    try {
      const { status, blockNumber } = await c.chain.waitForTransactionReceipt({ hash, timeout: LATE_MS });
      if (status !== "success") {
        if (timeout) note("The transaction named in the relay’s 504 reverted");
        return [];
      }
      // A node that is behind may not have the transaction. Its block still counts.
      const tx = await c.chain.getTransaction({ hash }).catch(() => undefined);
      if (!tx && timeout) note("The transaction named in the relay’s 504 was mined, and its call can't be read");
      return [{ to: tx?.to?.toLowerCase(), input: tx && innerCall(tx.input), timeout, blockNumber }];
    } catch {
      if (timeout) note("The outcome of the transaction named in the relay’s 504 is still unknown");
      return [];
    }
  }));
  return made.flat();
}

type Reprice = { chain: Context["chain"]; envelope: () => Hex | undefined };

async function minedRemoval(x: Person, original: SignedTrade, { chain, envelope }: Reprice) {
  const reply = x.relay[0];
  // A 504 can name the cancellation. It is only a candidate for the checks below.
  const relayed = reply?.hash ?? reply?.unconfirmed;
  const hash = relayed ?? (reply?.notSent ? x.wallet.sent[0] : undefined);
  const market = AMOY.marketplace.toLowerCase();
  const input = envelope();
  if (!hash || !/^0x[\da-f]{64}$/i.test(hash) || !input || x.cut.length || x.relayed.length !== 1 || x.relay.length !== 1 ||
      x.wallet.submissions !== (relayed ? 0 : 1) || x.wallet.sent.length !== x.wallet.submissions ||
      original.contract.toLowerCase() !== market || chain.chain.id !== AMOY.chain.id || await chain.getChainId() !== AMOY.chain.id)
    return false;
  // The relay can answer before the call is in a block. A longer read costs nothing.
  const receipt = await chain.waitForTransactionReceipt({ hash, timeout: MINED_MS });
  if (receipt.status !== "success" || receipt.transactionHash !== hash || receipt.to?.toLowerCase() !== market ||
      !/^0x[\da-f]{64}$/i.test(receipt.blockHash) || typeof receipt.blockNumber !== "bigint") return false;
  const tx = await chain.getTransaction({ hash });
  if (tx.hash !== hash || tx.chainId !== AMOY.chain.id || tx.value !== 0n || tx.to?.toLowerCase() !== market ||
      tx.blockHash !== receipt.blockHash || tx.blockNumber !== receipt.blockNumber ||
      tx.from.toLowerCase() !== receipt.from.toLowerCase()) return false;
  if (relayed ? tx.input.toLowerCase() !== input.toLowerCase() : tx.from.toLowerCase() !== x.address.toLowerCase()) return false;
  const actual = relayed ? innerCall(tx.input) : tx.input;
  const expected = cancelCall(x.address, original);
  return actual.slice(0, 10) === expected.slice(0, 10) && terminal(actual, expected, true);
}

/** Signing and cleanup share a single verdict, including a failed or timed-out read. */
const storeCancellations = new WeakMap<Person, { original?: Hex; confirmed?: () => Promise<boolean>; replacementAttempted?: boolean }>();
export function oneStoreCancellation(x: Person, reprice?: Reprice) {
  if (!reprice) {
    storeCancellations.set(x, {});
    return;
  }
  const original = x.wallet.signed[0]!;
  let result: Promise<boolean> | undefined;
  const confirmed = () => result ??= minedRemoval(x, original, reprice).catch(() => false);
  storeCancellations.set(x, { original: original.signature, confirmed });
  let asked = false;
  x.wallet.beforeReplacement = async () => {
    if (asked) throw new Error("Only one replacement listing is allowed");
    asked = true;
    if (!await confirmed() || x.cut.length || x.relayed.length !== 1)
      throw new Error("Reconcile the first listing's cancellation before signing a replacement");
  };
}

/** How many of `x`'s rental listings of a LAND have ended, at block `since` or a later one while a node answers with it. */
async function endedAt(c: Context, x: Person, args: readonly [Hex, bigint], since: bigint): Promise<bigint> {
  const read = (at: { blockNumber?: bigint } = {}) => c.chain.readContract({ address: SEPOLIA_RENTALS, abi: COUNTS, functionName: "getAssetIndex", args: [...args, x.address], ...at });
  for (const until = Date.now() + LATE_MS; since && Date.now() < until; await sleep(1_000)) {
    const blockNumber = await c.chain.getBlockNumber({ cacheTime: 0 }).catch(() => 0n);
    const count = blockNumber >= since ? await read({ blockNumber }).catch(() => undefined) : undefined;
    if (count !== undefined) return BigInt(count);
  }
  return BigInt(await read());
}
/** Cancels each listing, offer and discount that `x` signed in the run and that nobody took or cancelled in it, whether or not the
 * Shop has it. A listing of a token that moved is no longer shown, and would be good again if the token came back. `left`:
 * the ones it couldn't cancel. */
export async function cancelLeftOpen(c: Context, x: Person, note: (text: string) => void = () => {}): Promise<{ cancelled: number; left: string[] }> {
  const open = [...x.wallet.signed.map((t) => ({ ...t, ends: () => cancelCall(x.address, t) })), ...x.wallet.discounts.map((t) => ({ ...t, ends: () => endCall(t) }))];
  const store = storeCancellations.get(x);
  const made = open.length && (!store?.confirmed || store.replacementAttempted) ? await callsMade(c, note) : [];
  const left: string[] = [];
  let cancelled = 0;
  let originalClosed = false;
  for (const trade of open) {
    let cancellation: Hex;
    try { cancellation = trade.ends(); }
    catch {
      left.push(`The signed terms for ${x.name} could not be checked and may still be open`);
      continue;
    }
    const first = store?.original === trade.signature && store.confirmed;
    if (first && await first()) {
      originalClosed = true;
      continue;
    }
    const previous = !first && made.find(({ to, input }) => input && to === trade.contract.toLowerCase() &&
      terminal(input, cancellation, trade.message.sent !== undefined));
    if (previous) {
      if (previous.timeout) note(`The transaction named in the relay’s 504 already succeeded for ${x.name}’s signed order. No second cancellation was sent.`);
      continue;
    }
    // A verified cancellation of the first listing does not spend the replacement's cleanup attempt.
    // A definite RPC refusal retracts the hash, but still consumes the single direct attempt.
    if (store && originalClosed && !store.replacementAttempted && x.wallet.signed.length === 2 &&
        trade.signature === x.wallet.signed[1]!.signature && trade.signature !== store.original) {
      store.replacementAttempted = true;
    } else if (store && (x.wallet.submissions || (await allSent(x, 0)).length)) {
      left.push("Reconcile " + x.name + "’s store cancellation before trying again. It may still be open. No second payment was requested.");
      continue;
    }
    // Another buyer's receipt is absent from both wallets. A transfer alone does not consume the listing.
    if (trade.usageKey && c.chain.chain.id === SEPOLIA.chain.id && trade.contract.toLowerCase() === SEPOLIA.marketplace.toLowerCase()) {
      const used = await c.chain.readContract({ address: trade.contract, abi: parseAbi(["function signatureUses(bytes32) view returns (uint256)"]),
        functionName: "signatureUses", args: [trade.usageKey] }).catch(() => undefined);
      if (used === 1n && String((trade.message.checks as Checks)?.uses) === "1") {
        note("The marketplace confirms the public listing was used. No cancellation was sent.");
        continue;
      }
    }
    try {
      await call(c, x, trade.contract, cancellation);
      cancelled++;
    } catch (e) {
      left.push(`what ${x.name} was asked ${trade.what} may still be open: ${plainError(e)}`);
    }
  }
  // Every rental listing of a LAND ends as its count grows, which a rental or a removal does too. One signed for the next
  // count opens then: each is looked at in turn, and a node that is behind doesn't hide what was just taken down.
  // One that was sent and not mined yet may be renting it: it is waited for first.
  const mined = x.wallet.rentals.length ? await callsMade(c, note) : [];
  const since = mined.reduce((last, { blockNumber = 0n }) => (blockNumber > last ? blockNumber : last), 0n);
  const ended = new Map<string, bigint>();
  for (const r of [...x.wallet.rentals].sort((one, other) => Number(BigInt(one.index) - BigInt(other.index)))) {
    const land = `${r.contract}:${r.tokenId}`;
    try {
      const args = [r.contract, BigInt(r.tokenId)] as const;
      const [read, known] = [await endedAt(c, x, args, since), ended.get(land) ?? 0n];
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
