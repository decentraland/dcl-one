// Tops the scenario's wallets up from the treasury, on Amoy only, before a run: a wallet under half its target gets
// what it lacks to reach it, so most runs send nothing.
import { createPublicClient, createWalletClient, erc20Abi, formatEther, http, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygonAmoy } from "viem/chains";
import { AMOY_MANA } from "./contracts.mts";
import { feesFor } from "./fees.mts";
import type { Tx } from "./report.mts";
import { DEFAULT_RPC } from "./wallet.mts";

export type Funds = { pol: bigint; mana: bigint };
export type TopUp = { to: Hex; name: string } & Funds;

/** A setting's amount of a token, in wei: over 0 and up to `most`, or `fallback` when it is not set. */
export function amountFrom<K extends string>(env: Partial<Record<K, string>>, name: K, fallback: string, most: number): bigint {
  const value = env[name]?.trim() || fallback;
  if (!/^\d+(\.\d{1,18})?$/.test(value) || Number(value) <= 0 || Number(value) > most) throw new Error(`${name} must be an amount over 0 and up to ${most}`);
  return parseEther(value);
}

/** What each wallet is brought up to: E2E_TARGET_POL and E2E_TARGET_MANA, small by default since test POL is scarce. */
export const targetFunds = (env: { E2E_TARGET_POL?: string; E2E_TARGET_MANA?: string }): Funds => ({
  pol: amountFrom(env, "E2E_TARGET_POL", "0.15", 1),
  mana: amountFrom(env, "E2E_TARGET_MANA", "3", 50),
});
/** What the treasury keeps for the gas of its own transfers. */
const TREASURY_GAS = parseEther("0.05");

/** Up to the target, or to what the run needs when that is more; nothing while it holds what it needs and half its target. */
const lacking = (has: bigint, target: bigint, need = 0n) => (has < need || has * 2n < target ? (need > target ? need : target) - has : 0n);

/** `needs`: the MANA a wallet must hold for the run, whatever its target. */
export function planTopUps(wallets: { to: Hex; name: string; funds: Funds; needs?: bigint | undefined }[], target: Funds): TopUp[] {
  return wallets
    .map(({ to, name, funds, needs }) => ({ to, name, pol: lacking(funds.pol, target.pol), mana: lacking(funds.mana, target.mana, needs) }))
    .filter((t) => t.pol > 0n || t.mana > 0n);
}

/** What the treasury is short of for `plan`, or null when it covers it. */
export function treasuryShortfall(treasury: Funds, plan: TopUp[]): string | null {
  if (!plan.length) return null;
  const pol = plan.reduce((sum, t) => sum + t.pol, TREASURY_GAS);
  const mana = plan.reduce((sum, t) => sum + t.mana, 0n);
  const short = [treasury.pol < pol && `${formatEther(pol - treasury.pol)} POL`, treasury.mana < mana && `${formatEther(mana - treasury.mana)} MANA`].filter(Boolean);
  return short.length ? short.join(" and ") : null;
}

export const amoyClient = (rpc?: string) => createPublicClient({ chain: polygonAmoy, transport: http(rpc ?? DEFAULT_RPC[polygonAmoy.id]) });
export type AmoyClient = ReturnType<typeof amoyClient>;

/** The relay's balance around a run, in POL: read before it, and again after it only if that account did pay for `txs`. */
export async function relayBalance(amoy: AmoyClient, account: Hex | null) {
  const read = async () => (account ? Number(formatEther(await amoy.getBalance({ address: account }))) : undefined);
  const before = await read().catch(() => undefined);
  return async (txs: Tx[]): Promise<{ before?: number; after?: number }> => {
    const relayed = txs.find((t) => t.by.startsWith("the relay"));
    const receipt = relayed && (await amoy.getTransactionReceipt({ hash: relayed.hash }).catch(() => null));
    return receipt && receipt.from.toLowerCase() === account?.toLowerCase() ? { before, after: await read().catch(() => undefined) } : {};
  };
}

export async function fundsOf(amoy: AmoyClient, address: Hex): Promise<Funds> {
  const [pol, mana] = await Promise.all([amoy.getBalance({ address }), amoy.readContract({ address: AMOY_MANA, abi: erc20Abi, functionName: "balanceOf", args: [address] })]);
  return { pol, mana };
}

/** Sends `plan` from the treasury, one transaction at a time, and returns the hashes once each is mined. */
export async function topUp(amoy: AmoyClient, key: Hex, plan: TopUp[], onSent: (hash: Hex) => void, rpc?: string): Promise<void> {
  const chainId = await amoy.getChainId();
  if (chainId !== polygonAmoy.id) throw new Error(`refused: the RPC is on chain ${chainId}, not Amoy`);
  const account = privateKeyToAccount(key);
  const short = treasuryShortfall(await fundsOf(amoy, account.address), plan);
  if (short) throw new Error(`the treasury is short of ${short} on Amoy`);
  const treasury = createWalletClient({ account, chain: polygonAmoy, transport: http(rpc ?? DEFAULT_RPC[polygonAmoy.id]) });
  // One still waiting isn't in anyone's balance yet: this plan would send it twice.
  const [latest, pending] = await Promise.all([amoy.getTransactionCount({ address: account.address }), amoy.getTransactionCount({ address: account.address, blockTag: "pending" })]);
  if (pending > latest) throw new Error("the treasury has a transaction still waiting on Amoy: run again once it is mined");
  const mined = async (hash: Hex) => {
    onSent(hash);
    const receipt = await amoy.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`the top-up ${hash} reverted`);
  };
  for (const t of plan) {
    if (t.pol > 0n) await mined(await treasury.sendTransaction({ to: t.to, value: t.pol, ...(await feesFor(polygonAmoy.id, amoy)) }));
    if (t.mana > 0n) await mined(await treasury.writeContract({ address: AMOY_MANA, abi: erc20Abi, functionName: "transfer", args: [t.to, t.mana], ...(await feesFor(polygonAmoy.id, amoy)) }));
  }
}

/** Fills in what each transaction cost, from its receipt; one that isn't mined yet stays without a fee. */
export async function readFees(amoy: AmoyClient, txs: Tx[]): Promise<void> {
  await Promise.all(
    txs.map(async (tx) => {
      const receipt = await amoy.getTransactionReceipt({ hash: tx.hash }).catch(() => null);
      if (receipt) tx.fee = Number(formatEther(receipt.gasUsed * receipt.effectiveGasPrice));
    }),
  );
}
