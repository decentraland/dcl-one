// Tops the scenario's wallets up from the treasury, on the run's testnet, before a run: a wallet under half its target gets
// what it lacks to reach it, so most runs send nothing.
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, formatEther, http, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { feesFor } from "./fees.mts";
import { AMOY, SEPOLIA, placeOf, type Place } from "./places.mts";
import type { Restored, Tx } from "./report.mts";
import { DEFAULT_RPC, dispatch } from "./wallet.mts";

/** `gas`: what the chain's gas is paid in, POL on Amoy and ETH on Sepolia. */
export type Funds = { gas: bigint; mana: bigint };
export type TopUp = { to: Hex; name: string } & Funds;

/** A setting's amount of a token, in wei: over 0 and up to `most`, or `fallback` when it is not set. */
export function amountFrom<K extends string>(env: Partial<Record<K, string>>, name: K, fallback: string, most: number): bigint {
  const value = env[name]?.trim() || fallback;
  if (!/^\d+(\.\d{1,18})?$/.test(value) || Number(value) <= 0 || Number(value) > most) throw new Error(`${name} must be an amount over 0 and up to ${most}`);
  return parseEther(value);
}

/** What each wallet is brought up to: E2E_TARGET_POL or E2E_TARGET_ETH, and E2E_TARGET_MANA. Small by default, since test
 * coins are scarce. */
export const targetFunds = (env: { E2E_TARGET_POL?: string; E2E_TARGET_ETH?: string; E2E_TARGET_MANA?: string }, { coin }: Pick<Place, "coin">): Funds => ({
  gas: coin === "POL" ? amountFrom(env, "E2E_TARGET_POL", "0.15", 1) : amountFrom(env, "E2E_TARGET_ETH", "0.05", 0.2),
  mana: amountFrom(env, "E2E_TARGET_MANA", "3", 50),
});
/** What the treasury keeps for the gas of its own transfers. */
export const TREASURY_GAS = { POL: parseEther("0.05"), ETH: parseEther("0.01") };

/** What every use case needs: two items or offers at the run's price, which none goes over. */
export const TWO_OF_EACH = (price: bigint) => ({ a: price * 2n, b: price * 2n });
/** Up to the target, or to what the run needs when that is more; nothing while it holds what it needs and half its target. */
const lacking = (has: bigint, target: bigint, need = 0n) => (has < need || has * 2n < target ? (need > target ? need : target) - has : 0n);

/** `needs`: the MANA a wallet must hold for the run, whatever its target. */
export function planTopUps(wallets: { to: Hex; name: string; funds: Funds; needs?: bigint | undefined }[], target: Funds): TopUp[] {
  return wallets
    .map(({ to, name, funds, needs }) => ({ to, name, gas: lacking(funds.gas, target.gas), mana: lacking(funds.mana, target.mana, needs) }))
    .filter((t) => t.gas > 0n || t.mana > 0n);
}

/** What the treasury is short of for `plan`, or null when it covers it. */
export function treasuryShortfall(treasury: Funds, plan: TopUp[], coin: Place["coin"]): string | null {
  if (!plan.length) return null;
  const gas = plan.reduce((sum, t) => sum + t.gas, TREASURY_GAS[coin]);
  const mana = plan.reduce((sum, t) => sum + t.mana, 0n);
  const short = [treasury.gas < gas && `${formatEther(gas - treasury.gas)} ${coin}`, treasury.mana < mana && `${formatEther(mana - treasury.mana)} MANA`].filter(Boolean);
  return short.length ? short.join(" and ") : null;
}

export function localRpc(url: string) {
  const { protocol, hostname } = new URL(url);
  return (protocol === "http:" || protocol === "https:") && ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}
const rpcTransport = (url: string) => http(url, localRpc(url) ? { fetchOptions: { redirect: "error" } } : undefined);
export const clientAt = ({ chain }: Place, rpc?: string) => createPublicClient({ chain, transport: rpcTransport(rpc ?? DEFAULT_RPC[chain.id]!) });
/** Reads one testnet, which it names: what takes one knows from it where it is. */
export type ChainClient = ReturnType<typeof clientAt>;

export function rpcNodes(env: NodeJS.ProcessEnv) {
  function node(place: Place, setting?: string) {
    const rpc = setting ?? DEFAULT_RPC[place.chain.id]!;
    return { rpc, chain: clientAt(place, rpc) };
  }
  return { Amoy: node(AMOY, env.E2E_RPC_AMOY), Sepolia: node(SEPOLIA, env.E2E_RPC_SEPOLIA) };
}
export type Nodes = ReturnType<typeof rpcNodes>;
export const walletTransport = (nodes: Nodes) => (id: number) => rpcTransport(nodes[placeOf(id).name].rpc);

export async function loopbackAnvil(chain: ChainClient, expected?: number): Promise<boolean> {
  try {
    if (!chain.transport.url || !localRpc(chain.transport.url)) return false;
    const version = await chain.request({ method: "web3_clientVersion" }, { retryCount: 0 });
    if (!/^anvil(?:\/|$)/i.test(version)) return false;
    return expected === undefined || Number(await chain.request({ method: "eth_chainId" }, { retryCount: 0 })) === expected;
  } catch {
    return false;
  }
}

/** The relay's balance around a run: read before it, and again after it only if that account did pay for `txs`. */
export async function relayBalance(chain: ChainClient, account: Hex | null) {
  const read = async () => (account ? Number(formatEther(await chain.getBalance({ address: account }))) : undefined);
  const before = await read().catch(() => undefined);
  return async (txs: Tx[]): Promise<{ before?: number; after?: number }> => {
    const relayed = txs.find((t) => t.by.startsWith("the relay"));
    const receipt = relayed && (await chain.getTransactionReceipt({ hash: relayed.hash }).catch(() => null));
    return receipt && receipt.from.toLowerCase() === account?.toLowerCase() ? { before, after: await read().catch(() => undefined) } : {};
  };
}

export async function fundsOf(chain: ChainClient, address: Hex): Promise<Funds> {
  const [gas, mana] = await Promise.all([chain.getBalance({ address }), chain.readContract({ address: placeOf(chain.chain.id).mana, abi: erc20Abi, functionName: "balanceOf", args: [address] })]);
  return { gas, mana };
}

/** Sends one top-up at a time. Each attempt stays in its step unless the node explicitly refused it. */
export async function topUp(chain: ChainClient, key: Hex, plan: TopUp[], onDispatch: (hash: Hex) => () => void, rpc?: string): Promise<void> {
  const { chain: at, name, coin, mana } = placeOf(chain.chain.id);
  const chainId = await chain.getChainId();
  if (chainId !== at.id) throw new Error(`refused: the RPC is on chain ${chainId}, not ${name}`);
  const account = privateKeyToAccount(key);
  const short = treasuryShortfall(await fundsOf(chain, account.address), plan, coin);
  if (short) throw new Error(`the treasury is short of ${short} on ${name}`);
  const treasury = createWalletClient({ account, chain: at, transport: rpcTransport(rpc ?? DEFAULT_RPC[at.id]!) });
  // One still waiting isn't in anyone's balance yet: this plan would send it twice.
  const [latest, pending] = await Promise.all([chain.getTransactionCount({ address: account.address }), chain.getTransactionCount({ address: account.address, blockTag: "pending" })]);
  if (pending > latest) throw new Error(`the treasury has a transaction still waiting on ${name}: run again once it is mined`);
  const transfer = async (tx: { to: Hex; value?: bigint; data?: Hex }) => {
    const ready = await treasury.prepareTransactionRequest({ ...tx, ...(await feesFor(at.id, chain)) });
    const serializedTransaction = await treasury.signTransaction(ready);
    const hash = await dispatch(serializedTransaction, onDispatch, () => treasury.sendRawTransaction({ serializedTransaction }));
    const receipt = await chain.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`the top-up ${hash} reverted`);
  };
  for (const t of plan) {
    if (t.gas > 0n) await transfer({ to: t.to, value: t.gas });
    if (t.mana > 0n) await transfer({ to: mana, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [t.to, t.mana] }) });
  }
}

/** Each wallet here is used only to restore the batch's permissions. */
export async function permissionFees(chain: ChainClient, name: string, wallet: { sent: Hex[]; lost: number }): Promise<Restored | undefined> {
  if (!wallet.sent.length && !wallet.lost) return;
  const tx: Tx[] = [...new Set(wallet.sent)].map(hash => ({ hash, by: name }));
  await readFees(chain, tx);
  for (const payment of tx) payment.fee ??= null;
  return { on: placeOf(chain.chain.id).name, tx, unresolved: Array.from({ length: wallet.lost }, () => name) };
}

/** Fills in what each transaction cost, from its receipt; one that isn't mined yet stays without a fee. */
export async function readFees(chain: ChainClient, txs: Tx[]): Promise<void> {
  await Promise.all(
    txs.map(async (tx) => {
      const receipt = await chain.getTransactionReceipt({ hash: tx.hash }).catch(() => null);
      if (receipt?.transactionHash?.toLowerCase() === tx.hash.toLowerCase() &&
          (receipt.status === "success" || receipt.status === "reverted") && receipt.gasUsed > 0n && receipt.effectiveGasPrice >= 0n)
        tx.fee = Number(formatEther(receipt.gasUsed * receipt.effectiveGasPrice));
    }),
  );
}
