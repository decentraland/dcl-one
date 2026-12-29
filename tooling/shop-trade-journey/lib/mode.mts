// What a command line asks of the scenarios' runner, and when a batch that sends stops.
import { formatEther } from "viem";
import { gweiLimit, gweiNow, MAX_GWEI } from "./fees.mts";
import { picksIn, type Picks } from "./levels.mts";
import type { Place } from "./places.mts";
import { coins, maskAddresses, plainError } from "./report.mts";

export type Mode = {
  /** Whether it may send transactions, and signatures that cost gas to take back. Only `--spend-gas`, whole, says so. */
  gas: boolean;
  /** Whether its wallets decline all of that. */
  holds: boolean;
  /** How many run at the same time. Each spends the same two wallets' tokens and permissions when it sends, so then it is one. */
  atOnce: number;
  /** Whether it only says what it would send, and what that would cost. */
  plan: boolean;
  /** The price of Amoy's gas, in gwei, over which nothing starts and no wallet sends. */
  maxGwei: number;
  /** The flows, levels, testnets and accounts to run. */
  picks: Picks;
  /** What is left: `all`, `--preflight`, or the ids to run. */
  names: string[];
};

/** Takes `--max-gwei 90` out of a command line. */
export function maxGweiIn(args: string[]): { maxGwei: number; rest: string[] } {
  const rest = [...args];
  const at = rest.findIndex((a) => /^--max-gwei(=|$)/.test(a));
  const [said] = at < 0 ? [] : rest.splice(at, rest[at]!.includes("=") ? 1 : 2).slice(-1);
  const maxGwei = said === undefined ? MAX_GWEI : Number(said.split("=").at(-1));
  if (!(maxGwei > 0 && maxGwei <= 500)) throw new Error("--max-gwei takes a price of gas in gwei, up to 500");
  return { maxGwei, rest };
}

export function modeOf(args: string[]): Mode {
  const gas = args.includes("--spend-gas");
  const asked = Number(args.find((a) => a.startsWith("--at-once="))?.split("=")[1] ?? 3);
  if (!Number.isInteger(asked) || asked < 1 || asked > 6) throw new Error("--at-once takes a number from 1 to 6");
  const plan = args.includes("--plan");
  if (plan && gas) throw new Error("--plan sends nothing: run it without --spend-gas");
  const { picks, rest: others } = picksIn(args.filter((a) => !["--spend-gas", "--plan"].includes(a) && !a.startsWith("--at-once=")));
  const { maxGwei, rest } = maxGweiIn(others);
  const strange = rest.find((a) => a.startsWith("--") && a !== "--preflight");
  if (strange) throw new Error(`there is no ${strange.split("=")[0]}, or it came twice`);
  if (rest.includes("--preflight") && Object.keys(picks).length) throw new Error("--preflight runs no use case: leave the rest out");
  return { gas, holds: !gas, atOnce: gas ? 1 : asked, plan, maxGwei, picks, names: rest };
}

/** Why nothing starts on a testnet at this price of gas, or null. */
export const tooDear = (gwei: number, most: number, on: Place["name"] = "Amoy"): string | null => (gwei > most ? `${on}'s gas is at ${gwei.toFixed(1)} gwei, over the limit of ${most} gwei` : null);

/** The same for `on` now, by its own limit. Nothing starts at a price that nobody could read, either. */
export const dearNow = (on: Place, client: Parameters<typeof gweiNow>[1]): Promise<string | null> =>
  gweiNow(on.chain.id, client).then((gwei) => tooDear(gwei, gweiLimit(on.chain.id), on.name), (e: unknown) => `${on.name}'s price of gas can't be read: ${maskAddresses(plainError(e))}`);

const ASKS_EVERY = 5_000;
/** A use case of a run that sends, at its turn. */
type Turn<T> = {
  /** What it waits for, and why the batch starts nothing else. */
  waits: () => Promise<T | null>; stops: () => Promise<T | null>;
  mayBeFreed?: boolean;
  /** After each one: why nothing else may be sent there. From then on `ended` tells it for each of the rest. */
  stuck: () => Promise<string | null>; ended: (why: string) => T;
  run: () => Promise<T>;
  /** How many transactions the batch has sent on its testnet. */
  sent: () => number;
};
/** Runs what names the same line one after another, in the order it comes, and the rest at once. */
export function lines(): <T>(line: string | undefined, run: () => Promise<T>) => Promise<T> {
  const last = new Map<string, Promise<unknown>>();
  return (line, run) => {
    if (line === undefined) return run();
    const mine = (last.get(line) ?? Promise.resolve()).then(run, run);
    last.set(line, mine);
    return mine;
  };
}

/** Runs each use case of a batch at its turn, or says why it doesn't start. The one before may have just freed what it waits
 * for, and the Shop takes up to `lag` to see that: until then it is asked again. `stopped`: told once of each testnet where nothing
 * else is sent, also when its last one was over: the batch has failed. */
export function turns<T>(lag: number, stopped: (on: Place["name"], why: string) => void, clock = { now: Date.now, sleep: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)) }): (on: Place["name"], turn: Turn<T>) => Promise<T> {
  const unseen: Partial<Record<Place["name"], number>> = {};
  const over: Partial<Record<Place["name"], string | null>> = {};
  return async (on, { waits, stops, mayBeFreed, stuck, ended, run, sent }) => {
    if (over[on]) return ended(over[on]);
    // A batch that starts nothing else has nothing to wait for.
    const until = mayBeFreed && !(await stops()) ? (unseen[on] ?? 0) : 0;
    let why = await waits();
    while (why !== null && clock.now() + ASKS_EVERY <= until) {
      await clock.sleep(ASKS_EVERY);
      why = await waits();
    }
    // Read last, since the wait can be long.
    why ??= await stops();
    if (why !== null) return why;
    const before = sent();
    try {
      return await run();
    } finally {
      // Asked even of one whose windows sent nothing: the treasury may have paid for its start.
      const why = await stuck();
      if (why) stopped(on, (over[on] = why));
      if (sent() > before) unseen[on] = clock.now() + lag;
    }
  };
}

/** The relay pays for most of what the Shop sends: with less than this, a run could stop halfway. */
export const LEAST_RELAY_POL = 0.1;
export const relayShort = (left: number | null | undefined): string | null =>
  (typeof left === "number" && left < LEAST_RELAY_POL ? `the relay has ${left.toFixed(3)} POL left, and under ${LEAST_RELAY_POL} a run could stop halfway` : null);
/** Why a batch that spends gas starts no other run there, or null. `relay`: what the relay's account holds, where the site names
 * it and the run needs it. */
export function whyStop(spent: number, limit: number, relay: bigint | null, coin: Place["coin"] = "POL"): string | null {
  if (spent > limit) return `the batch already spent ${coins(spent, { coin })} on gas, over its limit of ${limit}`;
  return relayShort(relay === null ? null : Number(formatEther(relay)));
}
