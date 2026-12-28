// The balances around a run that may send nothing, read from the chain: proof that nobody paid for anything.
import { formatEther, type Hex } from "viem";
import { fundsOf, type AmoyClient, type Funds } from "./funding.mts";

/** `shared`: an account that others use too, as the relay's. What it pays for them, or gets from them, is no spend of the run. */
export type Account = { who: string; address: Hex; shared?: boolean };
export type Balance = { who: string; pol: [before: string, after: string]; mana: [before: string, after: string]; note?: string };

const READS = 20;
/** The transactions `from` sent in a range of blocks, and how many of them name one of `people`. */
async function sentBy(amoy: AmoyClient, from: Hex, people: Hex[], first: bigint, last: bigint): Promise<{ sent: number; ours: number }> {
  const names = people.map((p) => p.slice(2).toLowerCase());
  const blocks = Array.from({ length: Number(last - first) + 1 }, (_, n) => first + BigInt(n));
  const found: string[] = [];
  while (blocks.length) {
    const read = await Promise.all(blocks.splice(0, READS).map((blockNumber) => amoy.getBlock({ blockNumber, includeTransactions: true })));
    for (const block of read) for (const tx of block.transactions) if (tx.from.toLowerCase() === from.toLowerCase()) found.push(tx.input.toLowerCase());
  }
  return { sent: found.length, ours: found.filter((input) => names.some((n) => input.includes(n))).length };
}

/** Reads every account now; the function it returns reads them again, and says what moved, if anything did. */
export async function ledger(amoy: AmoyClient, accounts: Account[]): Promise<() => Promise<{ balances: Balance[]; moved: string | null }>> {
  const read = () => Promise.all(accounts.map((a) => fundsOf(amoy, a.address)));
  // Several runs share the client, which would otherwise answer one with the block that another read.
  const head = () => amoy.getBlockNumber({ cacheTime: 0 });
  const [before, first] = await Promise.all([read(), head()]);
  const same = (x: Funds, y: Funds) => x.pol === y.pol && x.mana === y.mana;
  return async () => {
    const after = await read();
    const moved: string[] = [];
    const balances = await Promise.all(
      accounts.map(async ({ who, address, shared }, n): Promise<Balance> => {
        const [was, is] = [before[n]!, after[n]!];
        const row: Balance = { who, pol: [formatEther(was.pol), formatEther(is.pol)], mana: [formatEther(was.mana), formatEther(is.mana)] };
        if (same(was, is) || (shared && is.pol >= was.pol)) return row;
        if (shared) {
          const people = accounts.filter((a) => !a.shared).map((a) => a.address);
          const { sent, ours } = await sentBy(amoy, address, people, first + 1n, await head());
          if (sent && !ours) return { ...row, note: `It paid for ${sent === 1 ? "a transaction" : `${sent} transactions`} of other people meanwhile, and none of this run's wallets` };
        }
        moved.push(`${who} went from ${row.pol[0]} to ${row.pol[1]} POL and from ${row.mana[0]} to ${row.mana[1]} MANA`);
        return row;
      }),
    );
    return { balances, moved: moved.length ? moved.join("; ") : null };
  };
}
