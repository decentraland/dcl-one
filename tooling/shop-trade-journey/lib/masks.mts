import { erc20Abi, erc721Abi, parseAbi, parseEther, type Hex } from "viem";
import { SEPOLIA_MASKS } from "./contracts.mts";
import { allSent } from "./actor.mts";
import { LATE_MS, permissionsNow, putBack, type Permission } from "./direct.mts";
import type { ChainClient } from "./funding.mts";
import { SEPOLIA } from "./places.mts";
import type { Context, Scenario, Step } from "./scenarios.mts";
import { idleTokens, offersOn, shopApi } from "./shop.mts";

const cases = ["UC-43c", "UC-43d", "UC-43e"];
export const tradesMasks = (s: Pick<Scenario, "id">) => s.id === "UC-43b" || cases.includes(s.id);

export function maskBatch(selected: Pick<Scenario, "id">[], local: boolean): boolean {
  if (!selected.some(tradesMasks)) return false;
  if (selected.length === 1 && (local || selected[0]!.id === "UC-43b" || selected[0]!.id === "UC-43c")) return true;
  const ids = selected.map(s => s.id).join(" ");
  if (ids !== cases.join(" ") && ids !== cases.slice(1).join(" "))
    throw new Error("Run --spend-gas UC-43b, --spend-gas UC-43c, --spend-gas UC-43c UC-43d UC-43e or --spend-gas UC-43d UC-43e");
  return true;
}

export const maskPermission: Permission = { what: "items", of: SEPOLIA_MASKS, for: SEPOLIA.marketplace };
export const bidPermission: Permission = { what: "MANA", for: SEPOLIA.marketplace };
export const allowanceForBid = (chain: ChainClient, b: Hex) => chain.readContract({
  address: SEPOLIA.mana, abi: erc20Abi, functionName: "allowance", args: [b, SEPOLIA.marketplace],
});

export async function bidBlocked(sites: string, chain: ChainClient, b: Hex): Promise<string | null> {
  if (await allowanceForBid(chain, b) !== 0n) return "B already lets the marketplace spend MANA on Ethereum";
  const bids = await shopApi<{ ok?: boolean; data?: { total?: number; results?: unknown[] } }>(sites,
    `bids?bidder=${b.toLowerCase()}&network=ETHEREUM&status=open&limit=1&offset=0`);
  if (bids?.ok === false || !Array.isArray(bids?.data?.results) || !Number.isSafeInteger(bids.data.total))
    return "the Shop did not confirm whether B has open offers on Ethereum";
  return bids.data.total === 0 && !bids.data.results.length ? null : "B already has an open offer on Ethereum";
}

/** Both the plan and the turn before sign-in read the current state. */
export function withMaskChecks(s: Scenario, chain: ChainClient, remaining: Pick<Scenario, "id">[]): Scenario {
  if (!tradesMasks(s)) return s;
  return { ...s, async pending(sites, run) {
    if (!run.gas) return await s.pending?.(sites, run) ?? null;
    try {
      const blocked = await bidBlocked(sites, chain, run.b);
      if (blocked) return blocked;
      const sale = s.id === "UC-43b" || s.id === "UC-43d";
      if (sale && await chain.readContract({
        address: SEPOLIA.marketplace, abi: parseAbi(["function feeRate() view returns (uint256)"]), functionName: "feeRate",
      }) !== 25_000n) return "the marketplace fee differs from the planned 2.5%";
      if (sale && await chain.readContract({ address: SEPOLIA.mana, abi: erc20Abi, functionName: "balanceOf", args: [run.b] }) < parseEther("1"))
        return s.id === "UC-43b" ? "B needs 1 MANA for the purchase" : "B needs 1 MANA for the offer";
      // Listing and taking down a mask leaves it available for the sale or transfer.
      const need = Math.max(1, remaining.filter(x => x.id === "UC-43d" || x.id === "UC-43e").length);
      const free = new Set<bigint>();
      for (const token of await idleTokens(sites, SEPOLIA_MASKS, run.a)) {
        const id = BigInt(token.tokenId);
        if ((await offersOn(sites, token))?.length !== 0) continue;
        const owner = await chain.readContract({ address: SEPOLIA_MASKS, abi: erc721Abi, functionName: "ownerOf", args: [id] });
        if (owner.toLowerCase() === run.a.toLowerCase()) free.add(id);
        if (free.size >= need) return null;
      }
      return `A needs ${need} free mask${need === 1 ? "" : "s"} for the remaining cases and has ${free.size}`;
    } catch {
      return "the Shop or chain could not confirm the masks, balance and open offers";
    }
  } };
}

/** Snapshot before sign-in. Cancellation uses the same actors and precedes restoration, even on failure. */
export async function restoreMasks(c: Context): Promise<Step> {
  if (await allowanceForBid(c.chain, c.b.address) !== 0n) throw new Error("B’s MANA permission changed before sign-in");
  const people = [c.a, c.b];
  const saved = await Promise.all(people.map(x => permissionsNow(c, x.name, x.wallet, [x === c.a ? maskPermission : bidPermission])));
  return {
    name: "The collection and MANA permissions return to their starting values", actor: "Chain", part: "after", always: true,
    async run(s) {
      const left: string[] = [];
      await putBack(await Promise.all(people.map(async (x, i) => ({
        chain: c.chain, sent: await allSent(x, LATE_MS), back: saved[i]!,
      }))), result => {
        s.note(result.said);
        left.push(...result.left);
      });
      if (left.length) throw new Error(left.join(". "));
    },
  };
}

/** All wallets share this bound, including the ones restoring permissions. Even a lost reply counts in full.
 * Keep enough for cancellation and both permissions at the batch's gas price limit. */
export function maskBudget() {
  let left = parseEther("0.002");
  return (chain: number, gas: bigint, price: bigint, cleanup: boolean) => {
    const most = gas * price;
    if (chain !== SEPOLIA.chain.id || most + (cleanup ? 0n : parseEther("0.0004")) > left)
      throw new Error("refused a transaction outside the masks' 0.002 ETH gas budget on Sepolia");
    left -= most;
  };
}
