// The balances around a run that may send nothing, read from the chain: proof that nobody paid for anything.
import { formatEther, type Hex } from "viem";
import { fundsOf, type ChainClient, type Funds } from "./funding.mts";
import { placeOf } from "./places.mts";
import { plainError } from "./report.mts";

/** `shared`: an account that others use too, as the relay's. What it pays for them, or gets from them, is no spend of the run. */
export type Account = { who: string; address: Hex; shared?: boolean };
export type Balance = { who: string; gas: [before: string, after: string]; mana: [before: string, after: string]; note?: string };

/**
 * Whether a run that may send nothing kept to it: the balances, which `read` reads now, and `leaked`, what got out of its
 * windows. A run whose `moved` isn't null fails, and one whose balances can't be read counts as one.
 */
export async function nothingSent(read: () => Promise<{ balances: Balance[]; moved: string | null }>, leaked: string | null): Promise<{ balances: Balance[]; moved: string | null }> {
  const { balances, moved } = await read().catch((e: Error) => ({ balances: [], moved: `they could not be read after the run: ${plainError(e)}` }));
  return { balances, moved: [moved, leaked].filter(Boolean).join("; ") || null };
}

const READS = 20;
/** The transactions `from` sent in a range of blocks, and how many of them name one of `people`. */
async function sentBy(chain: ChainClient, from: Hex, people: Hex[], first: bigint, last: bigint): Promise<{ sent: number; ours: number }> {
  const names = people.map((p) => p.slice(2).toLowerCase());
  const blocks = Array.from({ length: Number(last - first) + 1 }, (_, n) => first + BigInt(n));
  const found: string[] = [];
  while (blocks.length) {
    const read = await Promise.all(blocks.splice(0, READS).map((blockNumber) => chain.getBlock({ blockNumber, includeTransactions: true })));
    for (const block of read) for (const tx of block.transactions) if (tx.from.toLowerCase() === from.toLowerCase()) found.push(tx.input.toLowerCase());
  }
  return { sent: found.length, ours: found.filter((input) => names.some((n) => input.includes(n))).length };
}

/** Reads every account now; the function it returns reads them again, and says what moved, if anything did. */
export async function ledger(chain: ChainClient, accounts: Account[]): Promise<() => Promise<{ balances: Balance[]; moved: string | null }>> {
  const { coin } = placeOf(chain.chain.id);
  const read = () => Promise.all(accounts.map((a) => fundsOf(chain, a.address)));
  // One that was sent and isn't mined yet has moved no balance.
  const sent = () => Promise.all(accounts.map((a) => (a.shared ? 0 : chain.getTransactionCount({ address: a.address, blockTag: "pending" }))));
  // Several runs share the client, which would otherwise answer one with the block that another read.
  const head = () => chain.getBlockNumber({ cacheTime: 0 });
  const [before, first, counted] = await Promise.all([read(), head(), sent()]);
  const same = (x: Funds, y: Funds) => x.gas === y.gas && x.mana === y.mana;
  return async () => {
    const [after, count] = await Promise.all([read(), sent()]);
    const moved = accounts.flatMap(({ who }, n) => (count[n]! > counted[n]! ? [`${who} sent ${count[n]! - counted[n]! === 1 ? "a transaction" : `${count[n]! - counted[n]!} transactions`}`] : []));
    const balances = await Promise.all(
      accounts.map(async ({ who, address, shared }, n): Promise<Balance> => {
        const [was, is] = [before[n]!, after[n]!];
        const row: Balance = { who, gas: [formatEther(was.gas), formatEther(is.gas)], mana: [formatEther(was.mana), formatEther(is.mana)] };
        if (same(was, is) || (shared && is.gas >= was.gas)) return row;
        if (shared) {
          const people = accounts.filter((a) => !a.shared).map((a) => a.address);
          const { sent, ours } = await sentBy(chain, address, people, first + 1n, await head());
          if (sent && !ours) return { ...row, note: `It paid for ${sent === 1 ? "a transaction" : `${sent} transactions`} of other people meanwhile, and none of this run's wallets` };
        }
        moved.push(`${who} went from ${row.gas[0]} to ${row.gas[1]} ${coin} and from ${row.mana[0]} to ${row.mana[1]} MANA`);
        return row;
      }),
    );
    return { balances, moved: moved.length ? moved.join("; ") : null };
  };
}
