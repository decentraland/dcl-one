// What the tests do on chain by themselves, from a wallet and with no page: the state a use case starts from when it sends
// for real, and the tidying after it.
import { encodeFunctionData, erc20Abi, erc721Abi, maxUint256, parseAbi, type Hex } from "viem";
import { CALLS, contractName } from "./asked.mts";
import { AMOY_CREDITS_MANAGER, AMOY_MANA, AMOY_TRADE_CONTRACTS } from "./contracts.mts";
import { plainError } from "./report.mts";
import type { Context, Person } from "./scenarios.mts";
import type { Token } from "./shop.mts";
import type { SignedTrade } from "./wallet.mts";

const MINED_MS = 2 * 60_000;
/** What a transaction of a step that is over still gets to be mined. */
const LATE_MS = 30_000;

type Chain = Pick<Context, "amoy" | "item">;
type Sender = Pick<Person, "name" | "address" | "wallet">;
/** Sends one call from `x`'s own wallet, which pays for it, and waits until it is mined. */
async function call(c: Chain, x: Sender, to: string, data: Hex): Promise<void> {
  const hash = await x.wallet.sendOwn({ to, data });
  const { status } = await c.amoy.waitForTransactionReceipt({ hash, timeout: MINED_MS });
  if (status !== "success") throw new Error(`${x.name}'s transaction ${hash} reverted`);
}

/** One thing that `x` lets a contract of the Shop move: its MANA, or its items of the run's collection. */
export type Permission = { what: "MANA" | "items"; for: string };
/** How much of it: an amount of MANA in wei, where one with no limit stays so while it is spent, or 1 for items. */
async function given(c: Chain, x: Pick<Sender, "address">, p: Permission): Promise<bigint> {
  if (p.what === "items") return (await c.amoy.readContract({ address: c.item.contract as Hex, abi: erc721Abi, functionName: "isApprovedForAll", args: [x.address, p.for as Hex] })) ? 1n : 0n;
  const wei = await c.amoy.readContract({ address: AMOY_MANA, abi: erc20Abi, functionName: "allowance", args: [x.address, p.for as Hex] });
  return wei > maxUint256 / 2n ? maxUint256 : wei;
}
const give = (c: Chain, x: Sender, p: Permission, much: bigint): Promise<void> =>
  p.what === "MANA"
    ? call(c, x, AMOY_MANA, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [p.for as Hex, much] }))
    : call(c, x, c.item.contract, encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [p.for as Hex, much > 0n] }));
export const isOn = async (c: Chain, x: Pick<Sender, "address">, p: Permission): Promise<boolean> => (await given(c, x, p)) > 0n;
/** Turns it on or off when it isn't so already, and says whether it had to. */
export async function permit(c: Chain, x: Sender, p: Permission, on: boolean): Promise<boolean> {
  if ((await isOn(c, x, p)) === on) return false;
  await give(c, x, p, on ? maxUint256 : 0n);
  return true;
}
const ALL: Permission[] = [...AMOY_TRADE_CONTRACTS.filter((a) => a !== AMOY_MANA), AMOY_CREDITS_MANAGER].flatMap((contract) => (["MANA", "items"] as const).map((what) => ({ what, for: contract })));
/** Leaves `x` with these permissions on, and no other. */
export async function permitOnly(c: Chain, x: Sender, wanted: Permission[]): Promise<void> {
  for (const p of ALL) await permit(c, x, p, wanted.some((w) => w.what === p.what && w.for === p.for));
}
const named = (p: Permission) => `${contractName(p.for)} ${p.what === "MANA" ? "to spend its MANA" : "to sell its items"}`;
/** Every permission of a wallet as it is now. The function it returns puts them all back, one that fails or not, and says
 * how many it had to, and which ones `left` as they shouldn't be. */
export async function permissionsNow(c: Chain, name: string, wallet: Person["wallet"]): Promise<() => Promise<{ said: string; left: string[] }>> {
  const x = { name, address: wallet.address, wallet };
  const were = await Promise.all(ALL.map((p) => given(c, x, p)));
  return async () => {
    let changed = 0;
    const left: string[] = [];
    for (const [n, p] of ALL.entries()) {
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

export const moveToken = (c: Context, x: Person, token: Token, to: Hex): Promise<void> =>
  call(c, x, token.contract, encodeFunctionData({ abi: parseAbi(["function safeTransferFrom(address, address, uint256)"]), args: [x.address, to, BigInt(token.tokenId)] }));
export const sendMana = (c: Context, x: Person, wei: bigint, to: Hex): Promise<void> => call(c, x, AMOY_MANA, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, wei] }));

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
      const { status } = await c.amoy.waitForTransactionReceipt({ hash, timeout: LATE_MS });
      return status === "success" ? [(await c.amoy.getTransaction({ hash })).input.toLowerCase()] : [];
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
  return { cancelled, left };
}
