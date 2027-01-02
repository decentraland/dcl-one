// Require zero ETH, POL, MANA on both networks and Ethereum LAND, Estates and NAMEs.
// Other assets are outside this check. Signing has its own Sepolia restriction.
import { formatEther, encodeFunctionData, erc20Abi, erc721Abi, toHex, type Hex } from "viem";
import { SEPOLIA_LAND, ETHEREUM_ASSETS, POLYGON_MANA } from "./contracts.mts";
import { sellsToEmail } from "./email-budget.mts";
import type { ChainClient } from "./funding.mts";
import { SEPOLIA } from "./places.mts";
import { tokensOf } from "./shop.mts";
import type { Actor } from "./actor.mts";
import type { RunRecord, Tx } from "./report.mts";

export type Mainnets = { ethereum?: string; polygon?: string };
async function readOnly(url: string, method: string, params: unknown[]) {
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
  });
  const reply = await response.json();
  if (!response.ok || reply.jsonrpc !== "2.0" || reply.id !== 1 || reply.error) throw new Error();
  return reply.result as unknown;
}
export async function checkMainnets(address: Hex, nodes: Mainnets, read = readOnly) {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [address] });
  for (const [id, url, tokens] of [[1, nodes.ethereum, ETHEREUM_ASSETS], [137, nodes.polygon, [POLYGON_MANA]]] as const) {
    if (!url || URL.parse(url)?.protocol !== "https:") throw new Error("set E2E_RPC_MAINNET and E2E_RPC_POLYGON to HTTPS endpoints for the two mainnets");
    try {
      if (await read(url, "eth_chainId", []) !== toHex(id)) throw new Error();
      const native = await read(url, "eth_getBalance", [address, "latest"]);
      const assets = await Promise.all(tokens.map(to => read(url, "eth_call", [{ to, data }, "latest"])));
      if (native === "0x0" && assets.every(value => value === toHex(0n, { size: 32 }))) continue;
    } catch {
      throw new Error(`the email account's mainnet check failed on chain ${id}`);
    }
    throw new Error(`the email account needs confirmed zero balances on chain ${id}`);
  }
}

export type Holdings = { nonce: number; gas: bigint; mana: bigint; lands: string[] };
export function compareHoldings(expected: Holdings, actual: Holdings) {
  for (const key of ["nonce", "gas", "mana", "lands"] as const) {
    if (key === "lands" ? expected.lands.toSorted().join() !== actual.lands.toSorted().join() : expected[key] !== actual[key])
      throw new Error(`the email account's ${key} changed outside the plan`);
  }
}

/** The catalogue supplies candidates. Verify the count and ownership at the same block as the balances. */
async function balances(chain: ChainClient, sites: string, address: Hex) {
  if (await chain.getChainId() !== SEPOLIA.chain.id) throw new Error("email-wrong-chain");
  const blockNumber = await chain.getBlockNumber({ cacheTime: 0 });
  return {
    async nonce() {
      const [mined, pending] = await Promise.all([
        chain.getTransactionCount({ address, blockNumber }),
        chain.getTransactionCount({ address, blockTag: "pending" }),
      ]);
      if (mined !== pending) throw new Error("email-nonce-pending");
      return mined;
    },
    gas: () => chain.getBalance({ address, blockNumber }),
    mana: () => chain.readContract({ address: SEPOLIA.mana, abi: erc20Abi, functionName: "balanceOf", args: [address], blockNumber }),
    async lands() {
      const [count, listed] = await Promise.all([
        chain.readContract({ address: SEPOLIA_LAND, abi: erc721Abi, functionName: "balanceOf", args: [address], blockNumber }),
        tokensOf(sites, SEPOLIA_LAND, address),
      ]);
      const lands = [...new Set(listed.map(t => String(BigInt(t.tokenId))))];
      const owners = await Promise.all(lands.map(id => chain.readContract({ address: SEPOLIA_LAND, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(id)], blockNumber })));
      if (count !== BigInt(lands.length) || owners.some(owner => owner.toLowerCase() !== address.toLowerCase())) throw new Error("email-lands-unverified");
      return lands;
    },
  };
}

export type EmailAudit = { /** The case, or which of its two paid runs. */ caseId?: string; attempts: { hash: Hex; cost: bigint; gas?: bigint }[]; expires?: number; published?: boolean;
  /** The listing that this run has signed, until the chain shows it cancelled. */
  listing?: { price: string; expires: number; rent?: true; published?: boolean; id?: string; state(): Promise<"bought" | "rented" | "cancelled" | "open"> } };
export async function emailFunds(chain: ChainClient, sites: string, address: Hex, mainnets: Mainnets) {
  await checkMainnets(address, mainnets);
  const final = () => balances(chain, sites, address);
  const read = await final();
  const [nonce, gas, mana, lands] = await Promise.all([read.nonce(), read.gas(), read.mana(), read.lands()]);
  return {
    expected: { nonce, gas, mana, lands },
    audit: { attempts: [] } as EmailAudit,
    mainnets: () => checkMainnets(address, mainnets),
    pending: () => chain.getTransactionCount({ address, blockTag: "pending" }),
    final, receipt: (hash: Hex) => chain.getTransactionReceipt({ hash }),
  };
}

type FinalChecks = Pick<Awaited<ReturnType<typeof emailFunds>>, "audit" | "expected" | "final"> & {
  receipt(hash: Hex): Promise<{ transactionHash: Hex; from: Hex; gasUsed: bigint; effectiveGasPrice: bigint; status: string }>;
};

// Never let one failure prevent the other end reads. Only fixed codes and confirmed costs reach the report.
export async function reconcileEmail(run: RunRecord, a: Actor, others: Actor[], check: FinalChecks) {
  const failures: string[] = [];
  const { audit, expected } = check;
  const { wallet } = a;
  try {
    if (!a.finishEmail) throw new Error();
    await a.finishEmail();
  } catch { failures.push("email-guard"); }
  if (a.cut.length) failures.push("email-cut");
  if (audit.expires) {
    failures.push("email-cancellation-unconfirmed");
    run.emailOffer = { until: new Date(audit.expires * 1000).toISOString(), published: !!audit.published };
  }
  if (audit.listing) {
    const { price, expires, rent, published, id, state } = audit.listing;
    const now = await state().catch(() => "unknown" as const);
    // A cancellation read here still came too late for the run, and the guard's own failure says so.
    if (now !== "cancelled") {
      failures.push("email-listing-" + now);
      run.emailListing = { price, until: new Date(expires * 1000).toISOString(), published: !!published, state: now, ...(rent ? { rent } : {}), ...(id ? { id } : {}) };
    }
  }
  const may = sellsToEmail(audit.caseId ?? run.uc);
  const theirs = new Set<string>();
  for (const x of others) {
    for (const hash of x.wallet.sent) theirs.add(hash);
    if (x.wallet.sent.length > may.sent || x.wallet.submissions !== x.wallet.sent.length || x.wallet.lost || x.wallet.bound.length > may.bound || x.cut.length)
      failures.push("email-other-actor");
  }
  const limits = new Map(audit.attempts.map(t => [t.hash, t.cost]));
  const txs = run.steps.flatMap(step => step.tx).filter(t => !theirs.has(t.hash));
  const hashes = new Set([...limits.keys(), ...wallet.sent, ...txs.map(t => t.hash)]);
  if (wallet.lost || wallet.submissions !== wallet.sent.length || limits.size !== wallet.submissions ||
      hashes.size !== limits.size || wallet.sent.some(hash => !limits.has(hash))) failures.push("email-submission");
  let cost = 0n, mined = 0;
  for (const hash of hashes) {
    let tx: Tx | undefined = txs.find(t => t.hash === hash);
    if (!tx) {
      tx = { hash, by: "A's wallet" };
      run.steps.at(-1)?.tx.push(tx);
    }
    tx.fee = null;
    try {
      const receipt = await check.receipt(hash);
      if (receipt.transactionHash !== hash || receipt.from.toLowerCase() !== wallet.address.toLowerCase() ||
          !["success", "reverted"].includes(receipt.status) || receipt.gasUsed <= 0n || receipt.effectiveGasPrice < 0n) throw new Error();
      const paid = receipt.gasUsed * receipt.effectiveGasPrice;
      tx.fee = Number(formatEther(paid));
      const asked = audit.attempts.find(t => t.hash === hash)?.gas;
      if (asked) tx.gas = { asked: Number(asked), used: Number(receipt.gasUsed) };
      cost += paid;
      mined++;
      if (receipt.status === "reverted") failures.push("email-reverted");
      if (paid > (limits.get(hash) ?? 0n)) failures.push("email-over-budget");
    } catch { failures.push("email-receipt-unknown"); }
  }
  const final = await check.final().catch(() => null);
  const wanted = { ...expected, nonce: expected.nonce + mined, gas: expected.gas - cost };
  await Promise.all((["nonce", "gas", "mana", "lands"] as const).map(async key => {
    try {
      if (!final) throw new Error();
      const actual = await final[key]();
      compareHoldings(wanted, { ...wanted, [key]: actual });
    } catch { failures.push("email-final-" + key); }
  }));
  if (failures.length) {
    run.emailFailures = failures;
    run.late ??= "email-final-check-failed";
  }
}
